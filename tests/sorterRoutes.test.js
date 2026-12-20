import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';

const require = createRequire(import.meta.url);
const express = require('express');
const supertest = require('supertest');
const User = require('../models/User.js');
const SorterLicense = require('../models/SorterLicense.js');
const SorterJob = require('../models/SorterJob.js');
const SorterResult = require('../models/SorterResult.js');
const SorterCache = require('../models/SorterCache.js');
const { PRODUCT_ID } = require('../services/sorterLicensing.js');
const sorterRoutes = require('../routes/sorter.js');

let mongoServer;
let request;
let user;
let otherUser;
let userToken;
let otherUserToken;
let adminToken;

function tokenForUser(userId) {
  return jwt.sign({ userId: String(userId) }, process.env.JWT_SECRET);
}

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

async function createActiveLicense(assignedUser = null) {
  const { generateLicenseKey, hashLicenseKey, maskLicenseKey } = require('../services/sorterLicensing.js');
  const key = generateLicenseKey();
  await SorterLicense.create({
    product: PRODUCT_ID,
    keyHash: hashLicenseKey(key),
    keyId: new mongoose.Types.ObjectId().toString(),
    maskedKey: maskLicenseKey(key),
    status: 'Active',
    assignedTo: assignedUser,
    createdBy: 'test-admin',
  });
  return key;
}

beforeAll(async () => {
  process.env.JWT_SECRET = 'sorter-route-test-secret';
  process.env.GLOBAL_ADMIN_EMAIL = 'admin@example.test';
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  const app = express();
  app.use(express.json());
  app.use('/sorter', sorterRoutes);
  request = supertest(app);
});

