import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const require = createRequire(import.meta.url);
const EmailVerificationJob = require('../models/EmailVerificationJob.js');
const EmailVerificationResult = require('../models/EmailVerificationResult.js');
const { runEmailVerificationJob } = require('../services/emailVerificationJobs.js');

let mongoServer;

async function waitForStatus(jobId, status) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const job = await EmailVerificationJob.findById(jobId);
    if (job?.status === status) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Verifications job did not reach ${status}`);
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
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
});
