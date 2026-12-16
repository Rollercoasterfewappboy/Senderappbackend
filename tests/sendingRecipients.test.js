import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const require = createRequire(import.meta.url);
const SendingJob = require('../models/SendingJob.js');
const SendingRecipient = require('../models/SendingRecipient.js');
const {
  clearPriorActiveEmailFailures,
  createRecipientsForJob,
  migrateLegacyEmailJob,
} = require('../services/sendingRecipients.js');

let mongoServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
  await mongoose.connect(mongoServer.getUri());
}, 40000);

beforeEach(async () => {
  await Promise.all([SendingJob.deleteMany({}), SendingRecipient.deleteMany({})]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

describe('legacy email recipient migration', () => {
  it('resets prior active email failures without deleting campaign history or touching the new job', async () => {
    const userId = new mongoose.Types.ObjectId();
    const legacyJob = await SendingJob.create({
      userId,
      channel: 'email',
      status: 'Completed',
      payload: { subject: 'Legacy history' },
      recipients: [
        { recipient: 'legacy-failed@example.com', status: 'Failed', attempts: 2, error: 'Rejected' },
        { recipient: 'legacy-sent@example.com', status: 'Accepted', attempts: 1 },
      ],
    });
    const oldNormalizedJob = await SendingJob.create({
      userId,
      channel: 'email',
      status: 'Completed',
      recipientStorageVersion: 2,
      recipientStorageState: 'Verified',
      payload: { subject: 'Normalized history' },
      recipients: [],
    });
    const newJob = await SendingJob.create({
      userId,
      channel: 'email',
      status: 'Queued',
      recipientStorageVersion: 2,
      recipientStorageState: 'Ready',
      payload: { subject: 'New campaign' },
      recipients: [],
    });
    await SendingRecipient.create({
      jobId: oldNormalizedJob._id,
      userId,
      channel: 'email',
      recipient: 'normalized-failed@example.com',
      recipientKey: 'normalized-failed@example.com',
      recipientOrdinal: 0,
      status: 'Failed',
      attempts: 3,
      error: 'Permanent rejection',
    });
    await SendingRecipient.create({
      jobId: newJob._id,
      userId,
      channel: 'email',
      recipient: 'new-campaign-failure@example.com',
      recipientKey: 'new-campaign-failure@example.com',
      recipientOrdinal: 0,
      status: 'Failed',
    });

    const reset = await clearPriorActiveEmailFailures(userId, newJob._id);
    const [persistedLegacy, oldNormalizedFailure, newCampaignFailure] = await Promise.all([
      SendingJob.findById(legacyJob._id).lean(),
      SendingRecipient.findOne({ jobId: oldNormalizedJob._id }).lean(),
      SendingRecipient.findOne({ jobId: newJob._id }).lean(),
    ]);

    expect(reset).toEqual({ normalizedRecipients: 1, legacyRecipients: 1 });
    expect(persistedLegacy.recipients).toMatchObject([
      { recipient: 'legacy-failed@example.com', status: 'Failed', attempts: 2, error: 'Rejected', failedRecipientCleared: true },
      { recipient: 'legacy-sent@example.com', status: 'Accepted', attempts: 1, failedRecipientCleared: false },
    ]);
    expect(oldNormalizedFailure).toMatchObject({
      status: 'Failed',
      attempts: 3,
      error: 'Permanent rejection',
      failedRecipientCleared: true,
    });
    expect(newCampaignFailure).toMatchObject({ status: 'Failed', failedRecipientCleared: false });
    expect(await SendingJob.countDocuments({ userId })).toBe(3);
  });

  it('migrates recipients in batches, merges case-insensitive duplicates, and retains source data', async () => {
    const userId = new mongoose.Types.ObjectId();
    const job = await SendingJob.create({
      userId,
      channel: 'email',
      status: 'Completed',
      payload: { subject: 'Legacy campaign' },
      recipients: [
        {
          recipient: 'person@example.com',
          status: 'Failed',
          attempts: 2,
          attemptHistory: [{ attemptedAt: new Date('2024-01-01T00:00:00Z'), outcome: 'Temporary Failure' }],
        },
        {
          recipient: 'PERSON@example.com',
          status: 'Accepted',
          attempts: 3,
          attemptHistory: [{ attemptedAt: new Date('2024-01-02T00:00:00Z'), outcome: 'Accepted' }],
        },
        { recipient: 'pending@example.com', status: 'Queued', attempts: 0 },
      ],
    });

    const result = await migrateLegacyEmailJob(job.toObject(), { batchSize: 1 });
    const migratedJob = await SendingJob.findById(job._id);
    const records = await SendingRecipient.find({ jobId: job._id }).sort({ recipientOrdinal: 1 }).lean();

    expect(result).toMatchObject({ jobId: String(job._id), migratedRecipients: 2 });
    expect(migratedJob).toMatchObject({
      recipientStorageVersion: 2,
      recipientStorageState: 'Verified',
      totalRecipients: 2,
      successCount: 1,
      failedCount: 0,
      pendingCount: 1,
    });
    expect(records[0]).toMatchObject({
      recipient: 'PERSON@example.com',
      recipientKey: 'person@example.com',
      status: 'Accepted',
      attempts: 3,
      attemptHistory: expect.arrayContaining([
        expect.objectContaining({ outcome: 'Temporary Failure' }),
        expect.objectContaining({ outcome: 'Accepted' }),
      ]),
    });
    expect(migratedJob.recipients).toHaveLength(3);

    const repeated = await migrateLegacyEmailJob(job.toObject(), { batchSize: 2 });
    expect(repeated.migratedRecipients).toBe(2);
    expect(await SendingRecipient.countDocuments({ jobId: job._id })).toBe(2);
  });

  it('supports a 10,000-recipient migration and paginated reads', async () => {
    const userId = new mongoose.Types.ObjectId();
    const recipients = Array.from({ length: 10000 }, (_, index) => ({
      recipient: `person${index}@example.com`,
      status: 'Queued',
    }));
    const job = await SendingJob.create({
      userId,
      channel: 'email',
      status: 'Completed',
      payload: { subject: 'Large campaign' },
      recipients,
    });

    const result = await migrateLegacyEmailJob(job.toObject(), { batchSize: 500 });
    const firstPage = await SendingRecipient.find({ jobId: job._id })
      .sort({ recipientOrdinal: 1 })
      .limit(100)
      .lean();
    const lastPage = await SendingRecipient.find({ jobId: job._id })
      .sort({ recipientOrdinal: 1 })
      .skip(9900)
      .limit(100)
      .lean();

    expect(result.migratedRecipients).toBe(10000);
    expect(firstPage).toHaveLength(100);
    expect(lastPage).toHaveLength(100);
    expect(lastPage[99].recipient).toBe('person9999@example.com');
  }, 60000);

  it('creates normalized campaigns of 10k, 50k, and 100k recipients in bounded writes', async () => {
    await SendingRecipient.createIndexes();
    const measurements = [];
    for (const volume of [10000, 50000, 100000]) {
      const userId = new mongoose.Types.ObjectId();
      const job = await SendingJob.create({
        userId,
        channel: 'email',
        status: 'Queued',
        recipientStorageVersion: 2,
        recipientStorageState: 'Importing',
        payload: { subject: 'Volume test' },
      });
      const heapBefore = process.memoryUsage().heapUsed;
      const rssBefore = process.memoryUsage().rss;
      let peakHeap = heapBefore;
      let peakRss = rssBefore;
      const sampler = setInterval(() => {
        const memory = process.memoryUsage();
        peakHeap = Math.max(peakHeap, memory.heapUsed);
        peakRss = Math.max(peakRss, memory.rss);
      }, 10);
      const addresses = Array.from({ length: volume }, (_, index) => `volume${volume}-${index}@example.com`);
      const startedAt = Date.now();
      let result;
      try {
        result = await createRecipientsForJob(job, addresses, { status: 'Queued', batchSize: 500 });
      } finally {
        clearInterval(sampler);
      }
      const elapsedMs = Date.now() - startedAt;
      const peakHeapDeltaMb = Math.round((peakHeap - heapBefore) / (1024 * 1024));
      const peakRssDeltaMb = Math.round((peakRss - rssBefore) / (1024 * 1024));
      const firstPage = await SendingRecipient.find({ jobId: job._id })
        .sort({ recipientOrdinal: 1 })
        .limit(100)
        .lean();
      const lastPage = await SendingRecipient.find({ jobId: job._id })
        .sort({ recipientOrdinal: 1 })
        .skip(volume - 100)
        .limit(100)
        .lean();
      const storedJob = await SendingJob.findById(job._id).lean();
      const storedJobBsonBytes = mongoose.mongo.BSON.calculateObjectSize(storedJob);
      measurements.push({ volume, elapsedMs, peakHeapDeltaMb, peakRssDeltaMb, storedJobBsonBytes });

      expect(result.totalRecipients).toBe(volume);
      expect(await SendingRecipient.countDocuments({ jobId: job._id })).toBe(volume);
      expect(firstPage).toHaveLength(100);
      expect(lastPage).toHaveLength(100);
      expect(lastPage[99].recipient).toBe(`volume${volume}-${volume - 1}@example.com`);
      expect(storedJobBsonBytes).toBeLessThan(16 * 1024 * 1024);
      if (volume === 100000) {
        const claimExplain = await SendingRecipient.collection.find({ jobId: job._id, status: 'Queued' })
          .sort({ recipientOrdinal: 1 })
          .limit(1)
          .explain('executionStats');
        expect(claimExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);
        const explain = await SendingRecipient.collection.find({ jobId: job._id })
          .sort({ recipientOrdinal: 1 })
          .limit(100)
          .explain('executionStats');
        expect(explain.executionStats.totalDocsExamined).toBeLessThanOrEqual(100);
      }
      await Promise.all([
        SendingRecipient.deleteMany({ jobId: job._id }),
        SendingJob.deleteOne({ _id: job._id }),
      ]);
    }

    console.info('[Normalized recipient volume test] MongoMemoryServer results:', measurements);
    expect(measurements.map(item => item.volume)).toEqual([10000, 50000, 100000]);
  }, 300000);
});
