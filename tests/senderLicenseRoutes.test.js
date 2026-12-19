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
const GlobalLicense = require('../models/GlobalLicense.js');
const GlobalAdmin = require('../models/GlobalAdmin.js');
const AuthSession = require('../models/AuthSession.js');
const SendingJob = require('../models/SendingJob.js');
const EmailVerificationJob = require('../models/EmailVerificationJob.js');
const { SENDER_PRODUCT_ID, PRODUCT_ID, VERIFIER_PRODUCT_ID } = require('../services/sorterLicensing.js');
const senderLicenseRoutes = require('../routes/senderLicense.js');
const sorterRoutes = require('../routes/sorter.js');
const verifierRoutes = require('../routes/emailVerifier.js');
const globalAdminRoutes = require('../routes/globalAdmin.js');
const emailRoutes = require('../routes/email.js');
const smsRoutes = require('../routes/sms.js');
const notesRoutes = require('../routes/notes.js');
const globalLicenseRoutes = require('../routes/globalLicense.js');
const authRoutes = require('../routes/auth.js');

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

function tokenForUser(userId) {
  return jwt.sign({ userId: String(userId) }, process.env.JWT_SECRET);
}

async function generateLicense(product, assignedTo) {
  return adminRequest.post('/global-admin/sorter-licenses')
    .set(auth(adminToken))
    .send({ product, assignedTo });
}

async function activateLicense(licenseId) {
  return adminRequest.put(`/global-admin/sorter-licenses/${licenseId}/activate`).set(auth(adminToken));
}

async function generateGlobalLicense(assignedTo) {
  return adminRequest.post('/global-admin/global-licenses')
    .set(auth(adminToken))
    .send({ assignedTo });
}

beforeAll(async () => {
  process.env.JWT_SECRET = 'sender-license-route-test-secret';
  process.env.GLOBAL_ADMIN_EMAIL = 'admin@example.test';
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());

  const app = express();
  app.use(express.json());
  app.use('/sender-license', senderLicenseRoutes);
  app.use('/global-license', globalLicenseRoutes);
  app.use('/auth', authRoutes);
  app.use('/sorter', sorterRoutes);
  app.use('/email-verifier', verifierRoutes);
  app.use('/email', emailRoutes);
  app.use('/sms', smsRoutes);
  app.use('/notes', notesRoutes);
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
    GlobalLicense.deleteMany({}),
    SendingJob.deleteMany({}),
    EmailVerificationJob.deleteMany({}),
    GlobalAdmin.deleteMany({}),
    AuthSession.deleteMany({}),
  ]);
  user = await User.create({
    firstName: 'Licensed',
    lastName: 'User',
    email: 'licensed@example.test',
    password: 'pass123456',
    isActive: true,
    isDeleted: false,
    selfManagedIp: '8.8.8.8',
  });
  otherUser = await User.create({
    firstName: 'Other',
    lastName: 'User',
    email: 'other@example.test',
    password: 'pass123456',
    isActive: true,
    isDeleted: false,
    selfManagedIp: '8.8.8.8',
  });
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

