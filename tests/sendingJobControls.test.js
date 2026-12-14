import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const require = createRequire(import.meta.url);
const SendingJob = require('../models/SendingJob.js');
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
  resumeSendingJob,
  startSendingJob,
} = require('../services/sendingJobs.js');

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
    if (job && predicate(job)) return job;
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

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  emailProviderLookup = vi.spyOn(EmailProvider, 'findOne');
});

afterEach(async () => {
  await SendingJob.deleteMany({});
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
