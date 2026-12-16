const SendingJob = require('../models/SendingJob.js');
const SendingRecipient = require('../models/SendingRecipient.js');

const RECIPIENT_BATCH_SIZE = 500;
const SUCCESS_STATUSES = new Set(['Accepted', 'Submitted', 'Delivered', 'Success']);
const UNCERTAIN_STATUSES = new Set(['Unknown', 'Uncertain']);
const PENDING_STATUSES = new Set(['Pending', 'Queued']);

function getRecipientKey(channel, recipient) {
  const address = String(recipient || '').trim();
  return channel === 'email' ? address.toLowerCase() : address;
}

function getStatusCounters(status) {
  if (SUCCESS_STATUSES.has(status)) return { successCount: 1 };
  if (status === 'Failed') return { failedCount: 1 };
  if (status === 'Processing') return { processingCount: 1 };
  if (status === 'Retrying') return { retryingCount: 1 };
  if (status === 'Deferred') return { deferredCount: 1 };
  if (UNCERTAIN_STATUSES.has(status)) return { unknownCount: 1 };
  if (status === 'Cancelled') return { cancelledCount: 1 };
  if (PENDING_STATUSES.has(status)) return { pendingCount: 1 };
  return {};
}

function incrementCounters(counters, status, amount) {
  for (const [field, count] of Object.entries(getStatusCounters(status))) {
    counters[field] = (counters[field] || 0) + (count * amount);
  }
}

function createCounterSummary(recipients) {
  const counters = {
    totalRecipients: recipients.length,
    pendingCount: 0,
    processingCount: 0,
    retryingCount: 0,
    deferredCount: 0,
    successCount: 0,
    failedCount: 0,
    unknownCount: 0,
    cancelledCount: 0,
    processedCount: 0,
    retryCount: 0,
  };
  for (const recipient of recipients) {
    incrementCounters(counters, recipient.status, 1);
    if (!PENDING_STATUSES.has(recipient.status)) counters.processedCount += 1;
    counters.retryCount += Math.max(0, (recipient.attempts || 0) - 1);
  }
  return counters;
}

function mergeDuplicateRecipient(current, candidate) {
  if (!current) return candidate;
  const statusPriority = {
    Pending: 0, Queued: 0, Processing: 1, Retrying: 2, Deferred: 2,
    Failed: 3, Cancelled: 3, Unknown: 4, Uncertain: 4,
    Submitted: 5, Delivered: 5, Success: 5, Accepted: 5,
  };
  const currentPriority = statusPriority[current.status] || 0;
  const candidatePriority = statusPriority[candidate.status] || 0;
  const winner = candidatePriority > currentPriority ||
    (candidatePriority === currentPriority &&
      new Date(candidate.processedAt || 0) > new Date(current.processedAt || 0))
    ? candidate
    : current;
  const attempts = Math.max(current.attempts || 0, candidate.attempts || 0);
  const attemptHistory = [...(current.attemptHistory || []), ...(candidate.attemptHistory || [])]
    .sort((left, right) => new Date(left.attemptedAt || 0) - new Date(right.attemptedAt || 0));
  return {
    ...winner,
    attempts,
    attemptHistory,
    failedRecipientCleared: Boolean(current.failedRecipientCleared && candidate.failedRecipientCleared),
    recipientOrdinal: Math.min(current.recipientOrdinal, candidate.recipientOrdinal),
  };
}

function toRecipientRecord(job, recipient, recipientOrdinal) {
  const value = typeof recipient === 'string' ? { recipient } : recipient;
  const address = String(value.recipient || '').trim();
  return {
    jobId: job._id,
    userId: job.userId,
    channel: job.channel,
    recipient: address,
    recipientKey: getRecipientKey(job.channel, address),
    recipientOrdinal,
    status: value.status || 'Queued',
    providerMessageId: value.providerMessageId,
    error: value.error,
    failedRecipientCleared: Boolean(value.failedRecipientCleared),
    attempts: Number(value.attempts) || 0,
    attemptHistory: value.attemptHistory || [],
    workerId: value.workerId,
    smtpResponseCode: value.smtpResponseCode,
    nextAttemptAt: value.nextAttemptAt,
    processedAt: value.processedAt,
  };
}

async function writeRecipientBatch(recipients, batchSize = RECIPIENT_BATCH_SIZE) {
  for (let index = 0; index < recipients.length; index += batchSize) {
    const batch = recipients.slice(index, index + batchSize);
    const operations = batch.map(recipient => ({
      updateOne: {
        filter: { jobId: recipient.jobId, recipientKey: recipient.recipientKey },
        update: { $setOnInsert: recipient },
        upsert: true,
      },
    }));
    await SendingRecipient.bulkWrite(operations, { ordered: false });
  }
}