describe('assigned product lifetime licenses and sender access', () => {
  it('provisions local backend configuration only for an active Electron session', async () => {
    process.env.MONGODB_URI = 'mongodb://configured.test/inboxguaranteed';
    const session = await AuthSession.create({
      userId: user._id,
      sessionId: 'electron-config-session',
      installationId: 'electron-installation-id',
      clientType: 'electron_desktop',
      status: 'Active',
      createdAt: new Date(),
      lastHeartbeatAt: new Date(),
      lastValidatedAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const sessionToken = jwt.sign({
      userId: String(user._id),
      sid: session.sessionId,
      clientType: 'electron_desktop',
    }, process.env.JWT_SECRET);
    const response = await request.post('/auth/session/config')
      .set(auth(sessionToken))
      .send({ sessionId: session.sessionId });

    expect(response.status).toBe(200);
    expect(response.body.config).toEqual({
      MONGODB_URI: 'mongodb://configured.test/inboxguaranteed',
      JWT_SECRET: process.env.JWT_SECRET,
    });
  });

  it('restores database-backed Global Admin login with the existing bcrypt password', async () => {
    const admin = await GlobalAdmin.create({
      email: 'admin@example.test',
      password: 'existing-admin-password',
      isOriginal: true,
      appPremiumMode: true,
    });
    const login = await adminRequest.post('/global-admin/login').send({
      email: 'ADMIN@example.test',
      password: 'existing-admin-password',
    });

    expect(login.status).toBe(200);
    expect(login.body).toMatchObject({
      success: true,
      admin: { id: String(admin._id), email: 'admin@example.test', isOriginal: true },
    });
    expect(jwt.verify(login.body.token, process.env.JWT_SECRET)).toMatchObject({
      adminId: String(admin._id),
      email: 'admin@example.test',
      type: 'global-admin',
    });
  });

  it('requires an assigned user and keeps each feature key exclusive to its product', async () => {
    const missingAssignment = await adminRequest.post('/global-admin/sorter-licenses')
      .set(auth(adminToken))
      .send({ product: SENDER_PRODUCT_ID });
    expect(missingAssignment.status).toBe(400);

    const products = [
      [PRODUCT_ID, '/sorter/license/redeem', /^ESPM-/],
      [VERIFIER_PRODUCT_ID, '/email-verifier/license/redeem', /^AEV-/],
      [SENDER_PRODUCT_ID, '/sender-license/redeem', /^SENDER-/],
    ];

    for (const [product, redemptionPath, keyPattern] of products) {
      const generated = await generateLicense(product, user._id);
      expect(generated.status).toBe(201);
      expect(generated.body.key).toMatch(keyPattern);
      expect(generated.body.license).toMatchObject({
        product,
        status: 'Generated',
        assignedTo: String(user._id),
        expiresAt: null,
      });

      const activated = await activateLicense(generated.body.license._id);
      expect(activated.status).toBe(200);

      const wrongUser = await request.post(redemptionPath)
        .set(auth(otherUserToken))
        .send({ key: generated.body.key });
      expect(wrongUser.status).toBe(400);
      expect(wrongUser.body.code).toBe('KEY_ASSIGNED');

      const wrongFeature = await request.post(
        product === SENDER_PRODUCT_ID ? '/sorter/license/redeem' : '/sender-license/redeem',
      ).set(auth(userToken)).send({ key: generated.body.key });
      expect(wrongFeature.status).toBe(400);
      expect(wrongFeature.body.code).toBe('INVALID_KEY');

      const redeemed = await request.post(redemptionPath)
        .set(auth(userToken))
        .send({ key: generated.body.key });
      expect(redeemed.status).toBe(200);
      expect(redeemed.body.license.licenseType).toBe('Lifetime');
    }

    const status = await request.get('/sender-license').set(auth(userToken));
    expect(status.body).toMatchObject({ active: true, license: { product: SENDER_PRODUCT_ID } });
  });

  it('allows the Global Admin to assign legacy unused keys and revoke individual licenses', async () => {
    const { generateProductLicenseKey, hashLicenseKey, maskLicenseKey } = require('../services/sorterLicensing.js');
    const key = generateProductLicenseKey(SENDER_PRODUCT_ID);
    const legacy = await SorterLicense.create({
      product: SENDER_PRODUCT_ID,
      keyHash: hashLicenseKey(key),
      keyId: new mongoose.Types.ObjectId().toString(),
      maskedKey: maskLicenseKey(key),
      status: 'Active',
      createdBy: 'test-admin',
    });

    const unassignedRedemption = await request.post('/sender-license/redeem')
      .set(auth(userToken))
      .send({ key });
    expect(unassignedRedemption.status).toBe(400);
    expect(unassignedRedemption.body.code).toBe('KEY_NOT_ASSIGNED');

    const assigned = await adminRequest.put(`/global-admin/sorter-licenses/${legacy._id}/assign`)
      .set(auth(adminToken))
      .send({ assignedTo: user._id });
    expect(assigned.status).toBe(200);
    expect(assigned.body.license.assignedTo.email).toBe(user.email);

    const redeemed = await request.post('/sender-license/redeem')
      .set(auth(userToken))
      .send({ key });
    expect(redeemed.status).toBe(200);

    const revoked = await adminRequest.put(`/global-admin/sorter-licenses/${legacy._id}/revoke`).set(auth(adminToken));
    expect(revoked.status).toBe(200);
    expect(revoked.body.license.status).toBe('Revoked');
    const status = await request.get('/sender-license').set(auth(userToken));
    expect(status.body.active).toBe(false);
  });

  it('blocks email, SMS and note sends without Sender License and exposes no other feature entitlements', async () => {
    const unauthenticatedSendAttempts = await Promise.all([
      request.post('/email/send').set(auth(userToken)).send({ to: 'invalid' }),
      request.post('/email/send-bulk').set(auth(userToken)).send({ recipients: [] }),
      request.post('/sms/send').set(auth(userToken)).send({ message: '', numbers: [] }),
      request.post('/notes/example/send').set(auth(userToken)).send({ recipientEmails: [] }),
    ]);
    expect(unauthenticatedSendAttempts.map((response) => response.status)).toEqual([403, 403, 403, 403]);

    const senderKey = await generateLicense(SENDER_PRODUCT_ID, user._id);
    await activateLicense(senderKey.body.license._id);
    const activated = await request.post('/sender-license/redeem')
      .set(auth(userToken))
      .send({ key: senderKey.body.key });
    expect(activated.status).toBe(200);

    const authorizedSendAttempts = await Promise.all([
      request.post('/email/send').set(auth(userToken)).set('x-user-public-ip', '8.8.8.8').send({ to: 'invalid' }),
      request.post('/sms/send').set(auth(userToken)).set('x-user-public-ip', '8.8.8.8').send({ message: '', numbers: [] }),
    ]);
    expect(authorizedSendAttempts.map((response) => response.status)).toEqual([400, 400]);

    const noSorterAccess = await request.post('/sorter/jobs').set(auth(userToken)).send({ filename: 'contacts.csv' });
    const noVerifierAccess = await request.post('/email-verifier/jobs').set(auth(userToken)).send({ filename: 'contacts.csv' });
    expect(noSorterAccess.status).toBe(403);
    expect(noVerifierAccess.status).toBe(403);

    const license = await SorterLicense.findOne({ product: SENDER_PRODUCT_ID, redeemedBy: user._id });
    await adminRequest.put(`/global-admin/sorter-licenses/${license._id}/revoke`).set(auth(adminToken));
    const revokedAttempts = await Promise.all([
      request.post('/email/send').set(auth(userToken)).send({ to: 'invalid' }),
      request.post('/sms/send').set(auth(userToken)).send({ message: '', numbers: [] }),
    ]);
    expect(revokedAttempts.map((response) => response.status)).toEqual([403, 403]);
  });

  it('unlocks all features only for the assigned user and falls back to independent licenses when disabled', async () => {
    const senderKey = await generateLicense(SENDER_PRODUCT_ID, user._id);
    await activateLicense(senderKey.body.license._id);
    const senderRedeemed = await request.post('/sender-license/redeem')
      .set(auth(userToken))
      .send({ key: senderKey.body.key });
    expect(senderRedeemed.status).toBe(200);

    const generated = await generateGlobalLicense(user._id);
    expect(generated.status).toBe(201);
    expect(generated.body.license).toMatchObject({
      status: 'Generated',
      assignedTo: String(user._id),
      redemptionStatus: 'Unredeemed',
    });

    const mismatch = await request.post('/global-license/redeem')
      .set(auth(otherUserToken))
      .send({ key: generated.body.key });
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.code).toBe('USER_MISMATCH');

    const invalid = await request.post('/global-license/redeem')
      .set(auth(userToken))
      .send({ key: 'IGLOBAL-NOT-A-REAL-KEY' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('INVALID_KEY');

    const adminActivated = await adminRequest.put(`/global-admin/global-licenses/${generated.body.license._id}/activate`)
      .set(auth(adminToken));
    expect(adminActivated.status).toBe(200);

    const redeemed = await request.post('/global-license/redeem')
      .set(auth(userToken))
      .send({ key: generated.body.key });
    expect(redeemed.status).toBe(200);

    const otherGenerated = await generateGlobalLicense(otherUser._id);
    const otherActivated = await adminRequest.put(`/global-admin/global-licenses/${otherGenerated.body.license._id}/activate`)
      .set(auth(adminToken));
    expect(otherActivated.status).toBe(200);
    const otherRedeemed = await request.post('/global-license/redeem')
      .set(auth(otherUserToken))
      .send({ key: otherGenerated.body.key });
    expect(otherRedeemed.status).toBe(200);
    const globallyLicensedSendAttempts = await Promise.all([
      request.post('/email/send').set(auth(otherUserToken)).set('x-user-public-ip', '8.8.8.8').send({ to: 'invalid' }),
      request.post('/sms/send').set(auth(otherUserToken)).set('x-user-public-ip', '8.8.8.8').send({ message: '', numbers: [] }),
    ]);
    expect(globallyLicensedSendAttempts.map((response) => response.status)).toEqual([400, 400]);
    const globallyLicensedFeatureAttempts = await Promise.all([
      request.post('/sorter/jobs').set(auth(otherUserToken)).send({ filename: 'contacts.csv' }),
      request.post('/email-verifier/jobs').set(auth(otherUserToken)).send({ filename: 'contacts.csv' }),
    ]);
    expect(globallyLicensedFeatureAttempts.map((response) => response.status)).toEqual([201, 201]);

    const featureStatuses = await Promise.all([
      request.get('/sender-license').set(auth(userToken)),
      request.get('/sorter/license').set(auth(userToken)),
      request.get('/email-verifier/license').set(auth(userToken)),
      request.get('/global-license/status').set(auth(userToken)),
    ]);
    expect(featureStatuses.slice(0, 3).map((response) => response.body.active)).toEqual([true, true, true]);
    expect(featureStatuses[3].body).toMatchObject({
      globalActive: true,
      allFeatureAccessActive: true,
      features: {
        sender: { active: true, source: 'global' },
        sorter: { active: true, source: 'global' },
        verifier: { active: true, source: 'global' },
      },
    });

    const disabled = await adminRequest.put(`/global-admin/global-licenses/${generated.body.license._id}/disable`)
      .set(auth(adminToken));
    expect(disabled.status).toBe(200);
    const fallbackStatus = await request.get('/global-license/status').set(auth(userToken));
    expect(fallbackStatus.body).toMatchObject({
      globalActive: false,
      allFeatureAccessActive: false,
      features: {
        sender: { active: true, source: 'individual' },
        sorter: { active: false, source: null },
        verifier: { active: false, source: null },
      },
    });

    const globalKeyAfterDisable = await request.post('/global-license/redeem')
      .set(auth(userToken))
      .send({ key: generated.body.key });
    expect(globalKeyAfterDisable.status).toBe(403);
    expect(globalKeyAfterDisable.body.code).toBe('KEY_DISABLED');

    const reactivated = await adminRequest.put(`/global-admin/global-licenses/${generated.body.license._id}/reactivate`)
      .set(auth(adminToken));
    expect(reactivated.status).toBe(200);
    expect((await request.get('/global-license/status').set(auth(userToken))).body.globalActive).toBe(true);

    const revoked = await adminRequest.put(`/global-admin/global-licenses/${generated.body.license._id}/revoke`)
      .set(auth(adminToken));
    expect(revoked.status).toBe(200);
    const afterRevoke = await request.get('/global-license/status').set(auth(userToken));
    expect(afterRevoke.body.globalActive).toBe(false);
    expect(afterRevoke.body.features.sender).toMatchObject({ active: true, source: 'individual' });
    expect(afterRevoke.body.features.sorter.active).toBe(false);
  });

  it('supports reassignment, regeneration, listing and deletion without preserving old keys', async () => {
    const generated = await generateGlobalLicense(user._id);
    const reassigned = await adminRequest.put(`/global-admin/global-licenses/${generated.body.license._id}/assign`)
      .set(auth(adminToken))
      .send({ assignedTo: otherUser._id });
    expect(reassigned.status).toBe(200);
    expect(reassigned.body.license.assignedTo.email).toBe(otherUser.email);

    await adminRequest.put(`/global-admin/global-licenses/${generated.body.license._id}/activate`).set(auth(adminToken));
    const oldOwnerMismatch = await request.post('/global-license/redeem')
      .set(auth(userToken))
      .send({ key: generated.body.key });
    expect(oldOwnerMismatch.status).toBe(403);
    expect(oldOwnerMismatch.body.code).toBe('USER_MISMATCH');

    const redeemed = await request.post('/global-license/redeem')
      .set(auth(otherUserToken))
      .send({ key: generated.body.key });
    expect(redeemed.status).toBe(200);

    const listed = await adminRequest.get('/global-admin/global-licenses').set(auth(adminToken));
    expect(listed.status).toBe(200);
    expect(listed.body.licenses[0]).toMatchObject({
      keyId: generated.body.license.keyId,
      redemptionStatus: 'Redeemed',
      assignedTo: { email: otherUser.email },
      redeemedBy: { email: otherUser.email },
    });
    expect(listed.body.licenses[0].keyHash).toBeUndefined();

    const regenerated = await adminRequest.put(`/global-admin/global-licenses/${generated.body.license._id}/regenerate`)
      .set(auth(adminToken));
    expect(regenerated.status).toBe(200);
    expect(regenerated.body.key).not.toBe(generated.body.key);
    expect(regenerated.body.license.redemptionStatus).toBe('Unredeemed');
    expect((await request.get('/global-license/status').set(auth(otherUserToken))).body.globalActive).toBe(false);

    const oldKeyInvalid = await request.post('/global-license/redeem')
      .set(auth(otherUserToken))
      .send({ key: generated.body.key });
    expect(oldKeyInvalid.status).toBe(400);
    expect(oldKeyInvalid.body.code).toBe('INVALID_KEY');

    const deleted = await adminRequest.delete(`/global-admin/global-licenses/${generated.body.license._id}`)
      .set(auth(adminToken));
    expect(deleted.status).toBe(200);
    const deletedKeyResponse = await request.post('/global-license/redeem')
      .set(auth(otherUserToken))
      .send({ key: regenerated.body.key });
    expect(deletedKeyResponse.status).toBe(403);
    expect(deletedKeyResponse.body.code).toBe('KEY_DELETED');
  });
});
