import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';

const require = createRequire(import.meta.url);
const express = require('express');
const supertest = require('supertest');
const User = require('../models/User.js');
const SorterLicense = require('../models/SorterLicense.js');
const axios = require('axios');
const EmailVerificationJob = require('../models/EmailVerificationJob.js');
const EmailVerificationResult = require('../models/EmailVerificationResult.js');
const { VERIFIER_PRODUCT_ID, generateProductLicenseKey, hashLicenseKey, maskLicenseKey } = require('../services/sorterLicensing.js');
const verifierRoutes = require('../routes/emailVerifier.js');
const globalAdminRoutes = require('../routes/globalAdmin.js');

let mongoServer;
let request;
let adminRequest;
let user;
let otherUser;
let userToken;
let otherUserToken;
let adminToken;

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

function createUserToken(userId) {
  return jwt.sign({ userId: String(userId) }, process.env.JWT_SECRET);
}

async function waitForJob(jobId, status) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    const job = await EmailVerificationJob.findById(jobId);
    if (job?.status === status) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Verifier job did not reach ${status}`);
}

beforeAll(async () => {
  process.env.JWT_SECRET = 'email-verifier-route-test-secret';
  process.env.GLOBAL_ADMIN_EMAIL = 'admin@example.test';
  mongoServer = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
  await mongoose.connect(mongoServer.getUri());
  const app = express();
  app.use(express.json());
  app.use('/email-verifier', verifierRoutes);
  request = supertest(app);
  const adminApp = express();
  adminApp.use(express.json());
  adminApp.use('/global-admin', globalAdminRoutes);
  adminRequest = supertest(adminApp);
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    SorterLicense.deleteMany({}),
    EmailVerificationJob.deleteMany({}),
    EmailVerificationResult.deleteMany({}),
  ]);
  user = await User.create({ firstName: 'Verifier', lastName: 'User', email: 'verifier@example.test', password: 'pass123456' });
  otherUser = await User.create({ firstName: 'Other', lastName: 'Verifier', email: 'other-verifier@example.test', password: 'pass123456' });
  userToken = createUserToken(user._id);
  otherUserToken = createUserToken(otherUser._id);
  adminToken = jwt.sign({
    adminId: 'env-admin',
    email: process.env.GLOBAL_ADMIN_EMAIL,
    type: 'global-admin',
    isOriginal: true,
  }, process.env.JWT_SECRET);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Advanced Email Verifier routes and shared licensing', () => {
  it('keeps cancellation requested until the worker confirms stop and preserves saved results', async () => {
    const key = generateProductLicenseKey(VERIFIER_PRODUCT_ID);
    await SorterLicense.create({
      product: VERIFIER_PRODUCT_ID,
      keyHash: hashLicenseKey(key),
      keyId: new mongoose.Types.ObjectId().toString(),
      maskedKey: maskLicenseKey(key),
      status: 'Active',
      createdBy: 'test-admin',
      assignedTo: user._id,
    });
    await request.post('/email-verifier/license/redeem').set(auth(userToken)).send({ key });

    const job = await EmailVerificationJob.create({
      userId: user._id,
      status: 'Processing',
      total: 1,
    });
    const result = await EmailVerificationResult.create({
      userId: user._id,
      jobId: job._id,
      originalEmail: 'pending@example.test',
      email: 'pending@example.test',
      domain: 'example.test',
      status: 'Pending',
    });

    const requested = await request.post(`/email-verifier/jobs/${job._id}/cancel`).set(auth(userToken)).send({});
    expect(requested.status).toBe(200);
    expect(requested.body.job.status).toBe('Cancellation Requested');
    expect((await request.post(`/email-verifier/jobs/${job._id}/cancel`).set(auth(userToken)).send({})).body.job.status)
      .toBe('Cancellation Requested');

    const { runEmailVerificationJob } = require('../services/emailVerificationJobs.js');
    await runEmailVerificationJob(job._id);
    expect((await EmailVerificationJob.findById(job._id)).status).toBe('Cancelled');
    expect((await EmailVerificationResult.findById(result._id)).status).toBe('Pending');
  });

  it('creates a lifetime verifier key through Global Admin and redeems it once', async () => {
    const generated = await adminRequest.post('/global-admin/sorter-licenses')
      .set(auth(adminToken))
      .send({ product: VERIFIER_PRODUCT_ID, assignedTo: user._id });
    expect(generated.status).toBe(201);
    expect(generated.body.license).toMatchObject({ product: VERIFIER_PRODUCT_ID, status: 'Generated', expiresAt: null });
    expect(generated.body.key).toMatch(/^AEV-[A-F0-9]{48}$/);

    const activated = await adminRequest.put(`/global-admin/sorter-licenses/${generated.body.license._id}/activate`).set(auth(adminToken));
    expect(activated.status).toBe(200);
    const redeemed = await request.post('/email-verifier/license/redeem').set(auth(userToken)).send({ key: generated.body.key });
    expect(redeemed.status).toBe(200);
    expect(redeemed.body.license).toMatchObject({ product: VERIFIER_PRODUCT_ID, licenseType: 'Lifetime', expiryDate: null });

    const status = await request.get('/email-verifier/license').set(auth(userToken));
    expect(status.body).toMatchObject({ active: true, license: { status: 'Redeemed', licenseType: 'Lifetime' } });
    const duplicateRedemption = await request.post('/email-verifier/license/redeem').set(auth(otherUserToken)).send({ key: generated.body.key });
    expect(duplicateRedemption.status).toBe(400);

    const timedKey = generateProductLicenseKey(VERIFIER_PRODUCT_ID);
    await SorterLicense.create({
      product: VERIFIER_PRODUCT_ID,
      keyHash: hashLicenseKey(timedKey),
      keyId: new mongoose.Types.ObjectId().toString(),
      maskedKey: maskLicenseKey(timedKey),
      status: 'Active',
      createdBy: 'test-admin',
      assignedTo: otherUser._id,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const timedRedemption = await request.post('/email-verifier/license/redeem').set(auth(otherUserToken)).send({ key: timedKey });
    expect(timedRedemption.body.license.licenseType).toBe('Time-limited');
  });

  it('persists deduplicated bulk results, streams exports, and enforces per-user ownership', async () => {
    const key = generateProductLicenseKey(VERIFIER_PRODUCT_ID);
    await SorterLicense.create({
      product: VERIFIER_PRODUCT_ID,
      keyHash: hashLicenseKey(key),
      keyId: new mongoose.Types.ObjectId().toString(),
      maskedKey: maskLicenseKey(key),
      status: 'Active',
      createdBy: 'test-admin',
      assignedTo: user._id,
    });
    await request.post('/email-verifier/license/redeem').set(auth(userToken)).send({ key });

    const createPayload = {
      filename: 'contacts.csv',
      concurrency: 1,
      delayMs: 0,
      clientRequestId: 'stable-create-request',
    };
    const created = await request.post('/email-verifier/jobs').set(auth(userToken)).send(createPayload);
    expect(created.status).toBe(201);
    const jobId = created.body.job._id;
    const createRetried = await request.post('/email-verifier/jobs').set(auth(userToken)).send(createPayload);
    expect(createRetried.status).toBe(200);
    expect(createRetried.body).toMatchObject({ reused: true, job: { _id: jobId } });
    const added = await request.post(`/email-verifier/jobs/${jobId}/records`).set(auth(userToken)).send({
      records: ['not-an-email', 'broken value', 'not-an-email'],
    });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      accepted: 2,
      duplicates: 1,
      imported: 3,
      duplicatesRemoved: 1,
      total: 2,
    });
    const repeated = await request.post(`/email-verifier/jobs/${jobId}/records`).set(auth(userToken)).send({
      records: [' NOT-AN-EMAIL '],
    });
    expect(repeated.body).toMatchObject({
      accepted: 0,
      duplicates: 1,
      imported: 4,
      duplicatesRemoved: 2,
      total: 2,
    });
    const retriableBatch = { batchId: 'stable-import-batch', records: ['batch-address', 'batch-address'] };
    const batchAdded = await request.post(`/email-verifier/jobs/${jobId}/records`).set(auth(userToken)).send(retriableBatch);
    const batchReplayed = await request.post(`/email-verifier/jobs/${jobId}/records`).set(auth(userToken)).send(retriableBatch);
    expect(batchAdded.body).toMatchObject({ accepted: 1, imported: 6, duplicatesRemoved: 3, total: 3 });
    expect(batchReplayed.body).toMatchObject({ reused: true, imported: 6, duplicatesRemoved: 3, total: 3 });

    const otherKey = generateProductLicenseKey(VERIFIER_PRODUCT_ID);
    await SorterLicense.create({
      product: VERIFIER_PRODUCT_ID,
      keyHash: hashLicenseKey(otherKey),
      keyId: new mongoose.Types.ObjectId().toString(),
      maskedKey: maskLicenseKey(otherKey),
      status: 'Active',
      createdBy: 'test-admin',
      assignedTo: otherUser._id,
    });
    await request.post('/email-verifier/license/redeem').set(auth(otherUserToken)).send({ key: otherKey });
    const foreign = await request.get(`/email-verifier/jobs/${jobId}`).set(auth(otherUserToken));
    expect(foreign.status).toBe(404);

    const started = await request.post(`/email-verifier/jobs/${jobId}/start`).set(auth(userToken));
    expect(started.status).toBe(202);
    const completed = await waitForJob(jobId, 'Completed');
    expect(completed).toMatchObject({
      imported: 6,
      duplicatesRemoved: 3,
      total: 3,
      processed: 3,
      invalid: 3,
    });
    const exported = await request.get(`/email-verifier/jobs/${jobId}/export?format=csv&classification=Invalid`).set(auth(userToken));
    expect(exported.status).toBe(200);
    expect(exported.headers['x-export-count']).toBe('3');
    expect(exported.text.startsWith('not-an-email\n')).toBe(true);
    expect(exported.text).toContain('not-an-email');
    expect(exported.text).not.toContain('verificationLevel');
    expect(exported.text).not.toContain('Not Established');
    expect(exported.text).not.toContain('active SMTP probing disabled');
    expect(exported.text.trim().split('\n')).toHaveLength(3);

    const textExport = await request.get(`/email-verifier/jobs/${jobId}/export?format=txt&classification=Invalid`).set(auth(userToken));
    expect(textExport.status).toBe(200);
    expect(textExport.text).toContain('not-an-email\n');
    expect(textExport.text).not.toContain('\t');
    expect(textExport.text).not.toContain('Invalid');
    expect(textExport.text.trim().split('\n')).toHaveLength(3);
    const unsupportedExport = await request.get(`/email-verifier/jobs/${jobId}/export?format=json&classification=Invalid`).set(auth(userToken));
    expect(unsupportedExport.status).toBe(400);
    const unclassifiedExport = await request.get(`/email-verifier/jobs/${jobId}/export?format=csv`).set(auth(userToken));
    expect(unclassifiedExport.status).toBe(400);

    const largeAddressBatch = Array.from({ length: 2500 }, (_, index) => ({
      userId: user._id,
      jobId,
      originalEmail: `bulk-${index}@example.test`,
      email: `bulk-${index}@example.test`,
      status: 'Valid',
    }));
    await EmailVerificationResult.insertMany(largeAddressBatch);
    const largeTxtExport = await request.get(`/email-verifier/jobs/${jobId}/export?format=txt&classification=Valid`).set(auth(userToken));
    const largeExportAddresses = largeTxtExport.text.split('\n');
    expect(largeTxtExport.status).toBe(200);
    expect(largeTxtExport.headers['x-export-count']).toBe('2500');
    expect(largeExportAddresses).toHaveLength(2501);
    expect(largeExportAddresses[0]).toBe('bulk-0@example.test');
    expect(largeExportAddresses[2499]).toBe('bulk-2499@example.test');
    expect(largeTxtExport.text).not.toContain('\t');
    expect(largeTxtExport.text).not.toContain('not-an-email');

    const single = await request.post('/email-verifier/verify').set(auth(userToken)).send({ email: 'not-an-email' });
    expect(single.status).toBe(202);
    const singleJob = await waitForJob(single.body.job._id, 'Completed');
    expect(singleJob).toMatchObject({ total: 1, processed: 1, invalid: 1 });
    expect(await EmailVerificationResult.countDocuments({ jobId: singleJob._id, status: 'Invalid' })).toBe(1);
  }, 20000);

  it('exports only saved Valid, Invalid, and Risky classifications as separate email-only streams', async () => {
    const key = generateProductLicenseKey(VERIFIER_PRODUCT_ID);
    await SorterLicense.create({
      product: VERIFIER_PRODUCT_ID,
      keyHash: hashLicenseKey(key),
      keyId: new mongoose.Types.ObjectId().toString(),
      maskedKey: maskLicenseKey(key),
      status: 'Active',
      createdBy: 'test-admin',
      assignedTo: user._id,
    });
    await request.post('/email-verifier/license/redeem').set(auth(userToken)).send({ key });
    const job = await EmailVerificationJob.create({
      userId: user._id,
      filename: 'classified-list.csv',
      status: 'Completed',
      total: 6,
      processed: 6,
    });
    await EmailVerificationResult.insertMany([
      { userId: user._id, jobId: job._id, originalEmail: 'valid@example.test', email: 'valid@example.test', status: 'Valid' },
      { userId: user._id, jobId: job._id, originalEmail: 'invalid@example.test', email: 'invalid@example.test', status: 'Invalid' },
      { userId: user._id, jobId: job._id, originalEmail: 'risky@example.test', email: 'risky@example.test', status: 'Risky' },
      { userId: user._id, jobId: job._id, originalEmail: 'catchall@example.test', email: 'catchall@example.test', status: 'Catch-All' },
      { userId: user._id, jobId: job._id, originalEmail: 'unknown@example.test', email: 'unknown@example.test', status: 'Unknown' },
      { userId: user._id, jobId: job._id, originalEmail: 'pending@example.test', email: 'pending@example.test', status: 'Pending' },
    ]);

    for (const [classification, address] of [
      ['Valid', 'valid@example.test'],
      ['Invalid', 'invalid@example.test'],
      ['Risky', 'risky@example.test'],
    ]) {
      for (const format of ['csv', 'txt']) {
        const exported = await request.get(`/email-verifier/jobs/${job._id}/export?format=${format}&classification=${classification}`)
          .set(auth(userToken));
        expect(exported.status).toBe(200);
        expect(exported.headers['x-export-count']).toBe('1');
        expect(exported.text).toBe(`${address}\n`);
        expect(exported.text).not.toContain('status');
        expect(exported.text).not.toContain('email,');
      }
    }

    const foreignExport = await request.get(`/email-verifier/jobs/${job._id}/export?format=csv&classification=Invalid`)
      .set(auth(otherUserToken));
    expect(foreignExport.status).toBe(403);
    const invalidFormatClassification = await request.get(`/email-verifier/jobs/${job._id}/export?format=csv&classification=Catch-All`)
      .set(auth(userToken));
    expect(invalidFormatClassification.status).toBe(400);

    const emptyJob = await EmailVerificationJob.create({ userId: user._id, status: 'Completed' });
    const emptyExport = await request.get(`/email-verifier/jobs/${emptyJob._id}/export?format=txt&classification=Invalid`)
      .set(auth(userToken));
    expect(emptyExport.status).toBe(200);
    expect(emptyExport.headers['x-export-count']).toBe('0');
    expect(emptyExport.text).toBe('');
    const activeJob = await EmailVerificationJob.create({ userId: user._id, status: 'Processing' });
    const incompleteExport = await request.get(`/email-verifier/jobs/${activeJob._id}/export?format=csv&classification=Valid`)
      .set(auth(userToken));
    expect(incompleteExport.status).toBe(409);
  });

  it('requires verifier entitlement and distinguishes verified service egress from the authorized Sending IP', async () => {
    user.selfManagedIp = '1.1.1.1';
    await user.save();
    const key = generateProductLicenseKey(VERIFIER_PRODUCT_ID);
    await SorterLicense.create({
      product: VERIFIER_PRODUCT_ID,
      keyHash: hashLicenseKey(key),
      keyId: new mongoose.Types.ObjectId().toString(),
      maskedKey: maskLicenseKey(key),
      status: 'Active',
      createdBy: 'test-admin',
      assignedTo: user._id,
    });
    await request.post('/email-verifier/license/redeem').set(auth(userToken)).send({ key });
    vi.spyOn(axios, 'get').mockResolvedValueOnce({ data: { ip: '8.8.8.8' } });

    const response = await request.get('/email-verifier/network-diagnostics').set(auth(userToken));
    expect(response.status).toBe(200);
    expect(response.body.diagnostics).toMatchObject({
      authorizedSendingIp: '1.1.1.1',
      verifierHttpEgressIp: '8.8.8.8',
      matchesAuthorizedSendingIp: false,
      egressCheckProvider: 'api.ipify.org',
    });
    expect(Array.isArray(response.body.diagnostics.dnsResolverAddresses)).toBe(true);

    const unauthorized = await request.get('/email-verifier/network-diagnostics').set(auth(otherUserToken));
    expect(unauthorized.status).toBe(403);
  });
});