async function createRecipientsForJob(job, addresses, { status = 'Queued', batchSize = RECIPIENT_BATCH_SIZE } = {}) {
  let insertedCandidates = 0;
  let recipientOrdinal = 0;
  for (let index = 0; index < addresses.length; index += batchSize) {
    const batch = new Map();
    for (const value of addresses.slice(index, index + batchSize)) {
      const recipient = toRecipientRecord(job, { recipient: value, status }, recipientOrdinal++);
      if (recipient.recipientKey && !batch.has(recipient.recipientKey)) {
        batch.set(recipient.recipientKey, recipient);
      }
    }
    const records = [...batch.values()];
    await writeRecipientBatch(records, batchSize);
    insertedCandidates += records.length;
  }
  const totalRecipients = await SendingRecipient.countDocuments({ jobId: job._id });
  return { totalRecipients, insertedCandidates };
}

async function clearPriorActiveEmailFailures(userId, newJobId) {
  if (!userId || !newJobId) throw new Error('A user ID and new sending-job ID are required to reset failed recipients.');
  const [normalizedResult, legacyResult] = await Promise.all([
    SendingRecipient.updateMany(
      {
        userId,
        channel: 'email',
        jobId: { $ne: newJobId },
        status: 'Failed',
        failedRecipientCleared: { $ne: true },
      },
      { $set: { failedRecipientCleared: true } },
    ),
    SendingJob.updateMany(
      {
        userId,
        channel: 'email',
        _id: { $ne: newJobId },
        'recipients.status': 'Failed',
      },
      { $set: { 'recipients.$[recipient].failedRecipientCleared': true } },
      { arrayFilters: [{ 'recipient.status': 'Failed' }] },
    ),
  ]);
  return {
    normalizedRecipients: normalizedResult.modifiedCount || 0,
    legacyRecipients: legacyResult.modifiedCount || 0,
  };
}

async function migrateLegacyEmailJob(job, { batchSize = RECIPIENT_BATCH_SIZE } = {}) {
  const uniqueRecipients = new Map();
  let ordinal = 0;
  for (const legacyRecipient of job.recipients || []) {
    const record = toRecipientRecord(job, legacyRecipient, ordinal++);
    if (!record.recipientKey) continue;
    uniqueRecipients.set(record.recipientKey, mergeDuplicateRecipient(
      uniqueRecipients.get(record.recipientKey),
      record,
    ));
  }

  const records = [...uniqueRecipients.values()];
  await SendingJob.updateOne(
    { _id: job._id, recipientStorageVersion: { $ne: 2 } },
    { $set: { recipientStorageState: 'Migrating' } },
  );
  await writeRecipientBatch(records, batchSize);

  const storedCount = await SendingRecipient.countDocuments({ jobId: job._id });
  if (storedCount !== records.length) {
    throw new Error(`Recipient migration verification failed for job ${job._id}: expected ${records.length}, found ${storedCount}.`);
  }
  const counters = createCounterSummary(records);
  const migration = await SendingJob.updateOne(
    { _id: job._id, recipientStorageVersion: { $ne: 2 } },
    {
      $set: {
        recipientStorageVersion: 2,
        recipientStorageState: 'Verified',
        recipientMigrationVerifiedAt: new Date(),
        ...counters,
      },
    },
  );
  if (migration.modifiedCount !== 1) {
    const currentJob = await SendingJob.findById(job._id).select('recipientStorageVersion');
    if (currentJob?.recipientStorageVersion !== 2) {
      throw new Error(`Recipient migration could not commit for job ${job._id}.`);
    }
  }
  return { jobId: String(job._id), migratedRecipients: storedCount };
}

async function migrateLegacyEmailJobs({ batchSize = RECIPIENT_BATCH_SIZE, onJobMigrated } = {}) {
  await SendingRecipient.createIndexes();
  const cursor = SendingJob.find({
    channel: 'email',
    recipientStorageVersion: { $ne: 2 },
  })
    .select('_id userId channel recipients')
    .lean()
    .cursor({ batchSize: 1 });
  let migratedJobs = 0;
  let migratedRecipients = 0;
  try {
    for await (const job of cursor) {
      const result = await migrateLegacyEmailJob(job, { batchSize });
      migratedJobs += 1;
      migratedRecipients += result.migratedRecipients;
      onJobMigrated?.(result);
    }
  } finally {
    await cursor.close();
  }
  return { migratedJobs, migratedRecipients };
}

module.exports = {
  RECIPIENT_BATCH_SIZE,
  clearPriorActiveEmailFailures,
  createCounterSummary,
  createRecipientsForJob,
  getRecipientKey,
  getStatusCounters,
  migrateLegacyEmailJob,
  migrateLegacyEmailJobs,
  writeRecipientBatch,
};
