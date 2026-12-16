import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const require = createRequire(import.meta.url);
const EmailVerificationJob = require('../models/EmailVerificationJob.js');
const EmailVerificationResult = require('../models/EmailVerificationResult.js');
const emailVerifierService = require('../services/emailVerifier.js');
emailVerifierService.lookupDomainMxWithRetry = async (domain) => ({
  domain,
  dnsStatus: 'Resolved',
  mxStatus: 'Valid MX Found',
  domainStatus: 'Valid',
  mxRecords: [{ exchange: 'mx.example.com', priority: 10 }],
  dnsRecords: { a: [], aaaa: [], cname: [], mxTargets: [] },
});
const { recoverEmailVerificationJobs, runEmailVerificationJob } = require('../services/emailVerificationJobs.js');

let mongoServer;

async function waitForStatus(jobId, status, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await EmailVerificationJob.findById(jobId);
    if (job?.status === status) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Verification job did not reach ${status}`);
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
  await mongoose.connect(mongoServer.getUri());
});

beforeEach(async () => {
  await Promise.all([EmailVerificationJob.deleteMany({}), EmailVerificationResult.deleteMany({})]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

describe('persistent Advanced Email Verifier jobs', () => {
  it('persists domain-verified Valid results while keeping mailbox existence unconfirmed', async () => {
    const userId = new mongoose.Types.ObjectId();
    const job = await EmailVerificationJob.create({
      userId,
      filename: 'domain-verified.txt',
      status: 'Processing',
      total: 1,
      concurrency: 1,
      delayMs: 0,
    });
    await EmailVerificationResult.create({
      userId,
      jobId: job._id,
      originalEmail: 'person@example.com',
      email: 'person@example.com',
      domain: 'example.com',
      status: 'Pending',
      syntaxStatus: 'Valid',
    });

    await runEmailVerificationJob(job._id);
    const completed = await waitForStatus(job._id, 'Completed');
    const result = await EmailVerificationResult.findOne({ jobId: job._id }).lean();

    expect(completed).toMatchObject({ processed: 1, valid: 1, invalid: 0, risky: 0, unknown: 0 });
    expect(result).toMatchObject({
      status: 'Valid',
      verificationLevel: 'Domain Verified',
      mailboxExistence: 'Unconfirmed',
    });
  });

  it('stores malformed-address results and reconciles exact job counters', async () => {
    const userId = new mongoose.Types.ObjectId();
    const job = await EmailVerificationJob.create({
      userId,
      filename: 'contacts.csv',
      status: 'Processing',
      total: 1,
      concurrency: 1,
      delayMs: 0,
    });
    await EmailVerificationResult.create({
      userId,
      jobId: job._id,
      originalEmail: 'not-an-email',
      email: 'not-an-email',
      domain: '',
      status: 'Pending',
      syntaxStatus: 'Invalid',
    });

    await runEmailVerificationJob(job._id);
    const completed = await waitForStatus(job._id, 'Completed');
    const result = await EmailVerificationResult.findOne({ jobId: job._id }).lean();
    expect(completed).toMatchObject({ processed: 1, invalid: 1, valid: 0, risky: 0, unknown: 0 });
    expect(result).toMatchObject({
      status: 'Invalid',
      mailboxExistence: 'Unconfirmed',
      smtpStatus: 'Not Tested — active SMTP probing disabled',
    });
  });

  it('honors cancellation before processing pending addresses', async () => {
    const userId = new mongoose.Types.ObjectId();
    const job = await EmailVerificationJob.create({ userId, status: 'Cancellation Requested', total: 1 });
    await EmailVerificationResult.create({
      userId,
      jobId: job._id,
      originalEmail: 'bad',
      email: 'bad',
      status: 'Pending',
    });

    await runEmailVerificationJob(job._id);
    const cancelled = await waitForStatus(job._id, 'Cancelled');
    expect(cancelled.processed).toBe(0);
    expect(await EmailVerificationResult.countDocuments({ jobId: job._id, status: 'Pending' })).toBe(1);
  });

  it.each([1000, 10000])('processes %s syntax-only records in bounded worker batches', async (total) => {
    const userId = new mongoose.Types.ObjectId();
    const job = await EmailVerificationJob.create({
      userId,
      filename: 'large-list.txt',
      status: 'Processing',
      total,
      concurrency: 2,
      delayMs: 0,
    });
    await EmailVerificationResult.insertMany(Array.from({ length: total }, (_, index) => ({
      userId,
      jobId: job._id,
      originalEmail: `invalid-address-${index}`,
      email: `invalid-address-${index}`,
      domain: '',
      status: 'Pending',
      syntaxStatus: 'Invalid',
    })));

    await runEmailVerificationJob(job._id);
    const completed = await waitForStatus(job._id, 'Completed', 30000);

    expect(completed).toMatchObject({ total, processed: total, invalid: total, valid: 0, unknown: 0 });
    expect(await EmailVerificationResult.countDocuments({ jobId: job._id, status: 'Pending' })).toBe(0);
  }, 300000);

  it('recovers interrupted jobs as paused without discarding pending records', async () => {
    const userId = new mongoose.Types.ObjectId();
    const job = await EmailVerificationJob.create({ userId, status: 'Processing', total: 1 });
    await EmailVerificationResult.create({
      userId,
      jobId: job._id,
      originalEmail: 'not-an-email',
      email: 'not-an-email',
      domain: '',
      status: 'Pending',
    });

    await expect(recoverEmailVerificationJobs()).resolves.toBe(1);
    const recovered = await EmailVerificationJob.findById(job._id).lean();
    expect(recovered).toMatchObject({ status: 'Paused', processed: 0, total: 1 });
    expect(await EmailVerificationResult.countDocuments({ jobId: job._id, status: 'Pending' })).toBe(1);
  });
});
