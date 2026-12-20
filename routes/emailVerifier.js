const express = require('express');
const SorterLicense = require('../models/SorterLicense.js');
const EmailVerificationJob = require('../models/EmailVerificationJob.js');
const EmailVerificationResult = require('../models/EmailVerificationResult.js');
const { authenticateToken, requireUser } = require('../middleware/auth.js');
const {
  VERIFIER_PRODUCT_ID,
  redeemProductLicense,
  requireProductEntitlement,
} = require('../services/sorterLicensing.js');
const { normalizeEmailAddress } = require('../services/emailSorter.js');
const { cancelEmailVerificationJob, startEmailVerificationJob } = require('../services/emailVerificationJobs.js');
const { findActiveGlobalLicense } = require('../services/globalLicensing.js');
const { getVerifierNetworkDiagnostics } = require('../services/verifierNetworkDiagnostics.js');

const router = express.Router();
const MAX_RECORDS_PER_BATCH = 500;
const ACTIVE_JOB_STATES = ['Queued', 'Processing', 'Pause Requested', 'Cancellation Requested'];
const requireVerifierEntitlement = requireProductEntitlement(
  VERIFIER_PRODUCT_ID,
  'Advanced Email Verifier',
  'VERIFIER_LICENSE_REQUIRED',
);

function isOwnedJob(job, userId) {
  return job && String(job.userId) === String(userId);
}

function csvEmailField(value) {
  const text = value == null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function hasAnotherActiveJob(userId, excludedJobId) {
  const query = { userId, status: { $in: ACTIVE_JOB_STATES } };
  if (excludedJobId) query._id = { $ne: excludedJobId };
  return EmailVerificationJob.exists(query);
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
      product: VERIFIER_PRODUCT_ID,
      redeemedBy: req.user._id,
      status: { $in: ['Redeemed', 'Expired', 'Disabled', 'Revoked', 'Deleted'] },
    }).sort({ updatedAt: -1 }).select('status entitlementActive redeemedAt expiresAt');
    const active = Boolean(license?.entitlementActive && (!license.expiresAt || license.expiresAt > new Date()));
    return res.json({
      success: true,
      active,
      license: license ? {
        product: VERIFIER_PRODUCT_ID,
        status: license.expiresAt && license.expiresAt <= new Date() ? 'Expired' : license.status,
        entitlementActive: active,
        activationDate: license.redeemedAt,
        expiryDate: license.expiresAt,
        licenseType: license.expiresAt ? 'Time-limited' : 'Lifetime',
      } : null,
    });
  } catch (error) {
    console.error('[Advanced Email Verifier] License status lookup failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to load verifier license status.' });
  }
});

router.post('/license/redeem', authenticateToken, requireUser, async (req, res) => {
  try {
    const result = await redeemProductLicense({
      userId: req.user._id,
      key: req.body?.key,
      product: VERIFIER_PRODUCT_ID,
    });
    if (!result.success) return res.status(result.status).json({ success: false, code: result.code, error: result.error });
    return res.json({
      success: true,
      message: 'Advanced Email Verifier Lifetime License Activated Successfully',
      license: {
        product: VERIFIER_PRODUCT_ID,
        status: result.license.status,
        activationDate: result.license.redeemedAt,
        expiryDate: result.license.expiresAt,
        licenseType: result.license.expiresAt ? 'Time-limited' : 'Lifetime',
      },
    });
  } catch (error) {
    console.error('[Advanced Email Verifier] License redemption failed:', error);
    return res.status(500).json({ success: false, code: 'SERVER_ERROR', error: 'Unable to validate verifier license key.' });
  }
});

router.get('/jobs', authenticateToken, requireUser, requireVerifierEntitlement, async (req, res) => {
  try {
    const jobs = await EmailVerificationJob.find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(50).lean();
    return res.json({ success: true, jobs });
  } catch (error) {
    console.error('[Advanced Email Verifier] Failed to list jobs:', error);
    return res.status(500).json({ success: false, error: 'Unable to load verification history.' });
  }
});

