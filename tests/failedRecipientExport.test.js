import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';

const require = createRequire(import.meta.url);
const express = require('express');
const supertest = require('supertest');
const User = require('../models/User.js');
const SendingJob = require('../models/SendingJob.js');
const SendingRecipient = require('../models/SendingRecipient.js');
const compositionRoutes = require('../routes/composition.js');

let mongoServer;
let request;
let user;
let otherUser;
let userToken;
let otherUserToken;

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

function makeJob(owner, channel, recipients) {
  return SendingJob.create({
    userId: owner._id,
    channel,
    status: 'Completed',
    payload: { subject: 'Test' },
    recipients,
  });
}

beforeAll(async () => {
  process.env.JWT_SECRET = 'failed-recipient-export-test-secret';
  mongoServer = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
  await mongoose.connect(mongoServer.getUri());
  const app = express();
  app.use(express.json());
  app.use('/composition', compositionRoutes);
  request = supertest(app);
});

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), SendingJob.deleteMany({}), SendingRecipient.deleteMany({})]);
  user = await User.create({ firstName: 'Send', lastName: 'User', email: 'send@example.test', password: 'pass123456' });
  otherUser = await User.create({ firstName: 'Other', lastName: 'User', email: 'other@example.test', password: 'pass123456' });
  userToken = jwt.sign({ userId: String(user._id) }, process.env.JWT_SECRET);
  otherUserToken = jwt.sign({ userId: String(otherUser._id) }, process.env.JWT_SECRET);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

describe('failed recipient TXT export', () => {
  it('returns normalized recipient pages without embedding the recipient list in job details', async () => {
    const job = await SendingJob.create({
      userId: user._id,
      channel: 'email',
      status: 'Processing',
      recipientStorageVersion: 2,
      recipientStorageState: 'Ready',
      totalRecipients: 5,
      payload: { subject: 'Paged campaign' },
      recipients: [],
    });
    await SendingRecipient.insertMany(Array.from({ length: 5 }, (_, index) => ({
      jobId: job._id,
      userId: user._id,
      channel: 'email',
      recipient: `page${index}@example.com`,
      recipientKey: `page${index}@example.com`,
      recipientOrdinal: index,
      status: 'Queued',
    })));

    const details = await request.get(`/composition/sending-jobs/${job._id}`).set(auth(userToken));
    const secondPage = await request.get(`/composition/sending-jobs/${job._id}/recipients?page=2&limit=2`).set(auth(userToken));

    expect(details.status).toBe(200);
    expect(details.body.job.recipients).toEqual([]);
    expect(secondPage.status).toBe(200);
    expect(secondPage.body).toMatchObject({ success: true, page: 2, limit: 2, count: 5, totalPages: 3 });
    expect(secondPage.body.recipients.map(item => item.recipient)).toEqual([
      'page2@example.com',
      'page3@example.com',
    ]);
  });

  it('exports only unique final Failed recipients from the selected email job', async () => {
    const job = await makeJob(user, 'email', [
      { recipient: 'failed@example.com', status: 'Failed', processedAt: new Date() },
      { recipient: 'FAILED@example.com', status: 'Failed', processedAt: new Date() },
      { recipient: 'sent@example.com', status: 'Accepted', processedAt: new Date() },
      { recipient: 'working@example.com', status: 'Processing' },
      { recipient: 'retrying@example.com', status: 'Retrying' },
    ]);

    const list = await request.get(`/composition/sending-jobs/${job._id}/failed-recipients`).set(auth(userToken));
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ success: true, count: 1, recipients: ['failed@example.com'] });

    const text = await request.get(`/composition/sending-jobs/${job._id}/failed-recipients.txt`).set(auth(userToken));
    expect(text.status).toBe(200);
    expect(text.headers['content-type']).toMatch(/^text\/plain/);
    expect(text.headers['content-disposition']).toContain(`failed-recipients-${job._id}.txt`);
    expect(text.text).toBe('failed@example.com\n');
    expect(text.text).not.toContain('sent@example.com');
    expect(text.text).not.toContain('working@example.com');
    expect(text.text).not.toContain('retrying@example.com');
  });

  it('clears only the selected job export list while preserving send history and other jobs', async () => {
    const firstJob = await makeJob(user, 'email', [
      {
        recipient: 'failed@example.com',
        status: 'Failed',
        attempts: 2,
        error: 'Permanent SMTP rejection',
        processedAt: new Date(),
      },
      { recipient: 'sent@example.com', status: 'Accepted', attempts: 1, processedAt: new Date() },
    ]);
    const secondJob = await makeJob(user, 'email', [
      { recipient: 'separate-failure@example.com', status: 'Failed', processedAt: new Date() },
    ]);

    const cleared = await request.post(`/composition/sending-jobs/${firstJob._id}/failed-recipients/clear`).set(auth(userToken));
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({ success: true, count: 0, recipients: [] });

    const persistedFirstJob = await SendingJob.findById(firstJob._id);
    expect(persistedFirstJob.recipients[0]).toMatchObject({
      recipient: 'failed@example.com',
      status: 'Failed',
      attempts: 2,
      error: 'Permanent SMTP rejection',
      failedRecipientCleared: true,
    });
    expect(persistedFirstJob.recipients[1].status).toBe('Accepted');

    const clearedExport = await request.get(`/composition/sending-jobs/${firstJob._id}/failed-recipients.txt`).set(auth(userToken));
    expect(clearedExport.text).toBe('');
    const separateJobList = await request.get(`/composition/sending-jobs/${secondJob._id}/failed-recipients`).set(auth(userToken));
    expect(separateJobList.body.recipients).toEqual(['separate-failure@example.com']);
  });

  it('does not expose another user’s job or treat SMS failures as email recipients', async () => {
    const emailJob = await makeJob(user, 'email', [{ recipient: 'failed@example.com', status: 'Failed' }]);
    const smsJob = await makeJob(user, 'sms', [{ recipient: '+12025550123', status: 'Failed' }]);

    const foreign = await request.get(`/composition/sending-jobs/${emailJob._id}/failed-recipients.txt`).set(auth(otherUserToken));
    expect(foreign.status).toBe(404);
    const sms = await request.get(`/composition/sending-jobs/${smsJob._id}/failed-recipients`).set(auth(userToken));
    expect(sms.status).toBe(404);
  });
});
