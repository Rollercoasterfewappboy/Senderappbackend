import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const require = createRequire(import.meta.url);
const EmailVerificationJob = require('../models/EmailVerificationJob.js');
const EmailVerificationResult = require('../models/EmailVerificationResult.js');
const dns = require('node:dns').promises;
const resolverOriginals = {
  resolveMx: dns.Resolver.prototype.resolveMx,
  resolve4: dns.Resolver.prototype.resolve4,
  resolve6: dns.Resolver.prototype.resolve6,
  resolveCname: dns.Resolver.prototype.resolveCname,
};
const resolverSpies = Object.fromEntries(Object.keys(resolverOriginals).map((method) => [
  method,
  vi.spyOn(dns.Resolver.prototype, method),
]));
const emailVerifierService = require('../services/emailVerifier.js');
const actualLookupDomainMxWithRetry = emailVerifierService.lookupDomainMxWithRetry;
const defaultLookup = async (domain) => ({
  domain,
  dnsStatus: 'Resolved',
  mxStatus: 'Valid MX Found',
  domainStatus: 'Valid',
  mxRecords: [{ exchange: 'mx.example.com', priority: 10 }],
  dnsRecords: { a: [], aaaa: [], cname: [], mxTargets: [] },
});
const lookupDomainMock = vi.fn(defaultLookup);
emailVerifierService.lookupDomainMxWithRetry = lookupDomainMock;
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
  lookupDomainMock.mockClear();
  lookupDomainMock.mockImplementation(defaultLookup);
  for (const [method, spy] of Object.entries(resolverSpies)) {
    spy.mockImplementation(resolverOriginals[method]);
  }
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

  it('aborts active DNS work and preserves completed results while leaving pending addresses untouched', async () => {
    const userId = new mongoose.Types.ObjectId();
    const job = await EmailVerificationJob.create({
      userId,
      status: 'Processing',
      total: 2,
      concurrency: 1,
      delayMs: 0,
    });
    await EmailVerificationResult.insertMany([
      {
        userId,
        jobId: job._id,
        originalEmail: 'saved@example.com',
        email: 'saved@example.com',
        domain: 'example.com',
        status: 'Valid',
      },
      {
        userId,
        jobId: job._id,
        originalEmail: 'pending@example.net',
        email: 'pending@example.net',
        domain: 'example.net',
        status: 'Pending',
      },
    ]);

    let markLookupStarted;
    const lookupStarted = new Promise((resolve) => { markLookupStarted = resolve; });
    lookupDomainMock.mockImplementation((domain, options) => {
      markLookupStarted();
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const error = new Error('cancelled');
          error.code = 'ABORT_ERR';
          reject(error);
        }, { once: true });
      });
    });

    const { cancelEmailVerificationJob } = require('../services/emailVerificationJobs.js');
    const runPromise = runEmailVerificationJob(job._id);
    await lookupStarted;
    await EmailVerificationJob.updateOne({ _id: job._id }, { $set: { status: 'Cancellation Requested' } });
    cancelEmailVerificationJob(job._id);
    await runPromise;

    const cancelled = await EmailVerificationJob.findById(job._id);
    const records = await EmailVerificationResult.find({ jobId: job._id }).sort({ originalEmail: 1 }).lean();
    expect(cancelled.status).toBe('Cancelled');
    expect(cancelled.processed).toBe(1);
    expect(records.map((record) => record.status)).toEqual(['Pending', 'Valid']);
    expect(lookupDomainMock).toHaveBeenCalledTimes(1);
  });

  it('interrupts a queued per-domain delay before scheduling DNS', async () => {
    const userId = new mongoose.Types.ObjectId();
    const job = await EmailVerificationJob.create({
      userId,
      status: 'Processing',
      total: 1,
      concurrency: 1,
      delayMs: 2000,
    });
    await EmailVerificationResult.create({
      userId,
      jobId: job._id,
      originalEmail: 'pending@example.net',
      email: 'pending@example.net',
      domain: 'example.net',
      status: 'Pending',
    });
    const { cancelEmailVerificationJob } = require('../services/emailVerificationJobs.js');
    const runPromise = runEmailVerificationJob(job._id);
    const startingDeadline = Date.now() + 3000;
    while (Date.now() < startingDeadline) {
      const current = await EmailVerificationJob.findById(job._id);
      if (current.networkStatus === 'Verifying') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await EmailVerificationJob.updateOne({ _id: job._id }, { $set: { status: 'Cancellation Requested' } });
    cancelEmailVerificationJob(job._id);
    await runPromise;

    expect((await EmailVerificationJob.findById(job._id)).status).toBe('Cancelled');
    expect(lookupDomainMock).not.toHaveBeenCalled();
    expect(await EmailVerificationResult.countDocuments({ jobId: job._id, status: 'Pending' })).toBe(1);
  });

  it('cancels the verifier DNS retry timer without scheduling another MX lookup', async () => {
    const rejectDns = (code) => Promise.reject(Object.assign(new Error(code), { code }));
    resolverSpies.resolveMx.mockImplementation(() => rejectDns('EAI_AGAIN'));
    resolverSpies.resolve4.mockImplementation(() => rejectDns('ENODATA'));
    resolverSpies.resolve6.mockImplementation(() => rejectDns('ENODATA'));
    resolverSpies.resolveCname.mockImplementation(() => rejectDns('ENODATA'));
    emailVerifierService.clearDomainDnsCache();

    const controller = new AbortController();
    let markRetryStarted;
    const retryStarted = new Promise((resolve) => { markRetryStarted = resolve; });
    const retryPromise = actualLookupDomainMxWithRetry('cancel-retry.example', {
      maxRetries: 3,
      retryDelayMs: 10000,
      signal: controller.signal,
      onRetry: markRetryStarted,
    });

    await retryStarted;
    controller.abort();
    await expect(retryPromise).rejects.toMatchObject({ code: 'ABORT_ERR' });
    expect(resolverSpies.resolveMx).toHaveBeenCalledTimes(1);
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

  it('recovers an interrupted cancellation as cancelled rather than resumable', async () => {
    const job = await EmailVerificationJob.create({
      userId: new mongoose.Types.ObjectId(),
      status: 'Cancellation Requested',
      total: 1,
    });

    await expect(recoverEmailVerificationJobs()).resolves.toBe(1);
    expect((await EmailVerificationJob.findById(job._id)).status).toBe('Cancelled');
  });
});