router.get('/network-diagnostics', authenticateToken, requireUser, requireVerifierEntitlement, async (req, res) => {
  try {
    const diagnostics = await getVerifierNetworkDiagnostics(req.user.selfManagedIp);
    return res.json({ success: true, diagnostics });
  } catch (error) {
    console.error('[Advanced Email Verifier] Network diagnostics failed:', error.message);
    return res.status(502).json({
      success: false,
      error: 'Unable to verify the verifier service egress IP. DNS verification does not depend on this check.',
    });
  }
});

router.post('/jobs', authenticateToken, requireUser, requireVerifierEntitlement, async (req, res) => {
  try {
    const concurrency = Number(req.body?.concurrency ?? 5);
    const delayMs = Number(req.body?.delayMs ?? 0);
    const maxRetryAttempts = Number(req.body?.maxRetryAttempts ?? 3);
    const retryDelayMs = Number(req.body?.retryDelayMs ?? 500);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5
      || !Number.isInteger(delayMs) || delayMs < 0 || delayMs > 2000
      || !Number.isInteger(maxRetryAttempts) || maxRetryAttempts < 0 || maxRetryAttempts > 10
      || !Number.isInteger(retryDelayMs) || retryDelayMs < 100 || retryDelayMs > 30000) {
      return res.status(400).json({ success: false, error: 'Concurrency must be 1–5, domain delay 0–2000 ms, retries 0–10, and retry delay 100–30000 ms.' });
    }
    const filename = String(req.body?.filename || '').replace(/[\\/\0]/g, '').slice(0, 180);
    const clientRequestId = String(req.body?.clientRequestId || '').slice(0, 128) || null;
    if (clientRequestId) {
      const existing = await EmailVerificationJob.findOne({ userId: req.user._id, clientRequestId });
      if (existing) return res.status(200).json({ success: true, job: existing, reused: true });
    }
    const job = await EmailVerificationJob.create({
      userId: req.user._id,
      filename,
      concurrency,
      delayMs,
      maxRetryAttempts,
      retryDelayMs,
      clientRequestId,
    });
    return res.status(201).json({ success: true, job });
  } catch (error) {
    if (error.code === 11000 && req.body?.clientRequestId) {
      const existing = await EmailVerificationJob.findOne({ userId: req.user._id, clientRequestId: req.body.clientRequestId });
      if (existing) return res.status(200).json({ success: true, job: existing, reused: true });
    }
    console.error('[Advanced Email Verifier] Failed to create job:', error);
    return res.status(500).json({ success: false, error: 'Unable to create verification job.' });
  }
});

