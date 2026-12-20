const EmailVerificationJob = require('../models/EmailVerificationJob.js');
const EmailVerificationResult = require('../models/EmailVerificationResult.js');
const { classifyEmailAddress, lookupDomainMxWithRetry } = require('./emailVerifier.js');

const activeJobs = new Map();
const BATCH_SIZE = 100;
const DNS_RETRYABLE_STATUSES = new Set(['Temporary DNS Failure', 'DNS Error']);
const COUNTER_BY_STATUS = {
  Valid: 'valid',
  Invalid: 'invalid',
  'Catch-All': 'catchAll',
  Risky: 'risky',
  Unknown: 'unknown',
};

function isTemporaryNetworkError(error) {
  return ['EAI_AGAIN', 'ETIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ESERVFAIL', 'ECONNABORTED', 'ENETUNREACH']
    .includes(error?.code)
    || ['MongoNetworkError', 'MongoServerSelectionError', 'MongooseServerSelectionError'].includes(error?.name);
}

function createCancellationError() {
  const error = new Error('Verification cancellation requested');
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfCancelled(signal) {
  if (signal.aborted) throw createCancellationError();
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(createCancellationError());
      return;
    }
    if (ms <= 0) {
      resolve();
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

async function throwIfCancellationRequested(jobId, controller) {
  throwIfCancelled(controller.signal);
  const currentJob = await EmailVerificationJob.findById(jobId).select('status').lean();
  if (currentJob?.status === 'Cancellation Requested') {
    controller.abort();
    throw createCancellationError();
  }
}

async function reconcileVerificationProgress(job, signal) {
  if (signal) throwIfCancelled(signal);
  const hasCompletedResults = await EmailVerificationResult.exists({ jobId: job._id, status: { $ne: 'Pending' } });
  if (!hasCompletedResults) return;
  if (signal) throwIfCancelled(signal);
  const grouped = await EmailVerificationResult.aggregate([
    { $match: { jobId: job._id } },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]);
  const progress = { processed: 0, valid: 0, invalid: 0, catchAll: 0, risky: 0, unknown: 0 };
  for (const { _id: status, count } of grouped) {
    if (status === 'Pending') continue;
    progress.processed += count;
    if (COUNTER_BY_STATUS[status]) progress[COUNTER_BY_STATUS[status]] += count;
  }
  if (signal) throwIfCancelled(signal);
  await EmailVerificationJob.updateOne(
    { _id: job._id, status: 'Processing' },
    { $set: progress },
  );
}

async function lookupBatchDomains(job, records, domainMemo, controller) {
  const { signal } = controller;
  const domains = [...new Set(records.map((record) => record.domain).filter((domain) => domain && !domainMemo.has(domain)))];
  const recordsByDomain = new Map();
  for (const record of records) {
    if (!record.domain) continue;
    const grouped = recordsByDomain.get(record.domain);
    if (grouped) grouped.push(record);
    else recordsByDomain.set(record.domain, [record]);
  }
  let nextIndex = 0;
  const workerCount = Math.min(job.concurrency, domains.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < domains.length) {
      await throwIfCancellationRequested(job._id, controller);
      const domain = domains[nextIndex];
      nextIndex += 1;
      await pause(job.delayMs, signal);
      await throwIfCancellationRequested(job._id, controller);
      const domainRecords = recordsByDomain.get(domain) || [];
      const completedRetries = domainRecords.reduce((highest, record) => Math.max(highest, record.networkRetryCount || 0), 0);
      const maxRetries = Number.isInteger(job.maxRetryAttempts) ? job.maxRetryAttempts : 3;
      const retryDelayMs = Number.isInteger(job.retryDelayMs) ? job.retryDelayMs : 500;
      domainMemo.set(domain, await lookupDomainMxWithRetry(domain, {
        maxRetries: Math.max(0, maxRetries - completedRetries),
        retryDelayMs,
        signal,
        shouldCancel: async () => {
          const currentJob = await EmailVerificationJob.findById(job._id).select('status').lean();
          if (currentJob?.status === 'Cancellation Requested') {
            controller.abort();
            return true;
          }
          return false;
        },
        onRetry: async () => {
          await throwIfCancellationRequested(job._id, controller);
          await EmailVerificationResult.updateMany(
            { jobId: job._id, domain, status: 'Pending' },
            { $inc: { networkRetryCount: 1 } },
          );
          await EmailVerificationJob.updateOne(
            { _id: job._id, status: 'Processing' },
            { $set: { networkStatus: 'Retrying' } },
          );
        },
      }));
      throwIfCancelled(signal);
    }
  });
  try {
    await Promise.all(workers);
  } catch (error) {
    if (signal.aborted || error?.code === 'ABORT_ERR') await Promise.allSettled(workers);
    throw error;
  }
}

