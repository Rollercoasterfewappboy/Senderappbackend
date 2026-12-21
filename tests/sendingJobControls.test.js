import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const require = createRequire(import.meta.url);
const SendingJob = require('../models/SendingJob.js');
const SendingRecipient = require('../models/SendingRecipient.js');
const SorterLicense = require('../models/SorterLicense.js');
const EmailProvider = require('../models/EmailProvider.js');
const {
  SENDER_PRODUCT_ID,
  generateProductLicenseKey,
  hashLicenseKey,
  maskLicenseKey,
} = require('../services/sorterLicensing.js');
const emailSenders = require('../utils/emailSenders.js');
const sendEmailWithProvider = vi.spyOn(emailSenders, 'sendEmailWithProvider');
const {
  cancelSendingJob,
  pauseSendingJob,
  recoverQueuedJobs,
  resumeSendingJob,
  startSendingJob,
} = require('../services/sendingJobs.js');
const { createRecipientsForJob } = require('../services/sendingRecipients.js');

let mongoServer;
let emailProviderLookup;

function deferred() {
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  return { promise, resolve };
}

async function waitForJob(jobId, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await SendingJob.findById(jobId);
    if (job && await predicate(job)) return job;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Sending job ${jobId} did not reach the expected state`);
}

async function createEmailJob(recipients, threadCount = 1) {
  const userId = new mongoose.Types.ObjectId();
  const licenseKey = generateProductLicenseKey(SENDER_PRODUCT_ID);
  await SorterLicense.create({
    product: SENDER_PRODUCT_ID,
    keyHash: hashLicenseKey(licenseKey),
    keyId: new mongoose.Types.ObjectId().toString(),
    maskedKey: maskLicenseKey(licenseKey),
    status: 'Redeemed',
    redemptionStatus: 'Redeemed',
    entitlementActive: true,
    createdBy: 'test-admin',
    assignedTo: userId,
    redeemedBy: userId,
    redeemedAt: new Date(),
  });
  const job = await SendingJob.create({
    userId,
    channel: 'email',
    status: 'Queued',
    payload: { subject: 'Test', body: '<p>Test</p>', fromEmail: 'sender@example.com' },
    recipients: recipients.map(recipient => ({ recipient, status: 'Queued' })),
  });
  emailProviderLookup.mockResolvedValue({
    userId,
    provider: 'smtp',
    smtp: [{
      name: 'primary',
      enabled: true,
      host: 'smtp.example.com',
      port: '587',
      multithreadingEnabled: threadCount > 1,
      threadCount,
      maxConcurrentConnections: threadCount,
      sendingDelayEnabled: false,
    }],
  });
  return job;
}

async function createNormalizedEmailJob(recipients, threadCount = 1) {
  const job = await createEmailJob([], threadCount);
  job.recipientStorageVersion = 2;
  job.recipientStorageState = 'Ready';
  job.totalRecipients = recipients.length;
  job.pendingCount = recipients.length;
  await job.save();
  await createRecipientsForJob(job, recipients, { status: 'Queued' });
  return job;
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
  await mongoose.connect(mongoServer.getUri());
  emailProviderLookup = vi.spyOn(EmailProvider, 'findOne');
}, 40000);

afterEach(async () => {
  await SendingJob.deleteMany({});
  await SendingRecipient.deleteMany({});
  await SorterLicense.deleteMany({});
  await EmailProvider.deleteMany({});
  vi.clearAllMocks();
});

afterAll(async () => {
  emailProviderLookup?.mockRestore();
  await mongoose.disconnect();
  await mongoServer?.stop();
});

describe('sending job controls', () => {
  it('processes Resend jobs from their saved provider snapshot and records accepted message IDs', async () => {
    const job = await createNormalizedEmailJob(['resend@example.com']);
    job.smtpSettingsSnapshot = {
      provider: 'resend',
      resend: { apiKey: 'key-saved-for-this-job' },
    };
    await job.save();
    emailProviderLookup.mockResolvedValue({
      userId: job.userId,
      provider: 'resend',
      resend: { apiKey: 'newer-key-saved-after-queueing' },
    });
    sendEmailWithProvider.mockImplementation(async ({ providerDoc }) => ({
      success: true,
      providerMessageId: providerDoc.resend.apiKey === 'key-saved-for-this-job' ? 'resend-id-1' : null,
    }));

    await startSendingJob(job._id);
    const completedJob = await waitForJob(job._id, current => current.operationState === 'Completed');
    const recipient = await SendingRecipient.findOne({ jobId: job._id }).lean();

    expect(sendEmailWithProvider).toHaveBeenCalledTimes(1);
    expect(sendEmailWithProvider.mock.calls[0][0].providerDoc).toMatchObject({
      provider: 'resend',
      resend: { apiKey: 'key-saved-for-this-job' },
    });
    expect(sendEmailWithProvider.mock.calls[0][0].idempotencyKey).toBe(`ig-${job._id}-0`);
    expect(recipient).toMatchObject({ status: 'Accepted', providerMessageId: 'resend-id-1' });
    expect(completedJob).toMatchObject({ successCount: 1, failedCount: 0 });
  }, 20000);

  it('fails and reports a queued Resend job when required saved provider credentials are absent', async () => {
    const job = await createNormalizedEmailJob(['blocked-resend@example.com']);
    job.smtpSettingsSnapshot = { provider: 'resend', resend: { apiKey: '' } };
    await job.save();
    emailProviderLookup.mockResolvedValue({
      userId: job.userId,
      provider: 'resend',
      resend: { apiKey: '' },
    });

    await startSendingJob(job._id);
    const failedJob = await waitForJob(job._id, current => current.status === 'Failed');
    const recipient = await SendingRecipient.findOne({ jobId: job._id }).lean();

    expect(failedJob.error).toContain('Resend API key');
    expect(recipient).toMatchObject({ status: 'Failed', error: expect.stringContaining('Resend API key') });
    expect(sendEmailWithProvider).not.toHaveBeenCalled();
  }, 20000);

  it('settles a Resend job as uncertain when the provider request times out', async () => {
    const job = await createNormalizedEmailJob(['timeout-resend@example.com']);
    job.smtpSettingsSnapshot = {
      provider: 'resend',
      resend: { apiKey: 'key-saved-for-this-job' },
    };
    await job.save();
    emailProviderLookup.mockResolvedValue({
      userId: job.userId,
      provider: 'resend',
      resend: { apiKey: 'key-saved-for-this-job' },
    });
    sendEmailWithProvider.mockResolvedValue({
      success: false,
      error: 'Connection timeout or reset occurred while talking to resend.',
      errorCode: 'ECONNABORTED',
      uncertain: true,
    });

    await startSendingJob(job._id);
    const settledJob = await waitForJob(job._id, current => ['Completed', 'Failed'].includes(current.status));
    const recipient = await SendingRecipient.findOne({ jobId: job._id }).lean();

    expect(settledJob.status).not.toBe('Queued');
    expect(settledJob.operationState).toBe('Completed');
    expect(recipient).toMatchObject({
      status: 'Uncertain',
      error: expect.stringContaining('timeout'),
    });
  }, 20000);

  it('processes normalized recipients with accurate success and failure counters', async () => {
    const job = await createNormalizedEmailJob([
      'accepted@example.com',
      'failed@example.com',
      'second-accepted@example.com',
    ], 2);
    sendEmailWithProvider.mockImplementation(async ({ to }) => ({
      success: to[0] !== 'failed@example.com',
      error: to[0] === 'failed@example.com' ? 'Mailbox rejected' : undefined,
      smtpSendMs: 1,
    }));

    await startSendingJob(job._id);
    const completedJob = await waitForJob(job._id, current => current.operationState === 'Completed');
    const recipients = await SendingRecipient.find({ jobId: job._id }).sort({ recipientOrdinal: 1 }).lean();

    expect(recipients.map(item => item.status)).toEqual(['Accepted', 'Failed', 'Accepted']);
    expect(completedJob).toMatchObject({
      totalRecipients: 3,
      successCount: 2,
      failedCount: 1,
      pendingCount: 0,
      processingCount: 0,
      unknownCount: 0,
    });
    expect(sendEmailWithProvider).toHaveBeenCalledTimes(3);
  }, 20000);

  it('counts normalized deferred retries once and then completes them', async () => {
    const job = await createNormalizedEmailJob(['retry@example.com']);
    emailProviderLookup.mockResolvedValue({
      userId: job.userId,
      provider: 'smtp',
      smtp: [{
        name: 'primary',
        enabled: true,
        host: 'smtp.example.com',
        port: '587',
        retryEnabled: true,
        maxRetryAttempts: 1,
      }],
    });
    const outcomes = [
      { success: false, temporary: true, retryAfterMs: 400, error: 'Try again', smtpSendMs: 1 },
      { success: true, smtpSendMs: 1 },
    ];
    sendEmailWithProvider.mockImplementation(async () => outcomes.shift());

    await startSendingJob(job._id);
    await waitForJob(job._id, async current => {
      const recipient = await SendingRecipient.findOne({ jobId: job._id });
      return recipient?.status === 'Deferred';
    });
    const deferredJob = await SendingJob.findById(job._id);
    expect(deferredJob.deferredCount).toBe(1);

    const completedJob = await waitForJob(job._id, current => current.operationState === 'Completed');
    const recipient = await SendingRecipient.findOne({ jobId: job._id }).lean();
    expect(recipient).toMatchObject({ status: 'Accepted', attempts: 2 });
    expect(completedJob).toMatchObject({ deferredCount: 0, retryCount: 1, successCount: 1 });
    expect(sendEmailWithProvider).toHaveBeenCalledTimes(2);
  }, 20000);

  it('removes a cleared failed recipient from the active list when a retry is accepted', async () => {
    const job = await createNormalizedEmailJob(['retry-cleared@example.com']);
    await SendingRecipient.updateOne(
      { jobId: job._id, recipient: 'retry-cleared@example.com' },
      { $set: { status: 'Retrying', attempts: 1, failedRecipientCleared: true } },
    );
    await SendingJob.updateOne(
      { _id: job._id },
      { $set: { pendingCount: 0, retryingCount: 1 } },
    );
    sendEmailWithProvider.mockResolvedValue({ success: true, smtpSendMs: 1 });

    await startSendingJob(job._id);
    await waitForJob(job._id, current => current.operationState === 'Completed');
    const recipient = await SendingRecipient.findOne({ jobId: job._id }).lean();

    expect(recipient).toMatchObject({ status: 'Accepted', attempts: 2, failedRecipientCleared: false });
  }, 20000);

  it('recovers interrupted normalized recipients as uncertain without resending them', async () => {
    const job = await createNormalizedEmailJob([
      'already-accepted@example.com',
      'smtp-outcome-unknown@example.com',
      'pending@example.com',
    ]);
    job.recipientStorageState = 'Verified';
    await job.save();
    await SendingRecipient.updateOne(
      { jobId: job._id, recipient: 'already-accepted@example.com' },
      { $set: { status: 'Accepted', attempts: 1 } },
    );
    await SendingRecipient.updateOne(
      { jobId: job._id, recipient: 'smtp-outcome-unknown@example.com' },
      { $set: { status: 'Processing', attempts: 1 } },
    );
    await SendingJob.updateOne(
      { _id: job._id },
      { $set: { status: 'Processing', operationState: 'Sending', pendingCount: 1, processingCount: 1, successCount: 1 } },
    );
    sendEmailWithProvider.mockResolvedValue({ success: true, smtpSendMs: 1 });

    await recoverQueuedJobs();
    const completedJob = await waitForJob(job._id, current => current.operationState === 'Completed');
    const recipients = await SendingRecipient.find({ jobId: job._id }).sort({ recipientOrdinal: 1 }).lean();

    expect(recipients.map(item => item.status)).toEqual(['Accepted', 'Unknown', 'Accepted']);
    expect(completedJob).toMatchObject({
      successCount: 2,
      unknownCount: 1,
      pendingCount: 0,
      processingCount: 0,
    });
    expect(sendEmailWithProvider).toHaveBeenCalledTimes(1);
  }, 20000);

  it('cancels normalized campaigns promptly while preserving active and unclaimed recipient outcomes', async () => {
    const job = await createNormalizedEmailJob([
      'active@example.com',
      'pending-one@example.com',
      'pending-two@example.com',
    ]);
    sendEmailWithProvider.mockImplementation(async ({ onSubmissionStarted, onSubmissionFinished, sendingControl }) => new Promise(resolve => {
      let settled = false;
      let unregisterCancellation = () => {};
      const finish = result => {
        if (settled) return;
        settled = true;
        unregisterCancellation();
        onSubmissionFinished();
        resolve(result);
      };
      onSubmissionStarted();
      unregisterCancellation = sendingControl.onCancel(() => finish({
        success: false,
        errorCode: 'SENDING_CANCELLED',
        error: 'SMTP operation cancelled',
        smtpSendMs: 1,
      }));
    }));

    await startSendingJob(job._id);
    await waitForJob(job._id, () => sendEmailWithProvider.mock.calls.length === 1);
    await cancelSendingJob(job._id);
    const cancelledJob = await waitForJob(job._id, current => current.operationState === 'Cancelled');
    const recipients = await SendingRecipient.find({ jobId: job._id }).sort({ recipientOrdinal: 1 }).lean();

    expect(sendEmailWithProvider).toHaveBeenCalledTimes(1);
    expect(recipients.map(item => item.status)).toEqual(['Uncertain', 'Cancelled', 'Cancelled']);
    expect(cancelledJob).toMatchObject({
      successCount: 0,
      unknownCount: 1,
      cancelledCount: 2,
      pendingCount: 0,
      processingCount: 0,
    });
  }, 20000);

  it('does not process a queued job after its Sender License is absent', async () => {
    const job = await createEmailJob(['blocked@example.com']);
    await SorterLicense.deleteMany({ redeemedBy: job.userId });
    emailProviderLookup.mockResolvedValue({
      userId: job.userId,
      provider: 'smtp',
      smtp: [{ name: 'primary', enabled: true, host: 'smtp.example.com', port: '587' }],
    });

    await startSendingJob(job._id);
    const failedJob = await waitForJob(job._id, current => current.status === 'Failed');

    expect(failedJob.recipients[0]).toMatchObject({
      status: 'Failed',
      error: expect.stringContaining('Sender License'),
    });
    expect(sendEmailWithProvider).not.toHaveBeenCalled();
  });

  it('pauses after the active submission settles and resumes the same job without resending accepted recipients', async () => {
    const firstSubmission = deferred();
    const job = await createEmailJob(['one@example.com', 'two@example.com']);
    sendEmailWithProvider.mockImplementation(async ({ onSubmissionStarted, onSubmissionFinished }) => {
      onSubmissionStarted();
      try {
        if (sendEmailWithProvider.mock.calls.length === 1) await firstSubmission.promise;
        return { success: true, smtpSendMs: 1 };
      } finally {
        onSubmissionFinished();
      }
    });

    await startSendingJob(job._id);
    await startSendingJob(job._id);
    await waitForJob(job._id, () => sendEmailWithProvider.mock.calls.length === 1);
    const pauseResult = await pauseSendingJob(job._id);
    expect(pauseResult.operationState).toBe('Pausing');

    firstSubmission.resolve();
    const pausedJob = await waitForJob(job._id, current => current.operationState === 'Paused');
    expect(pausedJob.recipients[0].status).toBe('Accepted');
    expect(sendEmailWithProvider).toHaveBeenCalledTimes(1);

    await resumeSendingJob(job._id);
    const completedJob = await waitForJob(job._id, current => current.operationState === 'Completed');
    expect(sendEmailWithProvider).toHaveBeenCalledTimes(2);
    expect(completedJob.recipients.map(recipient => recipient.status)).toEqual(['Accepted', 'Accepted']);
    expect(completedJob.recipients.map(recipient => recipient.attempts)).toEqual([1, 1]);
  });

  it('stops new recipient submissions and preserves an already accepted message', async () => {
    const firstSubmission = deferred();
    const job = await createEmailJob(['accepted@example.com', 'cancelled@example.com']);
    sendEmailWithProvider.mockImplementation(async ({ onSubmissionStarted, onSubmissionFinished }) => {
      onSubmissionStarted();
      try {
        await firstSubmission.promise;
        return { success: true, smtpSendMs: 1 };
      } finally {
        onSubmissionFinished();
      }
    });

    await startSendingJob(job._id);
    await waitForJob(job._id, () => sendEmailWithProvider.mock.calls.length === 1);
    const stoppingJob = await cancelSendingJob(job._id);
    expect(stoppingJob.operationState).toBe('Stopping');

    firstSubmission.resolve();
    const cancelledJob = await waitForJob(job._id, current => current.operationState === 'Cancelled');
    expect(sendEmailWithProvider).toHaveBeenCalledTimes(1);
    expect(cancelledJob.recipients.map(recipient => recipient.status)).toEqual(['Accepted', 'Cancelled']);
  });

  it('aborts an active SMTP operation on cancellation and keeps its outcome uncertain', async () => {
    let cancellationSignalled = false;
    const job = await createEmailJob(['in-flight@example.com', 'pending@example.com']);
    sendEmailWithProvider.mockImplementation(async ({ onSubmissionStarted, onSubmissionFinished, sendingControl }) => {
      onSubmissionStarted();
      return new Promise((resolve) => {
        let unregisterCancellation = () => {};
        unregisterCancellation = sendingControl.onCancel(() => {
          cancellationSignalled = true;
          unregisterCancellation();
          onSubmissionFinished();
          resolve({
            success: false,
            errorCode: 'SENDING_CANCELLED',
            error: 'SMTP connection closed for cancellation.',
            smtpSendMs: 1,
          });
        });
      });
    });

    await startSendingJob(job._id);
    await waitForJob(job._id, () => sendEmailWithProvider.mock.calls.length === 1);
    await cancelSendingJob(job._id);
    const cancelledJob = await waitForJob(job._id, current => current.status === 'Partially Cancelled');

    expect(cancellationSignalled).toBe(true);
    expect(sendEmailWithProvider).toHaveBeenCalledTimes(1);
    expect(cancelledJob.recipients.map(recipient => recipient.status)).toEqual(['Uncertain', 'Cancelled']);
  });

  it('cancels a multithreaded job without assigning another recipient', async () => {
    const activeSubmissions = [deferred(), deferred()];
    const job = await createEmailJob([
      'first@example.com',
      'second@example.com',
      'third@example.com',
    ], 2);
    sendEmailWithProvider.mockImplementation(async ({ onSubmissionStarted, onSubmissionFinished }) => {
      const callIndex = sendEmailWithProvider.mock.calls.length - 1;
      onSubmissionStarted();
      try {
        if (callIndex < activeSubmissions.length) await activeSubmissions[callIndex].promise;
        return { success: true, smtpSendMs: 1 };
      } finally {
        onSubmissionFinished();
      }
    });

    await startSendingJob(job._id);
    await waitForJob(job._id, () => sendEmailWithProvider.mock.calls.length === 2);
    expect(await cancelSendingJob(job._id)).toMatchObject({ operationState: 'Stopping' });
    expect(sendEmailWithProvider).toHaveBeenCalledTimes(2);

    activeSubmissions.forEach(submission => submission.resolve());
    const cancelledJob = await waitForJob(job._id, current => current.operationState === 'Cancelled');
    expect(sendEmailWithProvider).toHaveBeenCalledTimes(2);
    expect(cancelledJob.recipients.map(recipient => recipient.status)).toEqual([
      'Accepted',
      'Accepted',
      'Cancelled',
    ]);
  });

  it('measures bounded worker-pool throughput with one and four configured workers', async () => {
    const measure = async (threadCount) => {
      const recipients = Array.from({ length: 8 }, (_, index) => `load-${threadCount}-${index}@example.com`);
      const job = await createEmailJob(recipients, threadCount);
      let active = 0;
      let peakActive = 0;
      sendEmailWithProvider.mockImplementation(async ({ onSubmissionStarted, onSubmissionFinished }) => {
        onSubmissionStarted();
        active += 1;
        peakActive = Math.max(peakActive, active);
        try {
          await new Promise(resolve => setTimeout(resolve, 40));
          return { success: true, smtpSendMs: 40 };
        } finally {
          active -= 1;
          onSubmissionFinished();
        }
      });

      const startedAt = Date.now();
      await startSendingJob(job._id);
      const completedJob = await waitForJob(job._id, current => current.operationState === 'Completed');
      return {
        elapsedMs: Date.now() - startedAt,
        peakActive,
        configuredThreads: completedJob.configuredThreads,
      };
    };

    const singleWorker = await measure(1);
    const fourWorkers = await measure(4);
    console.info('[Sending benchmark] Stub SMTP 8 recipients (1 worker vs 4):', {
      singleWorkerMs: singleWorker.elapsedMs,
      fourWorkersMs: fourWorkers.elapsedMs,
      peakConcurrency: fourWorkers.peakActive,
    });
    expect(singleWorker).toMatchObject({ peakActive: 1, configuredThreads: 1 });
    expect(fourWorkers.configuredThreads).toBe(4);
    expect(fourWorkers.peakActive).toBeGreaterThan(1);
  }, 20000);
});