router.post('/jobs/:id/records', authenticateToken, requireUser, requireVerifierEntitlement, async (req, res) => {
  const inputRecords = req.body?.records;
  if (!Array.isArray(inputRecords) || inputRecords.length > MAX_RECORDS_PER_BATCH) {
    return res.status(400).json({ success: false, error: `Submit between 1 and ${MAX_RECORDS_PER_BATCH} email records per batch.` });
  }
  try {
    const job = await EmailVerificationJob.findById(req.params.id);
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Verification job not found.' });
    if (job.status !== 'Pending') return res.status(409).json({ success: false, error: 'Records can only be added before verification starts.' });
    const batchId = String(req.body?.batchId || '').slice(0, 128);
    if (batchId && job.importBatchIds?.includes(batchId)) {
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
      const email = (parsed.email || parsed.originalEmail.trim().toLowerCase()).slice(0, 320);
      if (!normalized.has(email)) {
        normalized.set(email, {
          userId: req.user._id,
          jobId: job._id,
          originalEmail: parsed.originalEmail.slice(0, 320),
          email,
          domain: parsed.domain,
          status: 'Pending',
          syntaxStatus: parsed.valid ? 'Valid' : 'Invalid',
        });
      }
    }
    if (!normalized.size) return res.status(400).json({ success: false, error: 'No email records were provided.' });

    const candidates = [...normalized.values()];
    const existing = await EmailVerificationResult.find({
      jobId: job._id,
      email: { $in: candidates.map((record) => record.email) },
    }).select('email').lean();
    const existingEmails = new Set(existing.map((record) => record.email));
    const inserts = candidates.filter((record) => !existingEmails.has(record.email));
    let accepted = 0;
    if (inserts.length) {
      try {
        accepted = (await EmailVerificationResult.insertMany(inserts, { ordered: false })).length;
      } catch (error) {
        const duplicateOnly = error.code === 11000
          || (Array.isArray(error.writeErrors) && error.writeErrors.length
            && error.writeErrors.every((writeError) => writeError.code === 11000));
        if (!duplicateOnly) throw error;
        accepted = error.insertedDocs?.length || error.result?.insertedCount || 0;
      }
    }
    const total = await EmailVerificationResult.countDocuments({ jobId: job._id });
    const duplicates = suppliedRecordCount - accepted;
    const batchFilter = batchId ? { importBatchIds: { $ne: batchId } } : {};
    const update = {
      $inc: { imported: suppliedRecordCount, duplicatesRemoved: duplicates },
      $set: { total },
    };
    if (batchId) update.$addToSet = { importBatchIds: batchId };
    let updatedJob = await EmailVerificationJob.findOneAndUpdate(
      { _id: job._id, userId: req.user._id, status: 'Pending', ...batchFilter },
      update,
      { new: true },
    ).select('imported duplicatesRemoved total');
    if (!updatedJob && batchId) {
      updatedJob = await EmailVerificationJob.findOne({ _id: job._id, userId: req.user._id }).select('imported duplicatesRemoved total importBatchIds');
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
    if (!updatedJob) return res.status(404).json({ success: false, error: 'Verification job not found.' });
    return res.json({
      success: true,
      accepted,
      duplicates,
      imported: updatedJob.imported,
      duplicatesRemoved: updatedJob.duplicatesRemoved,
      total: updatedJob.total,
    });
  } catch (error) {
    console.error('[Advanced Email Verifier] Failed to add job records:', error);
    return res.status(500).json({ success: false, error: 'Unable to save imported email records.' });
  }
});

router.post('/jobs/:id/start', authenticateToken, requireUser, requireVerifierEntitlement, async (req, res) => {
  try {
    const job = await EmailVerificationJob.findById(req.params.id);
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Verification job not found.' });
    if (job.status === 'Processing') return res.status(202).json({ success: true, job, reused: true });
    if (!['Pending', 'Paused', 'Failed'].includes(job.status)) {
      return res.status(409).json({ success: false, error: `A job in ${job.status} state cannot be started.` });
    }
    if (!job.total) return res.status(400).json({ success: false, error: 'Import email records before starting verification.' });
    if (await hasAnotherActiveJob(req.user._id, job._id)) {
      return res.status(409).json({ success: false, error: 'Finish or cancel the current verification before starting another job.' });
    }
    const started = await EmailVerificationJob.findOneAndUpdate(
      { _id: job._id, userId: req.user._id, status: job.status },
      { $set: { status: 'Processing', networkStatus: 'Resuming', error: null } },
      { new: true },
    );
    if (!started) return res.status(409).json({ success: false, error: 'Verification job changed state. Refresh and retry.' });
    startEmailVerificationJob(started._id);
    return res.status(202).json({ success: true, job: started });
  } catch (error) {
    console.error('[Advanced Email Verifier] Failed to start job:', error);
    return res.status(500).json({ success: false, error: 'Unable to start verification job.' });
  }
});

router.post('/verify', authenticateToken, requireUser, requireVerifierEntitlement, async (req, res) => {
  const email = normalizeEmailAddress(req.body?.email);
  if (!email.originalEmail) return res.status(400).json({ success: false, error: 'Enter an email address to verify.' });
  try {
    const clientRequestId = String(req.body?.clientRequestId || '').slice(0, 128);
    if (clientRequestId) {
      const existing = await EmailVerificationJob.findOne({ userId: req.user._id, clientRequestId });
      if (existing) return res.status(202).json({ success: true, job: existing, reused: true });
    }
    if (await hasAnotherActiveJob(req.user._id)) {
      return res.status(409).json({ success: false, error: 'Finish or cancel the current verification before starting another job.' });
    }
    const job = await EmailVerificationJob.create({
      userId: req.user._id,
      filename: 'Single email verification',
      clientRequestId: clientRequestId || null,
      imported: 1,
      total: 1,
    });
    await EmailVerificationResult.create({
      userId: req.user._id,
      jobId: job._id,
      originalEmail: email.originalEmail.slice(0, 320),
      email: (email.email || email.originalEmail.toLowerCase()).slice(0, 320),
      domain: email.domain,
      status: 'Pending',
      syntaxStatus: email.valid ? 'Valid' : 'Invalid',
    });
    const started = await EmailVerificationJob.findByIdAndUpdate(job._id, { $set: { status: 'Processing' } }, { new: true });
    startEmailVerificationJob(started._id);
    return res.status(202).json({ success: true, job: started });
  } catch (error) {
    if (error.code === 11000 && req.body?.clientRequestId) {
      const existing = await EmailVerificationJob.findOne({
        userId: req.user._id,
        clientRequestId: String(req.body.clientRequestId).slice(0, 128),
      });
      if (existing) return res.status(202).json({ success: true, job: existing, reused: true });
    }
    console.error('[Advanced Email Verifier] Single verification failed to start:', error);
    return res.status(500).json({ success: false, error: 'Unable to start single email verification.' });
  }
});

router.get('/jobs/:id', authenticateToken, requireUser, requireVerifierEntitlement, async (req, res) => {
  try {
    const job = await EmailVerificationJob.findById(req.params.id).lean();
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Verification job not found.' });
    return res.json({ success: true, job });
  } catch (error) {
    console.error('[Advanced Email Verifier] Failed to load job:', error);
    return res.status(500).json({ success: false, error: 'Unable to load verification job.' });
  }
});

router.post('/jobs/:id/:action', authenticateToken, requireUser, requireVerifierEntitlement, async (req, res) => {
  const { action } = req.params;
  if (!['pause', 'resume', 'cancel'].includes(action)) return res.status(404).json({ success: false, error: 'Unknown verification action.' });
  try {
    const job = await EmailVerificationJob.findById(req.params.id);
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Verification job not found.' });
    if (job.status === 'Processing' && req.params.action === 'resume') {
      return res.json({ success: true, job, reused: true });
    }
    let updated;
    if (action === 'pause' && job.status === 'Processing') {
      updated = await EmailVerificationJob.findOneAndUpdate(
        { _id: job._id, userId: req.user._id, status: 'Processing' },
        { $set: { status: 'Pause Requested' } },
        { new: true },
      );
    } else if (action === 'resume' && ['Paused', 'Failed'].includes(job.status)) {
      updated = await EmailVerificationJob.findOneAndUpdate(
        { _id: job._id, userId: req.user._id, status: job.status },
        { $set: { status: 'Processing', networkStatus: 'Resuming', error: null } },
        { new: true },
      );
      if (updated) startEmailVerificationJob(updated._id);
    } else if (action === 'cancel' && ['Pending', 'Paused'].includes(job.status)) {
      updated = await EmailVerificationJob.findOneAndUpdate(
        { _id: job._id, userId: req.user._id, status: job.status },
        { $set: { status: 'Cancelled', networkStatus: null } },
        { new: true },
      );
    } else if (action === 'cancel' && ['Processing', 'Pause Requested'].includes(job.status)) {
      updated = await EmailVerificationJob.findOneAndUpdate(
        { _id: job._id, userId: req.user._id, status: job.status },
        { $set: { status: 'Cancellation Requested' } },
        { new: true },
      );
    } else if (action === 'cancel' && job.status === 'Cancellation Requested') {
      updated = job;
    } else {
      return res.status(409).json({ success: false, error: `Cannot ${action} a job in ${job.status} state.` });
    }
    if (!updated) return res.status(409).json({ success: false, error: 'Verification job changed state. Refresh and retry.' });
    if (action === 'cancel') cancelEmailVerificationJob(updated._id);
    return res.json({ success: true, job: updated });
  } catch (error) {
    console.error(`[Advanced Email Verifier] Failed to ${action} job:`, error);
    return res.status(500).json({ success: false, error: `Unable to ${action} verification job.` });
  }
});

router.get('/jobs/:id/results', authenticateToken, requireUser, requireVerifierEntitlement, async (req, res) => {
  try {
    const job = await EmailVerificationJob.findById(req.params.id).select('userId').lean();
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Verification job not found.' });
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 100));
    const query = { jobId: req.params.id, userId: req.user._id };
    const [results, total] = await Promise.all([
      EmailVerificationResult.find(query).sort({ _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      EmailVerificationResult.countDocuments(query),
    ]);
    return res.json({ success: true, results, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
  } catch (error) {
    console.error('[Advanced Email Verifier] Failed to load results:', error);
    return res.status(500).json({ success: false, error: 'Unable to load verification results.' });
  }
});

router.get('/jobs/:id/export', authenticateToken, requireUser, requireVerifierEntitlement, async (req, res) => {
  let cursor;
  try {
    const job = await EmailVerificationJob.findById(req.params.id).select('userId status').lean();
    if (!isOwnedJob(job, req.user._id)) return res.status(404).json({ success: false, error: 'Verification job not found.' });
    const format = req.query.format || 'csv';
    if (!['csv', 'txt'].includes(format)) {
      return res.status(400).json({ success: false, error: 'Export format must be csv or txt.' });
    }
    const classification = req.query.classification;
    if (!['Valid', 'Invalid', 'Risky'].includes(classification)) {
      return res.status(400).json({ success: false, error: 'Export classification must be Valid, Invalid, or Risky.' });
    }
    if (job.status !== 'Completed') {
      return res.status(409).json({ success: false, error: 'Wait for verification to complete before exporting classified files.' });
    }
    const resultFilter = { jobId: req.params.id, userId: req.user._id, status: classification };
    const exportCount = await EmailVerificationResult.countDocuments(resultFilter);
    res.setHeader('Content-Type', format === 'csv' ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${classification}.${format}"`);
    res.setHeader('X-Export-Count', String(exportCount));
    res.setHeader('Access-Control-Expose-Headers', 'X-Export-Count');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const write = async (chunk) => {
      if (res.destroyed) throw new Error('Export client disconnected.');
      if (res.write(chunk)) return;
      await new Promise((resolve, reject) => {
        const cleanup = () => {
          res.removeListener('drain', onDrain);
          res.removeListener('close', onClose);
          res.removeListener('error', onError);
        };
        const onDrain = () => { cleanup(); resolve(); };
        const onClose = () => { cleanup(); reject(new Error('Export client disconnected.')); };
        const onError = (error) => { cleanup(); reject(error); };
        res.once('drain', onDrain);
        res.once('close', onClose);
        res.once('error', onError);
        if (res.destroyed) onClose();
      });
    };
    cursor = EmailVerificationResult.find(resultFilter)
      .select('originalEmail email')
      .sort({ _id: 1 })
      .lean()
      .cursor();
    for await (const result of cursor) {
      const email = String(result.originalEmail || result.email || '').replace(/[\r\n\t]/g, '').trim();
      if (format === 'txt') {
        await write(`${email}\n`);
      } else {
        await write(`${csvEmailField(email)}\n`);
      }
    }
    return res.end();
  } catch (error) {
    if (cursor) await cursor.close().catch(() => {});
    if (res.destroyed) return;
    console.error('[Advanced Email Verifier] Export failed:', error);
    if (!res.headersSent) return res.status(500).json({ success: false, error: 'Unable to export verification results.' });
    return res.destroy();
  }
});

router.delete('/jobs/:id', authenticateToken, requireUser, requireVerifierEntitlement, async (req, res) => {
  try {
    const job = await EmailVerificationJob.findOne({ _id: req.params.id, userId: req.user._id });
    if (!job) return res.status(404).json({ success: false, error: 'Verification job not found.' });
    if (['Queued', 'Processing', 'Pause Requested', 'Cancellation Requested'].includes(job.status)) {
      return res.status(409).json({ success: false, error: 'Cancel the active verification task and wait for it to stop before deleting it.' });
    }
    await EmailVerificationJob.deleteOne({ _id: job._id, userId: req.user._id });
    await EmailVerificationResult.deleteMany({ jobId: job._id, userId: req.user._id });
    return res.json({ success: true, deleted: true });
  } catch (error) {
    console.error('[Advanced Email Verifier] Failed to delete job:', error);
    return res.status(500).json({ success: false, error: 'Unable to delete verification job.' });
  }
});

module.exports = router;