async function runEmailVerificationJob(jobId) {
  const jobKey = String(jobId);
  if (activeJobs.has(jobKey)) return;
  const controller = new AbortController();
  activeJobs.set(jobKey, controller);
  try {
    const initialJob = await EmailVerificationJob.findById(jobId);
    if (initialJob?.status === 'Processing') await reconcileVerificationProgress(initialJob, controller.signal);

    while (true) {
      const job = await EmailVerificationJob.findById(jobId);
      if (!job) return;
      if (job.status === 'Cancellation Requested') {
        controller.abort();
        await EmailVerificationJob.updateOne(
          { _id: jobId, status: 'Cancellation Requested' },
          { $set: { status: 'Cancelled', networkStatus: null } },
        );
        return;
      }
      if (job.status === 'Pause Requested') {
        await EmailVerificationJob.updateOne({ _id: jobId, status: 'Pause Requested' }, { $set: { status: 'Paused' } });
        return;
      }
      if (job.status !== 'Processing') return;

      await EmailVerificationJob.updateOne(
        { _id: jobId, status: 'Processing' },
        { $set: { networkStatus: 'Verifying' } },
      );
      const records = await EmailVerificationResult.find({ jobId, status: 'Pending' })
        .sort({ _id: 1 })
        .limit(BATCH_SIZE)
        .lean();
      if (!records.length) {
        await EmailVerificationJob.updateOne(
          { _id: jobId, status: 'Processing' },
          { $set: { status: job.processed >= job.total ? 'Completed' : 'Failed', networkStatus: null } },
        );
        return;
      }

      const domainMemo = new Map();
      await lookupBatchDomains(job, records, domainMemo, controller);
      await throwIfCancellationRequested(jobId, controller);
      const operations = records.map((record) => {
        const verification = classifyEmailAddress(
          record.originalEmail,
          record.domain ? domainMemo.get(record.domain) : null,
        );
        return {
          updateOne: {
            filter: { _id: record._id, status: 'Pending' },
            update: { $set: verification },
          },
        };
      });
      await EmailVerificationResult.bulkWrite(operations, { ordered: false });

      const updatedRecords = await EmailVerificationResult.find({ _id: { $in: records.map((record) => record._id) } }).lean();
      const delta = { processed: 0, valid: 0, invalid: 0, catchAll: 0, risky: 0, unknown: 0 };
      for (const result of updatedRecords) {
        if (result.status === 'Pending') continue;
        delta.processed += 1;
        if (COUNTER_BY_STATUS[result.status]) delta[COUNTER_BY_STATUS[result.status]] += 1;
      }
      await EmailVerificationJob.updateOne(
        { _id: jobId, status: { $in: ['Processing', 'Pause Requested', 'Cancellation Requested'] } },
        { $inc: delta },
      );
      await EmailVerificationJob.updateOne(
        { _id: jobId, status: 'Processing' },
        { $set: { networkStatus: null } },
      );
    }
  } catch (error) {
    const currentJob = await EmailVerificationJob.findById(jobId).select('status').lean().catch(() => null);
    if (controller.signal.aborted || error?.code === 'ABORT_ERR' || currentJob?.status === 'Cancellation Requested') {
      await EmailVerificationJob.updateOne(
        { _id: jobId, status: 'Cancellation Requested' },
        { $set: { status: 'Cancelled', networkStatus: null } },
      );
      return;
    }
    console.error('[Advanced Email Verifier] Job processing failed:', error);
    if (isTemporaryNetworkError(error)) {
      await EmailVerificationJob.updateOne(
        { _id: jobId, status: { $in: ['Processing', 'Pause Requested'] } },
        { $set: { status: 'Paused', networkStatus: 'Reconnecting', error: 'Network interrupted. Saved results are preserved; resume continues with pending addresses.' } },
      );
    } else {
      await EmailVerificationJob.updateOne(
        { _id: jobId, status: { $in: ['Processing', 'Pause Requested', 'Cancellation Requested'] } },
        { $set: { status: 'Failed', networkStatus: null, error: 'Verification job failed. Saved results are available; resume to retry pending addresses.' } },
      );
    }
  } finally {
    if (activeJobs.get(jobKey) === controller) activeJobs.delete(jobKey);
  }
}

function startEmailVerificationJob(jobId) {
  setImmediate(() => runEmailVerificationJob(jobId));
}

function cancelEmailVerificationJob(jobId) {
  const controller = activeJobs.get(String(jobId));
  if (controller && !controller.signal.aborted) controller.abort();
}

async function recoverEmailVerificationJobs() {
  const cancelled = await EmailVerificationJob.updateMany(
    { status: 'Cancellation Requested' },
    { $set: { status: 'Cancelled', networkStatus: null } },
  );
  const result = await EmailVerificationJob.updateMany(
    { status: { $in: ['Processing', 'Pause Requested'] } },
    { $set: { status: 'Paused', networkStatus: 'Reconnecting', error: 'Interrupted by application restart; saved results are preserved and pending addresses can resume.' } },
  );
  return (cancelled.modifiedCount || 0) + (result.modifiedCount || 0);
}

module.exports = {
  cancelEmailVerificationJob,
  recoverEmailVerificationJobs,
  reconcileVerificationProgress,
  runEmailVerificationJob,
  startEmailVerificationJob,
};
