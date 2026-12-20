const express = require('express');
const SorterLicense = require('../models/SorterLicense.js');
const SorterJob = require('../models/SorterJob.js');
const SorterResult = require('../models/SorterResult.js');
const SorterCache = require('../models/SorterCache.js');
const { authenticateToken, requireUser } = require('../middleware/auth.js');
const { DEFINITION_VERSION, PROVIDER_DEFINITIONS, lookupDomainMx, normalizeEmailAddress } = require('../services/emailSorter.js');
const { PRODUCT_ID, redeemProductLicense, requireProductEntitlement } = require('../services/sorterLicensing.js');
const { cancelSorterJob, startSorterJob } = require('../services/sorterJobs.js');
const { findActiveGlobalLicense } = require('../services/globalLicensing.js');

const router = express.Router();
const MAX_RECORDS_PER_BATCH = 500;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const requireSorterEntitlement = requireProductEntitlement(PRODUCT_ID, 'Email Sorter Pro Max', 'SORTER_LICENSE_REQUIRED');

function isOwnedJob(job, userId) {
  return job && String(job.userId) === String(userId);
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function writeWithBackpressure(res, chunk) {
  if (res.write(chunk)) return Promise.resolve();
  return new Promise((resolve) => res.once('drain', resolve));
}

router.get('/license', authenticateToken, requireUser, async (req, res) => {
  try {
    const globalLicense = await findActiveGlobalLicense(req.user._id);
    if (globalLicense) {
      return res.json({
        success: true,
        active: true,
        license: {
          product: 'GLOBAL_APPLICATION_LICENSE',
          status: 'Redeemed',
          entitlementActive: true,
          activationDate: globalLicense.redeemedAt,
          expiryDate: null,
          licenseType: 'Global Application',
        },
      });
    }

    const license = await SorterLicense.findOne({
      product: PRODUCT_ID,
      redeemedBy: req.user._id,
      status: { $in: ['Redeemed', 'Expired', 'Disabled', 'Revoked', 'Deleted'] },
    }).sort({ updatedAt: -1 }).select('keyId status entitlementActive redeemedAt expiresAt createdAt');
    const active = Boolean(license?.entitlementActive && (!license.expiresAt || license.expiresAt > new Date()));
    return res.json({
      success: true,
      active,
      license: license ? {
        product: PRODUCT_ID,
        status: license.expiresAt && license.expiresAt <= new Date() ? 'Expired' : license.status,
        entitlementActive: active,
        activationDate: license.redeemedAt,
        expiryDate: license.expiresAt,
        licenseType: license.expiresAt ? 'Time-limited' : 'Lifetime',
      } : null,
    });
  } catch (error) {
    console.error('[Email Sorter] License status lookup failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to load sorter license status.' });
  }
});

router.post('/license/redeem', authenticateToken, requireUser, async (req, res) => {
  try {
    const result = await redeemProductLicense({ userId: req.user._id, key: req.body?.key, product: PRODUCT_ID });
    if (!result.success) return res.status(result.status).json({ success: false, code: result.code, error: result.error });
    const redeemed = result.license;

    return res.json({
      success: true,
      message: 'Email Sorter Pro Max Activated Successfully',
      license: {
        product: PRODUCT_ID,
        status: redeemed.status,
        activationDate: redeemed.redeemedAt,
        expiryDate: redeemed.expiresAt,
        licenseType: redeemed.expiresAt ? 'Time-limited' : 'Lifetime',
      },
    });
  } catch (error) {
    console.error('[Email Sorter] License redemption failed:', error);
    return res.status(500).json({ success: false, code: 'SERVER_ERROR', error: 'Unable to validate license key.' });
  }
});

router.get('/providers', authenticateToken, requireUser, (req, res) => {
  res.json({ success: true, definitionVersion: DEFINITION_VERSION, providers: PROVIDER_DEFINITIONS });
});

router.get('/jobs', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  try {
    const jobs = await SorterJob.find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(50).lean();
    return res.json({ success: true, jobs });
  } catch (error) {
    console.error('[Email Sorter] Failed to list jobs:', error);
    return res.status(500).json({ success: false, error: 'Unable to load sorter jobs.' });
  }
});

