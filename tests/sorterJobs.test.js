import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const require = createRequire(import.meta.url);
const emailSorter = require('../services/emailSorter.js');
const defaultLookup = async (domain) => domain === 'gmail.com' ? ({
    domain,
    mxRecords: [{ exchange: 'gmail-smtp-in.l.google.com', priority: 5 }],
    dnsStatus: 'Valid MX Found',
    provider: 'Gmail',
    providerCategory: 'Consumer mailbox provider',
    confidence: 'Confirmed',
    evidence: 'Known Gmail consumer domain.',
  }) : ({
    domain,
    mxRecords: [],
    dnsStatus: 'Invalid Domain',
    provider: null,
    providerCategory: null,
    confidence: 'Unknown',
    evidence: 'DNS does not provide an MX answer for this domain.',
  });
vi.spyOn(emailSorter, 'lookupDomainMx').mockImplementation(defaultLookup);

const SorterJob = require('../models/SorterJob.js');
const SorterResult = require('../models/SorterResult.js');
const SorterCache = require('../models/SorterCache.js');
const { cancelSorterJob, recoverSorterJobs, runSorterJob } = require('../services/sorterJobs.js');

let mongoServer;

async function waitForJob(jobId, expectedStatus, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await SorterJob.findById(jobId);
    if (job?.status === expectedStatus) return job;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Sorter job did not reach ${expectedStatus}`);
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
  await mongoose.connect(mongoServer.getUri());
});

beforeEach(async () => {
  emailSorter.lookupDomainMx.mockImplementation(defaultLookup);
  await Promise.all([SorterJob.deleteMany({}), SorterResult.deleteMany({}), SorterCache.deleteMany({})]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

describe('persistent Email Sorter jobs', () => {
  it.each([1000, 10000])('processes %s records in bounded batches and preserves provider totals', async (recordCount) => {
    const userId = new mongoose.Types.ObjectId();
    const job = await SorterJob.create({ userId, filename: `scale-${recordCount}.txt`, status: 'Processing', total: recordCount });
    const insertBatchSize = 1000;
    for (let offset = 0; offset < recordCount; offset += insertBatchSize) {
      const end = Math.min(offset + insertBatchSize, recordCount);
      const records = Array.from({ length: end - offset }, (_, index) => {
        const number = offset + index;
        return {
          userId,
          jobId: job._id,
          originalEmail: `user${number}@gmail.com`,
          email: `user${number}@gmail.com`,
          domain: 'gmail.com',
          status: 'Pending',
        };
      }, 120000);
      await SorterResult.insertMany(records);
    }

    await runSorterJob(job._id);
    const completed = await waitForJob(job._id, 'Completed', 60000);
    expect(completed).toMatchObject({
      total: recordCount,
      processed: recordCount,
      classified: recordCount,
      providerCounts: { Gmail: recordCount },
    });
    expect(await SorterResult.countDocuments({ jobId: job._id, status: 'Pending' })).toBe(0);
  }, 30000);

  it('classifies invalid records from DNS evidence and updates persistent progress', async () => {
    const userId = new mongoose.Types.ObjectId();
    const job = await SorterJob.create({ userId, filename: 'contacts.txt', status: 'Processing', total: 2 });
    await SorterResult.insertMany([
      { userId, jobId: job._id, originalEmail: 'not-an-email', email: 'not-an-email', domain: '', status: 'Pending' },
      { userId, jobId: job._id, originalEmail: 'test@example.invalid', email: 'test@example.invalid', domain: 'example.invalid', status: 'Pending' },
    ]);

    await runSorterJob(job._id);
    const completed = await waitForJob(job._id, 'Completed');
    const results = await SorterResult.find({ jobId: job._id }).sort({ originalEmail: 1 }).lean();

    expect(completed).toMatchObject({ total: 2, processed: 2, invalid: 2, classified: 0 });
    expect(results.map((result) => result.status)).toEqual(['Invalid', 'Invalid']);
    expect(results[1].dnsStatus).toBe('Invalid Domain');
  });

  it('honors a pending cancellation without processing new records', async () => {
    const userId = new mongoose.Types.ObjectId();
    const job = await SorterJob.create({
      userId,
      filename: 'cancel.txt',
      status: 'Cancellation Requested',
      total: 1,
    });
    await SorterResult.create({
      userId,
      jobId: job._id,
      originalEmail: 'test@example.invalid',
      email: 'test@example.invalid',
      domain: 'example.invalid',
      status: 'Pending',
    });

    await runSorterJob(job._id);
    const cancelled = await waitForJob(job._id, 'Cancelled');
    const result = await SorterResult.findOne({ jobId: job._id }).lean();
    expect(cancelled.processed).toBe(0);
    expect(result.status).toBe('Pending');
  });

  it('cancels active DNS work promptly and leaves a large pending list untouched', async () => {
    const userId = new mongoose.Types.ObjectId();
    const job = await SorterJob.create({ userId, filename: 'large-cancel.txt', status: 'Processing', total: 1000 });
    await SorterResult.insertMany(Array.from({ length: 1000 }, (_, index) => ({
      userId,
      jobId: job._id,
      originalEmail: `user${index}@example.test`,
      email: `user${index}@example.test`,
      domain: 'example.test',
      status: 'Pending',
    })));

    let markLookupStarted;
    const lookupStarted = new Promise((resolve) => { markLookupStarted = resolve; });
    let lookupCount = 0;
    emailSorter.lookupDomainMx.mockImplementation((domain, timeout, signal) => {
      lookupCount += 1;
      markLookupStarted();
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          const error = new Error('cancelled');
          error.code = 'ABORT_ERR';
          reject(error);
        }, { once: true });
      });
    });

    const runPromise = runSorterJob(job._id);
    await lookupStarted;
    await SorterJob.updateOne({ _id: job._id }, { $set: { status: 'Cancellation Requested' } });
    cancelSorterJob(job._id);
    await runPromise;

    const cancelled = await SorterJob.findById(job._id);
    expect(cancelled.status).toBe('Cancelled');
    expect(await SorterResult.countDocuments({ jobId: job._id, status: 'Pending' })).toBe(1000);
    expect(lookupCount).toBe(1);

    emailSorter.lookupDomainMx.mockImplementation(defaultLookup);
    const nextJob = await SorterJob.create({ userId, filename: 'next-task.txt', status: 'Processing', total: 1 });
    await SorterResult.create({
      userId,
      jobId: nextJob._id,
      originalEmail: 'next@gmail.com',
      email: 'next@gmail.com',
      domain: 'gmail.com',
      status: 'Pending',
    });
    await runSorterJob(nextJob._id);
    expect((await waitForJob(nextJob._id, 'Completed')).processed).toBe(1);
    expect((await SorterJob.findById(job._id)).status).toBe('Cancelled');
  });

  it('interrupts a retry delay and does not schedule another DNS lookup', async () => {
    const userId = new mongoose.Types.ObjectId();
    const job = await SorterJob.create({
      userId,
      filename: 'retry-cancel.txt',
      status: 'Processing',
      total: 1,
      retryDelayMs: 10000,
    });
    await SorterResult.create({
      userId,
      jobId: job._id,
      originalEmail: 'test@example.test',
      email: 'test@example.test',
      domain: 'example.test',
      status: 'Pending',
    });
    let lookupCount = 0;
    emailSorter.lookupDomainMx.mockImplementation(async (domain) => {
      lookupCount += 1;
      return {
        domain,
        mxRecords: [],
        dnsStatus: 'Temporary DNS Failure',
        provider: null,
        providerCategory: null,
        confidence: 'Unknown',
        evidence: 'Temporary DNS failure.',
      };
    });

    const runPromise = runSorterJob(job._id);
    await waitForJob(job._id, 'Processing');
    const retryDeadline = Date.now() + 3000;
    while (Date.now() < retryDeadline) {
      const current = await SorterJob.findById(job._id);
      if (current.networkStatus === 'Retrying') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await SorterJob.updateOne({ _id: job._id }, { $set: { status: 'Cancellation Requested' } });
    cancelSorterJob(job._id);
    await runPromise;

    expect((await SorterJob.findById(job._id)).status).toBe('Cancelled');
    expect(lookupCount).toBe(1);
    expect((await SorterResult.findOne({ jobId: job._id })).status).toBe('Pending');
  });

  it('recovers a persisted cancellation request as cancelled, not resumable', async () => {
    const job = await SorterJob.create({
      userId: new mongoose.Types.ObjectId(),
      filename: 'restart-cancel.txt',
      status: 'Cancellation Requested',
      total: 1,
    });

    await recoverSorterJobs();

    expect((await SorterJob.findById(job._id)).status).toBe('Cancelled');
  });

  it('reconciles persisted results if the process stopped before updating job counters', async () => {
    const userId = new mongoose.Types.ObjectId();
    const job = await SorterJob.create({ userId, filename: 'resume.txt', status: 'Processing', total: 1 });
    await SorterResult.create({
      userId,
      jobId: job._id,
      originalEmail: 'test@gmail.com',
      email: 'test@gmail.com',
      domain: 'gmail.com',
      status: 'Classified',
      provider: 'Google Workspace',
      providerCategory: 'Enterprise',
      dnsStatus: 'MX Records Found',
      confidence: 'Confirmed',
    });

    await runSorterJob(job._id);
    const completed = await waitForJob(job._id, 'Completed');
    expect(completed).toMatchObject({
      processed: 1,
      classified: 1,
      providerCounts: { 'Google Workspace': 1 },
    });
  });
});
