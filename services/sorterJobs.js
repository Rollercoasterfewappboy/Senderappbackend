const SorterJob = require('../models/SorterJob.js');
const SorterResult = require('../models/SorterResult.js');
const SorterCache = require('../models/SorterCache.js');
const { DEFINITION_VERSION, lookupDomainMx } = require('./emailSorter.js');

const activeJobs = new Map();
const BATCH_SIZE = 250;
const DNS_CONCURRENCY = 5;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function isTemporaryNetworkError(error) {
  return ['EAI_AGAIN', 'ETIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ESERVFAIL', 'ECONNABORTED', 'ENETUNREACH']
    .includes(error?.code)
    || ['MongoNetworkError', 'MongoServerSelectionError', 'MongooseServerSelectionError'].includes(error?.name);
}

function createCancellationError() {
  const error = new Error('Sorter task cancellation requested');
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfCancelled(signal) {
  if (signal.aborted) throw createCancellationError();
}

async function throwIfCancellationRequested(jobId, controller) {
  throwIfCancelled(controller.signal);
  const currentJob = await SorterJob.findById(jobId).select('status').lean();
  if (currentJob?.status === 'Cancellation Requested') {
    controller.abort();
    throw createCancellationError();
  }
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(createCancellationError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createCancellationError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForRetry(jobId, ms, controller) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    await throwIfCancellationRequested(jobId, controller);
    await wait(Math.min(250, deadline - Date.now()), controller.signal);
  }
}

async function setNetworkStatus(jobId, status) {
  await SorterJob.updateOne(
    { _id: jobId, status: 'Processing' },
    { $set: { networkStatus: status } },
  );
}

async function reconcileJobProgress(job, signal) {
  if (signal) throwIfCancelled(signal);
  const hasCompletedResults = await SorterResult.exists({ jobId: job._id, status: { $ne: 'Pending' } });
  if (!hasCompletedResults) return;
  if (signal) throwIfCancelled(signal);
  const grouped = await SorterResult.aggregate([
    { $match: { jobId: job._id } },
    {
      $group: {
        _id: { status: '$status', provider: '$provider', dnsStatus: '$dnsStatus' },
        count: { $sum: 1 },
      },
    },
  ]);
  const progress = { processed: 0, classified: 0, unidentified: 0, invalid: 0, failedLookups: 0, providerCounts: {} };
  for (const group of grouped) {
    const status = group._id.status;
    const count = group.count;
    if (status !== 'Pending') progress.processed += count;
    if (status === 'Classified' && group._id.provider) {
      progress.classified += count;
      progress.providerCounts[group._id.provider] = (progress.providerCounts[group._id.provider] || 0) + count;
    } else if (status === 'Invalid') {
      progress.invalid += count;
    } else if (status !== 'Pending') {
      progress.unidentified += count;
      if (['DNS Error', 'Temporary DNS Failure'].includes(group._id.dnsStatus)) {
        progress.failedLookups += count;
      }
    }
  }
  if (signal) throwIfCancelled(signal);
  await SorterJob.updateOne({ _id: job._id, status: 'Processing' }, { $set: progress });
}

async function lookupDomains(job, records, domains, controller) {
  const { signal } = controller;
  const { userId } = job;
  const found = new Map();
  const recordsByDomain = new Map();
  for (const record of records) {
    if (!record.domain) continue;
    const grouped = recordsByDomain.get(record.domain);
    if (grouped) grouped.push(record);
    else recordsByDomain.set(record.domain, [record]);
  }
  const cachedEntries = await SorterCache.find({
    userId,
    domain: { $in: domains },
    expiresAt: { $gt: new Date() },
    definitionVersion: DEFINITION_VERSION,
  }).lean();
  for (const cached of cachedEntries) found.set(cached.domain, cached);
  const uncached = domains.filter((domain) => !found.has(domain));

  for (let index = 0; index < uncached.length; index += DNS_CONCURRENCY) {
    await throwIfCancellationRequested(job._id, controller);
    const batch = uncached.slice(index, index + DNS_CONCURRENCY);
    const outcomePromises = batch.map(async (domain) => {
      await throwIfCancellationRequested(job._id, controller);
      let outcome = await lookupDomainMx(domain, undefined, signal);
      await throwIfCancellationRequested(job._id, controller);
      const domainRecords = recordsByDomain.get(domain) || [];
      let completedRetries = domainRecords.reduce((highest, record) => Math.max(highest, record.networkRetryCount || 0), 0);
      const maxRetries = Number.isInteger(job.maxRetryAttempts) ? job.maxRetryAttempts : 3;
      const retryDelayMs = Number.isInteger(job.retryDelayMs) ? job.retryDelayMs : 500;
      while (['Temporary DNS Failure', 'DNS Error'].includes(outcome.dnsStatus) && completedRetries < maxRetries) {
        await throwIfCancellationRequested(job._id, controller);
        await SorterResult.updateMany(
          { jobId: job._id, domain, status: 'Pending' },
          { $inc: { networkRetryCount: 1 } },
        );
        completedRetries += 1;
        await setNetworkStatus(job._id, 'Retrying');
        await waitForRetry(job._id, Math.min(30000, retryDelayMs * (2 ** Math.min(completedRetries - 1, 5))), controller);
        await throwIfCancellationRequested(job._id, controller);
        outcome = await lookupDomainMx(domain, undefined, signal);
        await throwIfCancellationRequested(job._id, controller);
      }
      return outcome;
    });
    let outcomes;
    try {
      outcomes = await Promise.all(outcomePromises);
    } catch (error) {
      if (signal.aborted || error?.code === 'ABORT_ERR') await Promise.allSettled(outcomePromises);
      throw error;
    }
    await throwIfCancellationRequested(job._id, controller);
    const cacheOperations = [];
    for (const outcome of outcomes) {
      const cacheEntry = {
        userId,
        domain: outcome.domain,
        provider: outcome.provider,
        providerCategory: outcome.providerCategory,
        confidence: outcome.confidence,
        mxRecords: outcome.mxRecords,
        dnsStatus: outcome.dnsStatus,
        evidence: outcome.evidence,
        checkedAt: new Date(),
        expiresAt: new Date(Date.now() + CACHE_TTL_MS),
        definitionVersion: DEFINITION_VERSION,
      };
      if (!['Temporary DNS Failure', 'DNS Error'].includes(outcome.dnsStatus)) {
        cacheOperations.push({
          updateOne: {
            filter: { userId, domain: outcome.domain },
            update: { $set: cacheEntry },
            upsert: true,
          },
        });
      }
      found.set(outcome.domain, cacheEntry);
    }
    if (cacheOperations.length) await SorterCache.bulkWrite(cacheOperations, { ordered: false });
  }
  return found;
}

async function runSorterJob(jobId) {
  const jobKey = String(jobId);
  if (activeJobs.has(jobKey)) return;
  const controller = new AbortController();
  activeJobs.set(jobKey, controller);
  try {
    const initialJob = await SorterJob.findById(jobId);
    if (initialJob?.status === 'Processing') await reconcileJobProgress(initialJob, controller.signal);
    while (true) {
      const job = await SorterJob.findById(jobId);
      if (!job) return;
      if (job.status === 'Cancellation Requested') {
        controller.abort();
        await SorterJob.updateOne(
          { _id: jobId, status: 'Cancellation Requested' },
          { $set: { status: 'Cancelled', networkStatus: null } },
        );
        return;
      }
      if (job.status === 'Pause Requested') {
        await SorterJob.updateOne({ _id: jobId, status: 'Pause Requested' }, { $set: { status: 'Paused' } });
        return;
      }
      if (job.status !== 'Processing') return;

      await setNetworkStatus(jobId, 'Sorting');
      const records = await SorterResult.find({ jobId, status: 'Pending' }).sort({ _id: 1 }).limit(BATCH_SIZE).lean();
      if (!records.length) {
        const status = job.processed >= job.total ? 'Completed' : (job.processed ? 'Partially Completed' : 'Failed');
        await SorterJob.updateOne(
          { _id: jobId, status: 'Processing' },
          { $set: { status, networkStatus: null, ...(status === 'Failed' ? { error: 'Some imported records were not available to process.' } : {}) } },
        );
        return;
      }

      const domains = [...new Set(records.map((record) => record.domain).filter(Boolean))];
      const domainResults = await lookupDomains(job, records, domains, controller);
      await throwIfCancellationRequested(jobId, controller);
      const operations = records.map((record) => {
        if (!record.domain) {
          return {
            updateOne: {
              filter: { _id: record._id, status: 'Pending' },
              update: { $set: { status: 'Invalid', dnsStatus: 'Invalid Address', confidence: 'Unknown', evidence: 'The imported value is not a valid email address.' } },
            },
          };
        }
        const result = domainResults.get(record.domain);
        const isInvalid = result?.dnsStatus === 'Invalid Domain' || result?.dnsStatus === 'Null MX';
        return {
          updateOne: {
            filter: { _id: record._id, status: 'Pending' },
            update: {
              $set: {
                status: result?.provider ? 'Classified' : isInvalid ? 'Invalid' : 'Unknown',
                provider: result?.provider || null,
                providerCategory: result?.providerCategory || null,
                confidence: result?.confidence || 'Unknown',
                mxRecords: result?.mxRecords || [],
                dnsStatus: result?.dnsStatus || 'DNS Error',
                evidence: result?.evidence || 'No classification evidence is available.',
              },
            },
          },
        };
      });
      await SorterResult.bulkWrite(operations, { ordered: false });

      const updatedRecords = await SorterResult.find({ _id: { $in: records.map((record) => record._id) } }).lean();
      const delta = { classified: 0, unidentified: 0, invalid: 0, failedLookups: 0, providerCounts: { ...(job.providerCounts || {}) } };
      for (const result of updatedRecords) {
        if (result.status === 'Classified' && result.provider) {
          delta.classified += 1;
          delta.providerCounts[result.provider] = (delta.providerCounts[result.provider] || 0) + 1;
        } else if (result.status === 'Invalid') {
          delta.invalid += 1;
        } else {
          delta.unidentified += 1;
          if (['DNS Error', 'Temporary DNS Failure'].includes(result.dnsStatus)) delta.failedLookups += 1;
        }
      }
      await SorterJob.updateOne(
        { _id: jobId, status: { $in: ['Processing', 'Pause Requested', 'Cancellation Requested'] } },
        {
          $inc: {
            processed: updatedRecords.length,
            classified: delta.classified,
            unidentified: delta.unidentified,
            invalid: delta.invalid,
            failedLookups: delta.failedLookups,
          },
          $set: { providerCounts: delta.providerCounts },
        },
      );
      await setNetworkStatus(jobId, null);
    }
  } catch (error) {
    const currentJob = await SorterJob.findById(jobId).select('status').lean().catch(() => null);
    if (controller.signal.aborted || error?.code === 'ABORT_ERR' || currentJob?.status === 'Cancellation Requested') {
      await SorterJob.updateOne(
        { _id: jobId, status: 'Cancellation Requested' },
        { $set: { status: 'Cancelled', networkStatus: null } },
      );
      return;
    }
    console.error('[Email Sorter] Job processing failed:', error);
    if (isTemporaryNetworkError(error)) {
      await SorterJob.updateOne(
        { _id: jobId, status: { $in: ['Processing', 'Pause Requested'] } },
        { $set: { status: 'Paused', networkStatus: 'Reconnecting', error: 'Network interrupted. Saved results are preserved; resume continues with pending records.' } },
      );
    } else {
      await SorterJob.updateOne(
        { _id: jobId, status: { $in: ['Processing', 'Pause Requested', 'Cancellation Requested'] } },
        { $set: { status: 'Failed', networkStatus: null, error: 'Sorter job failed while processing. Completed results remain saved.' } },
      );
    }
  } finally {
    if (activeJobs.get(jobKey) === controller) activeJobs.delete(jobKey);
  }
}

function startSorterJob(jobId) {
  setImmediate(() => runSorterJob(jobId));
}

function cancelSorterJob(jobId) {
  const controller = activeJobs.get(String(jobId));
  if (controller && !controller.signal.aborted) controller.abort();
}

async function recoverSorterJobs() {
  const cancelled = await SorterJob.updateMany(
    { status: 'Cancellation Requested' },
    { $set: { status: 'Cancelled', networkStatus: null } },
  );
  const result = await SorterJob.updateMany(
    { status: { $in: ['Processing', 'Pause Requested'] } },
    { $set: { status: 'Paused', networkStatus: 'Reconnecting', error: 'Interrupted by application restart; saved results are preserved and pending records can resume.' } },
  );
  return (cancelled.modifiedCount || 0) + (result.modifiedCount || 0);
}

module.exports = { cancelSorterJob, recoverSorterJobs, reconcileJobProgress, runSorterJob, startSorterJob };