router.post('/jobs', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  try {
    const filename = String(req.body?.filename || '').replace(/[\\/\0]/g, '').slice(0, 180);
    const clientRequestId = String(req.body?.clientRequestId || '').slice(0, 128) || null;
    if (clientRequestId) {
      const existing = await SorterJob.findOne({ userId: req.user._id, clientRequestId });
      if (existing) return res.status(200).json({ success: true, job: existing, reused: true });
    }
    const job = await SorterJob.create({ userId: req.user._id, filename, clientRequestId });
    return res.status(201).json({ success: true, job });
  } catch (error) {
    if (error.code === 11000 && req.body?.clientRequestId) {
      const existing = await SorterJob.findOne({ userId: req.user._id, clientRequestId: req.body.clientRequestId });
      if (existing) return res.status(200).json({ success: true, job: existing, reused: true });
    }
    console.error('[Email Sorter] Failed to create job:', error);
    return res.status(500).json({ success: false, error: 'Unable to create sorter job.' });
  }
});

router.post('/jobs/:id/records', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  const inputRecords = req.body?.records;
  if (!Array.isArray(inputRecords) || inputRecords.length > MAX_RECORDS_PER_BATCH) {
    return res.status(400).json({ success: false, error: `Submit between 1 and ${MAX_RECORDS_PER_BATCH} records per batch.` });
  }
  try {
    const job = await SorterJob.findById(req.params.id);
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Sorter job not found.' });
    if (job.status !== 'Pending') return res.status(409).json({ success: false, error: 'Records can only be added before the task starts.' });
    const batchId = String(req.body?.batchId || '').slice(0, 128);
    if (batchId && job.importBatchIds.includes(batchId)) {
      return res.json({
        success: true,
        accepted: 0,
        duplicates: 0,
        imported: job.imported,
        duplicatesRemoved: job.duplicatesRemoved,
        total: job.total,
        reused: true,
      });
    }

    const normalized = new Map();
    let suppliedRecordCount = 0;
    for (const item of inputRecords) {
      const raw = typeof item === 'string' ? item : item?.email;
      const parsed = normalizeEmailAddress(raw);
      if (!parsed.originalEmail) continue;
      suppliedRecordCount += 1;
      const key = parsed.email || parsed.originalEmail.toLowerCase();
      if (!normalized.has(key)) normalized.set(key, {
        userId: req.user._id,
        jobId: job._id,
        originalEmail: parsed.originalEmail.slice(0, 320),
        email: (parsed.email || parsed.originalEmail.trim().toLowerCase()).slice(0, 320),
        domain: parsed.domain,
        status: 'Pending',
        dnsStatus: 'Pending',
        confidence: 'Unknown',
        evidence: parsed.valid ? '' : 'The imported value is not a valid email address.',
        source: String(item?.source || '').slice(0, 500),
      });
    }
    if (!normalized.size) return res.status(400).json({ success: false, error: 'No email records were provided.' });

    const candidates = [...normalized.values()];
    const alreadyPresent = await SorterResult.find({
      jobId: job._id,
      email: { $in: candidates.map((record) => record.email) },
    }).select('email').lean();
    const existing = new Set(alreadyPresent.map((record) => record.email));
    const inserts = candidates.filter((record) => !existing.has(record.email));
    let accepted = 0;
    if (inserts.length) {
      try {
        const inserted = await SorterResult.insertMany(inserts, { ordered: false });
        accepted = inserted.length;
      } catch (error) {
        const duplicateOnly = error.code === 11000
          || (Array.isArray(error.writeErrors) && error.writeErrors.length
            && error.writeErrors.every((writeError) => writeError.code === 11000));
        if (!duplicateOnly) throw error;
        accepted = error.insertedDocs?.length || error.result?.insertedCount || 0;
      }
    }
    const total = await SorterResult.countDocuments({ jobId: job._id });
    const duplicates = suppliedRecordCount - accepted;
    const batchFilter = batchId ? { importBatchIds: { $ne: batchId } } : {};
    const update = {
      $inc: { imported: suppliedRecordCount, duplicatesRemoved: duplicates },
      $set: { total },
    };
    if (batchId) update.$addToSet = { importBatchIds: batchId };
    let updatedJob = await SorterJob.findOneAndUpdate(
      { _id: job._id, userId: req.user._id, status: 'Pending', ...batchFilter },
      update,
      { new: true },
    ).select('imported duplicatesRemoved total');
    if (!updatedJob && batchId) {
      updatedJob = await SorterJob.findOne({ _id: job._id, userId: req.user._id }).select('imported duplicatesRemoved total importBatchIds');
      if (updatedJob?.importBatchIds.includes(batchId)) {
        return res.json({
          success: true,
          accepted,
          duplicates,
          imported: updatedJob.imported,
          duplicatesRemoved: updatedJob.duplicatesRemoved,
          total: updatedJob.total,
          reused: true,
        });
      }
    }
    if (!updatedJob) return res.status(404).json({ success: false, error: 'Sorter job not found.' });
    return res.json({
      success: true,
      accepted,
      duplicates,
      imported: updatedJob.imported,
      duplicatesRemoved: updatedJob.duplicatesRemoved,
      total: updatedJob.total,
    });
  } catch (error) {
    console.error('[Email Sorter] Failed to add job records:', error);
    return res.status(500).json({ success: false, error: 'Unable to save imported email records.' });
  }
});