beforeEach(async () => {
  await Promise.all([
    SorterLicense.deleteMany({}),
    SorterJob.deleteMany({}),
    SorterResult.deleteMany({}),
    SorterCache.deleteMany({}),
    User.deleteMany({}),
  ]);
  user = await User.create({ firstName: 'Test', lastName: 'User', email: 'user@example.test', password: 'pass123456' });
  otherUser = await User.create({ firstName: 'Other', lastName: 'User', email: 'other@example.test', password: 'pass123456' });
  userToken = tokenForUser(user._id);
  otherUserToken = tokenForUser(otherUser._id);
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

describe('Email Sorter licensing and task APIs', () => {
  it('confirms cancellation of a paused task without deleting saved results', async () => {
    const key = await createActiveLicense(user._id);
    await request.post('/sorter/license/redeem').set(auth(userToken)).send({ key });
    const job = await SorterJob.create({
      userId: user._id,
      filename: 'paused-cancel.txt',
      status: 'Paused',
      total: 1,
      processed: 1,
    });
    const result = await SorterResult.create({
      userId: user._id,
      jobId: job._id,
      originalEmail: 'saved@example.test',
      email: 'saved@example.test',
      domain: 'example.test',
      status: 'Classified',
      provider: 'Test Provider',
    });

    const cancelled = await request.post(`/sorter/jobs/${job._id}/cancel`).set(auth(userToken)).send({});

    expect(cancelled.status).toBe(200);
    expect(cancelled.body.job.status).toBe('Cancelled');
    expect((await SorterJob.findById(job._id)).status).toBe('Cancelled');
    expect(await SorterResult.findById(result._id)).not.toBeNull();
    const otherKey = await createActiveLicense(otherUser._id);
    await request.post('/sorter/license/redeem').set(auth(otherUserToken)).send({ key: otherKey });
    expect((await request.post(`/sorter/jobs/${job._id}/cancel`).set(auth(otherUserToken)).send({})).status).toBe(404);
  });

  it('redeems a key atomically once and disables the entitlement when Global Admin disables it', async () => {
    const key = await createActiveLicense(user._id);
    const [first, second] = await Promise.all([
      request.post('/sorter/license/redeem').set(auth(userToken)).send({ key }),
      request.post('/sorter/license/redeem').set(auth(otherUserToken)).send({ key }),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 400]);
    const license = await SorterLicense.findOne({ product: PRODUCT_ID });
    expect(license.status).toBe('Redeemed');
    expect(license.entitlementActive).toBe(true);

    const adminApp = express();
    adminApp.use(express.json());
    adminApp.use('/global-admin', require('../routes/globalAdmin.js'));
    const adminRequest = supertest(adminApp);
    const disabled = await adminRequest.put(`/global-admin/sorter-licenses/${license._id}/disable`).set(auth(adminToken));
    expect(disabled.status).toBe(200);
    expect(disabled.body.license).toMatchObject({ status: 'Disabled', entitlementActive: false });

    const status = await request.get('/sorter/license').set(auth(userToken));
    expect(status.body.active).toBe(false);
    const jobs = await request.get('/sorter/jobs').set(auth(userToken));
    expect(jobs.status).toBe(403);
  }, 20000);

  it('requires an active sorter entitlement and isolates sorting jobs and results by owner', async () => {
    const noLicense = await request.post('/sorter/jobs').set(auth(userToken)).send({ filename: 'contacts.csv' });
    expect(noLicense.status).toBe(403);

    const key = await createActiveLicense(user._id);
    const redeemed = await request.post('/sorter/license/redeem').set(auth(userToken)).send({ key });
    expect(redeemed.status).toBe(200);
    const otherKey = await createActiveLicense(otherUser._id);
    const otherRedeemed = await request.post('/sorter/license/redeem').set(auth(otherUserToken)).send({ key: otherKey });
    expect(otherRedeemed.status).toBe(200);

    const createPayload = { filename: '..\\contacts.csv', clientRequestId: 'stable-create-request' };
    const created = await request.post('/sorter/jobs').set(auth(userToken)).send(createPayload);
    expect(created.status).toBe(201);
    expect(created.body.job.filename).toBe('..contacts.csv');
    const jobId = created.body.job._id;
    const createRetried = await request.post('/sorter/jobs').set(auth(userToken)).send(createPayload);
    expect(createRetried.status).toBe(200);
    expect(createRetried.body).toMatchObject({ reused: true, job: { _id: jobId } });

    const added = await request.post(`/sorter/jobs/${jobId}/records`).set(auth(userToken)).send({
      records: [
        { email: ' Alice@Example.COM ', source: 'contacts.csv' },
        { email: 'alice@example.com', source: 'contacts.csv' },
        { email: 'not-an-email', source: 'contacts.csv' },
        { email: 'broken value', source: 'contacts.csv' },
        { email: ' ALICE @ example.com ', source: 'contacts.csv' },
      ],
    });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      accepted: 3,
      duplicates: 2,
      imported: 5,
      duplicatesRemoved: 2,
      total: 3,
    });
    const repeated = await request.post(`/sorter/jobs/${jobId}/records`).set(auth(userToken)).send({
      records: [
        { email: 'ALICE@example.com', source: 'second-file.csv' },
        { email: ' NOT-AN-EMAIL ', source: 'second-file.csv' },
      ],
    });
    expect(repeated.body).toMatchObject({
      accepted: 0,
      duplicates: 2,
      imported: 7,
      duplicatesRemoved: 4,
      total: 3,
    });
    const retriableBatch = {
      batchId: 'stable-import-batch',
      records: [
        { email: 'batch@example.com', source: 'first-file.csv' },
        { email: 'batch@example.com', source: 'first-file.csv' },
      ],
    };
    const batchAdded = await request.post(`/sorter/jobs/${jobId}/records`).set(auth(userToken)).send(retriableBatch);
    const batchReplayed = await request.post(`/sorter/jobs/${jobId}/records`).set(auth(userToken)).send(retriableBatch);
    expect(batchAdded.body).toMatchObject({ accepted: 1, imported: 9, duplicatesRemoved: 5, total: 4 });
    expect(batchReplayed.body).toMatchObject({ reused: true, imported: 9, duplicatesRemoved: 5, total: 4 });

    await SorterResult.updateOne(
      { jobId, email: 'alice@example.com' },
      {
        $set: {
          status: 'Classified',
          provider: 'Gmail',
          providerCategory: 'Consumer mailbox provider',
          confidence: 'Confirmed',
          mxRecords: [{ exchange: 'gmail-smtp-in.l.google.com', priority: 5 }],
          dnsStatus: 'Valid MX Found',
          evidence: 'Known Gmail consumer domain.',
        },
      },
    );
    const foreign = await request.get(`/sorter/jobs/${jobId}`).set(auth(otherUserToken));
    expect(foreign.status).toBe(404);
    const results = await request.get(`/sorter/jobs/${jobId}/results`).set(auth(userToken));
    expect(results.status).toBe(200);
    expect(results.body.results.map((item) => item.originalEmail)).toEqual(['Alice@Example.COM', 'batch@example.com', 'broken value', 'not-an-email']);
    expect(results.body.results[0]).toMatchObject({
      providerCategory: 'Consumer mailbox provider',
      mxRecords: [{ exchange: 'gmail-smtp-in.l.google.com', priority: 5 }],
      evidence: 'Known Gmail consumer domain.',
    });

    const providers = await request.get(`/sorter/jobs/${jobId}/providers`).set(auth(userToken));
    expect(providers.status).toBe(200);
    expect(providers.body.providers).toEqual([{
      name: 'Gmail',
      category: 'Consumer mailbox provider',
      count: 1,
    }]);
    const providerExport = await request.get(`/sorter/jobs/${jobId}/export?format=csv&provider=Gmail`).set(auth(userToken));
    expect(providerExport.status).toBe(200);
    expect(providerExport.text).toBe('Alice@Example.COM\r\n');

    const exported = await request.get(`/sorter/jobs/${jobId}/export?format=csv`).set(auth(userToken));
    expect(exported.status).toBe(200);
    expect(exported.text.trim().split('\r\n')).toEqual(['Alice@Example.COM', 'not-an-email', 'broken value', 'batch@example.com']);
    expect(exported.text).not.toContain('providerCategory');
    expect((await request.get(`/sorter/jobs/${jobId}/providers`).set(auth(otherUserToken))).status).toBe(404);
  });
});