router.post('/jobs/:id/start', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  try {
    const job = await SorterJob.findById(req.params.id);
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Sorter job not found.' });
    if (job.status === 'Processing' || job.status === 'Queued') return res.json({ success: true, job });
    if (!['Pending', 'Paused', 'Failed', 'Partially Completed'].includes(job.status)) {
      return res.status(409).json({ success: false, error: `A task in ${job.status} state cannot be started.` });
    }
    if (!job.total) return res.status(400).json({ success: false, error: 'Import email records before starting a task.' });
    const started = await SorterJob.findOneAndUpdate(
      { _id: job._id, userId: req.user._id, status: job.status },
      { $set: { status: 'Processing', error: null } },
      { new: true },
    );
    if (!started) return res.status(409).json({ success: false, error: 'Sorter task changed state. Refresh and retry.' });
    startSorterJob(started._id);
    return res.json({ success: true, job: started });
  } catch (error) {
    console.error('[Email Sorter] Failed to start job:', error);
    return res.status(500).json({ success: false, error: 'Unable to start sorter task.' });
  }
});

router.get('/jobs/:id', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  try {
    const job = await SorterJob.findById(req.params.id).lean();
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Sorter job not found.' });
    return res.json({ success: true, job });
  } catch (error) {
    console.error('[Email Sorter] Failed to load job:', error);
    return res.status(500).json({ success: false, error: 'Unable to load sorter task.' });
  }
});

router.get('/jobs/:id/providers', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  try {
    const job = await SorterJob.findById(req.params.id).select('userId').lean();
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Sorter job not found.' });
    const providers = await SorterResult.aggregate([
      { $match: { jobId: job._id, userId: req.user._id, status: 'Classified', provider: { $type: 'string', $ne: '' } } },
      { $group: { _id: { name: '$provider', category: '$providerCategory' }, count: { $sum: 1 } } },
      { $sort: { '_id.name': 1 } },
      { $project: { _id: 0, name: '$_id.name', category: '$_id.category', count: 1 } },
    ]);
    return res.json({ success: true, providers });
  } catch (error) {
    console.error('[Email Sorter] Failed to load provider counts:', error);
    return res.status(500).json({ success: false, error: 'Unable to load provider counts.' });
  }
});

router.post('/jobs/:id/:action', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  const { action } = req.params;
  if (!['pause', 'resume', 'cancel'].includes(action)) return res.status(404).json({ success: false, error: 'Unknown task action.' });
  try {
    const job = await SorterJob.findById(req.params.id);
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Sorter job not found.' });

    let updated;
    if (action === 'pause' && job.status === 'Processing') {
      updated = await SorterJob.findOneAndUpdate({ _id: job._id, userId: req.user._id, status: 'Processing' }, { $set: { status: 'Pause Requested' } }, { new: true });
    } else if (action === 'resume' && ['Paused', 'Failed', 'Partially Completed'].includes(job.status)) {
      updated = await SorterJob.findOneAndUpdate({ _id: job._id, userId: req.user._id, status: job.status }, { $set: { status: 'Processing', networkStatus: 'Resuming', error: null } }, { new: true });
      if (updated) startSorterJob(updated._id);
    } else if (action === 'cancel' && ['Pending', 'Paused'].includes(job.status)) {
      updated = await SorterJob.findOneAndUpdate(
        { _id: job._id, userId: req.user._id, status: job.status },
        { $set: { status: 'Cancelled', networkStatus: null } },
        { new: true },
      );
    } else if (action === 'cancel' && ['Processing', 'Pause Requested'].includes(job.status)) {
      updated = await SorterJob.findOneAndUpdate({ _id: job._id, userId: req.user._id, status: job.status }, { $set: { status: 'Cancellation Requested' } }, { new: true });
    } else if (action === 'cancel' && job.status === 'Cancellation Requested') {
      updated = job;
    } else {
      return res.status(409).json({ success: false, error: `Cannot ${action} a task in ${job.status} state.` });
    }
    if (!updated) return res.status(409).json({ success: false, error: 'Sorter task changed state. Refresh and retry.' });
    if (action === 'cancel') cancelSorterJob(updated._id);
    return res.json({ success: true, job: updated });
  } catch (error) {
    console.error(`[Email Sorter] Failed to ${action} job:`, error);
    return res.status(500).json({ success: false, error: `Unable to ${action} sorter task.` });
  }
});

router.get('/jobs/:id/results', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  try {
    const job = await SorterJob.findById(req.params.id).select('userId').lean();
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Sorter job not found.' });
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    const query = { jobId: req.params.id, userId: req.user._id };
    if (req.query.zimbra === 'true') {
      query['mxRecords.exchange'] = { $regex: 'zimbra', $options: 'i' };
    } else if (req.query.provider) {
      query.provider = String(req.query.provider).slice(0, 100);
    }
    if (req.query.status) {
      const allowedStatuses = ['Pending', 'Classified', 'Invalid', 'Unknown'];
      const status = String(req.query.status);
      if (!allowedStatuses.includes(status)) {
        return res.status(400).json({ success: false, error: 'Unsupported result status filter.' });
      }
      query.status = status;
    }
    const search = String(req.query.search || '').trim().slice(0, 160);
    if (search) {
      const expression = { $regex: escapeRegex(search), $options: 'i' };
      query.$or = [
        { originalEmail: expression },
        { email: expression },
        { domain: expression },
        { provider: expression },
        { providerCategory: expression },
        { confidence: expression },
        { dnsStatus: expression },
        { evidence: expression },
        { source: expression },
      ];
    }
    const sortableFields = new Set([
      'originalEmail', 'domain', 'provider', 'providerCategory',
      'confidence', 'dnsStatus', 'status', 'updatedAt',
    ]);
    const requestedSort = String(req.query.sortBy || 'originalEmail');
    const sortBy = sortableFields.has(requestedSort) ? requestedSort : 'originalEmail';
    const sortOrder = req.query.sortOrder === 'desc' ? -1 : 1;
    const [results, total] = await Promise.all([
      SorterResult.find(query).sort({ [sortBy]: sortOrder, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      SorterResult.countDocuments(query),
    ]);
    return res.json({ success: true, results, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
  } catch (error) {
    console.error('[Email Sorter] Failed to load results:', error);
    return res.status(500).json({ success: false, error: 'Unable to load sorter results.' });
  }
});

router.get('/jobs/:id/export', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  try {
    const job = await SorterJob.findById(req.params.id).select('userId').lean();
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Sorter job not found.' });
    const format = String(req.query.format || '').toLowerCase();
    if (!['csv', 'txt'].includes(format)) {
      return res.status(400).json({ success: false, error: 'Choose CSV or TXT export format.' });
    }
    const provider = String(req.query.provider || '').slice(0, 100);
    const query = { jobId: req.params.id, userId: req.user._id };
    if (req.query.zimbra === 'true') {
      query['mxRecords.exchange'] = { $regex: 'zimbra', $options: 'i' };
    } else if (provider) {
      query.provider = provider;
      query.status = 'Classified';
    }
    res.setHeader('Content-Type', format === 'csv' ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8');
    const safeProvider = provider.replace(/[^a-z0-9_-]/gi, '_') || 'sorter-results';
    res.setHeader('Content-Disposition', `attachment; filename="${safeProvider}.${format}"`);
    const cursor = SorterResult.find(query).sort({ _id: 1 }).select('originalEmail').lean().cursor({ batchSize: 500 });
    for await (const record of cursor) {
      await writeWithBackpressure(res, `${record.originalEmail}\r\n`);
    }
    return res.end();
  } catch (error) {
    console.error('[Email Sorter] Export failed:', error);
    if (!res.headersSent) return res.status(500).json({ success: false, error: 'Unable to export sorter results.' });
    return res.end();
  }
});

router.delete('/jobs/:id', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  try {
    const job = await SorterJob.findOne({ _id: req.params.id, userId: req.user._id });
    if (!job) return res.status(404).json({ success: false, error: 'Sorter job not found.' });
    if (['Queued', 'Processing', 'Pause Requested', 'Cancellation Requested'].includes(job.status)) {
      return res.status(409).json({ success: false, error: 'Cancel the active task and wait for it to stop before deleting it.' });
    }
    await SorterJob.deleteOne({ _id: job._id, userId: req.user._id });
    await SorterResult.deleteMany({ jobId: job._id, userId: req.user._id });
    return res.json({ success: true, deleted: true });
  } catch (error) {
    console.error('[Email Sorter] Failed to delete job:', error);
    return res.status(500).json({ success: false, error: 'Unable to delete sorter job.' });
  }
});

router.get('/cache', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  try {
    const search = String(req.query.search || '').trim().toLowerCase();
    const query = { userId: req.user._id, expiresAt: { $gt: new Date() } };
    if (search) query.domain = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    const entries = await SorterCache.find(query).sort({ checkedAt: -1 }).limit(500).lean();
    return res.json({ success: true, entries });
  } catch (error) {
    console.error('[Email Sorter] Failed to load cache:', error);
    return res.status(500).json({ success: false, error: 'Unable to load learned cache.' });
  }
});

router.post('/cache/refresh', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 20) : [];
  try {
    const entries = await SorterCache.find({ _id: { $in: ids }, userId: req.user._id }).select('domain').lean();
    let refreshed = 0;
    let skipped = 0;
    const refreshedIds = [];
    const skippedIds = [];
    for (const entry of entries) {
      const outcome = await lookupDomainMx(entry.domain);
      if (['Temporary DNS Failure', 'DNS Error'].includes(outcome.dnsStatus)) {
        skipped += 1;
        skippedIds.push(String(entry._id));
        continue;
      }
      await SorterCache.updateOne(
        { _id: entry._id, userId: req.user._id },
        { $set: {
          provider: outcome.provider,
          providerCategory: outcome.providerCategory,
          confidence: outcome.confidence,
          mxRecords: outcome.mxRecords,
          dnsStatus: outcome.dnsStatus,
          evidence: outcome.evidence,
          checkedAt: new Date(),
          expiresAt: new Date(Date.now() + CACHE_TTL_MS),
          definitionVersion: DEFINITION_VERSION,
        } },
      );
      refreshed += 1;
      refreshedIds.push(String(entry._id));
    }
    return res.json({ success: true, refreshed, skipped, refreshedIds, skippedIds, limit: 20 });
  } catch (error) {
    console.error('[Email Sorter] Cache refresh failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to refresh learned cache.' });
  }
});

router.delete('/cache/:id', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  try {
    const result = await SorterCache.deleteOne({ _id: req.params.id, userId: req.user._id });
    return res.json({ success: true, deleted: result.deletedCount === 1 });
  } catch (error) {
    console.error('[Email Sorter] Cache deletion failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to delete cache entry.' });
  }
});

router.delete('/cache', authenticateToken, requireUser, requireSorterEntitlement, async (req, res) => {
  try {
    const result = await SorterCache.deleteMany({ userId: req.user._id });
    return res.json({ success: true, deleted: result.deletedCount });
  } catch (error) {
    console.error('[Email Sorter] Cache clear failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to clear learned cache.' });
  }
});

module.exports = router;
