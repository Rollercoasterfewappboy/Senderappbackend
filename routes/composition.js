const express = require('express');
const { authenticateToken, requireUser } = require('../middleware/auth.js');
const Draft = require('../models/Draft.js');
const SendingJob = require('../models/SendingJob.js');
const SendingRecipient = require('../models/SendingRecipient.js');
const User = require('../models/User.js');
const { normalizeIp, isPublicIp } = require('../utils/ipAddress.js');
const { registerSelfManagedIp } = require('../utils/sendingIpRegistration.js');
const { pauseSendingJob, resumeSendingJob, cancelSendingJob } = require('../services/sendingJobs.js');

const router = express.Router();

function getFailedRecipients(job) {
  const recipients = new Map();
  for (const item of job.recipients || []) {
    if (item.status !== 'Failed' || item.failedRecipientCleared) continue;
    const address = String(item.recipient || '').trim();
    const key = address.toLowerCase();
    if (address && !recipients.has(key)) recipients.set(key, address);
  }
  return [...recipients.values()];
}

async function findEmailJobForRecipientActions(jobId, userId) {
  const query = { _id: jobId, userId, channel: 'email' };
  const metadata = await SendingJob.findOne(query).select('_id userId channel recipientStorageVersion');
  if (!metadata || metadata.recipientStorageVersion === 2) return metadata;
  return SendingJob.findOne(query);
}

router.get('/drafts', authenticateToken, requireUser, async (req, res) => {
  const type = String(req.query.type || '').toLowerCase();
  const query = { userId: req.user._id };
  if (type === 'email' || type === 'sms') query.type = type;
  const drafts = await Draft.find(query).sort({ updatedAt: -1 }).limit(50);
  res.json({ success: true, drafts });
});

router.get('/drafts/active/:type', authenticateToken, requireUser, async (req, res) => {
  const type = String(req.params.type).toLowerCase();
  if (!['email', 'sms'].includes(type)) return res.status(400).json({ success: false, error: 'Invalid draft type' });
  const draft = await Draft.findOne({ userId: req.user._id, type, isActive: true }).sort({ updatedAt: -1 });
  res.json({ success: true, draft });
});

router.put('/drafts/active/:type', authenticateToken, requireUser, async (req, res) => {
  const type = String(req.params.type).toLowerCase();
  if (!['email', 'sms'].includes(type)) return res.status(400).json({ success: false, error: 'Invalid draft type' });
  const data = req.body.data || req.body || {};
  const title = req.body.title || (type === 'email' ? data.form?.subject : data.message) || '';
  const savedAt = Number(data.savedAt);
  const query = { userId: req.user._id, type, isActive: true };
  const existing = await Draft.findOne(query).sort({ updatedAt: -1 });
  let draft;

  if (existing && savedAt > 0) {
    draft = await Draft.findOneAndUpdate(
      {
        _id: existing._id,
        $or: [
          { 'data.savedAt': { $lte: savedAt } },
          { 'data.savedAt': { $exists: false } },
        ],
      },
      { $set: { data, title, isActive: true } },
      { new: true, runValidators: true },
    );
    if (!draft) {
      draft = await Draft.findById(existing._id);
      return res.json({ success: true, draft, stale: true });
    }
  } else if (existing) {
    existing.data = data;
    existing.title = title;
    await existing.save();
    draft = existing;
  } else {
    draft = await Draft.create({ userId: req.user._id, type, title, data, isActive: true });
  }
  res.json({ success: true, draft });
});

router.post('/drafts', authenticateToken, requireUser, async (req, res) => {
  const type = String(req.body.type || '').toLowerCase();
  if (!['email', 'sms'].includes(type)) return res.status(400).json({ success: false, error: 'Invalid draft type' });
  const draft = await Draft.create({
    userId: req.user._id,
    type,
    title: req.body.title || '',
    data: req.body.data || {},
    isActive: req.body.isActive !== false,
  });
  res.status(201).json({ success: true, draft });
});

router.delete('/drafts/:id', authenticateToken, requireUser, async (req, res) => {
  const result = await Draft.deleteOne({ _id: req.params.id, userId: req.user._id });
  res.json({ success: true, deleted: result.deletedCount === 1 });
});

router.delete('/drafts/active/:type', authenticateToken, requireUser, async (req, res) => {
  const type = String(req.params.type).toLowerCase();
  if (!['email', 'sms'].includes(type)) return res.status(400).json({ success: false, error: 'Invalid draft type' });
  const result = await Draft.deleteMany({ userId: req.user._id, type, isActive: true });
  res.json({ success: true, deleted: result.deletedCount });
});

router.get('/sending-jobs', authenticateToken, requireUser, async (req, res) => {
  const jobs = await SendingJob.find({ userId: req.user._id })
    .select('-recipients')
    .sort({ createdAt: -1 })
    .limit(100);
  res.json({ success: true, jobs });
});

router.get('/sending-jobs/:id', authenticateToken, requireUser, async (req, res) => {
  const metadata = await SendingJob.findOne({ _id: req.params.id, userId: req.user._id })
    .select('recipientStorageVersion');
  if (!metadata) return res.status(404).json({ success: false, error: 'Sending job not found' });
  const query = SendingJob.findOne({ _id: req.params.id, userId: req.user._id });
  if (metadata.recipientStorageVersion === 2) query.select('-recipients');
  const job = await query;
  if (!job) return res.status(404).json({ success: false, error: 'Sending job not found' });
  const result = job.toObject();
  if (job.recipientStorageVersion === 2) result.recipients = [];
  res.json({ success: true, job: result });
});

router.get('/sending-jobs/:id/recipients', authenticateToken, requireUser, async (req, res) => {
  const job = await SendingJob.findOne({ _id: req.params.id, userId: req.user._id }).select('_id recipientStorageVersion');
  if (!job) return res.status(404).json({ success: false, error: 'Sending job not found' });
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const status = String(req.query.status || '').trim();
  const query = { jobId: job._id };
  if (status) query.status = status;
  const [recipients, count] = await Promise.all([
    SendingRecipient.find(query)
      .sort({ recipientOrdinal: 1, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select('recipient status error attempts attemptHistory providerMessageId processedAt recipientOrdinal')
      .lean(),
    SendingRecipient.countDocuments(query),
  ]);
  res.json({
    success: true,
    recipients,
    page,
    limit,
    count,
    totalPages: Math.max(1, Math.ceil(count / limit)),
  });
});

router.get('/sending-jobs/:id/failed-recipients', authenticateToken, requireUser, async (req, res) => {
  const job = await findEmailJobForRecipientActions(req.params.id, req.user._id);
  if (!job) return res.status(404).json({ success: false, error: 'Email sending job not found' });
  let recipients;
  if (job.recipientStorageVersion === 2) {
    const records = await SendingRecipient.find({
      jobId: job._id,
      status: 'Failed',
      failedRecipientCleared: { $ne: true },
    }).sort({ recipientOrdinal: 1 }).select('recipient recipientKey').lean();
    recipients = [...new Map(records.map(item => [String(item.recipientKey || item.recipient).toLowerCase(), item.recipient])).values()];
  } else {
    recipients = getFailedRecipients(job);
  }
  res.json({ success: true, jobId: job._id, recipients, count: recipients.length });
});

router.get('/sending-jobs/:id/failed-recipients.txt', authenticateToken, requireUser, async (req, res) => {
  const job = await findEmailJobForRecipientActions(req.params.id, req.user._id);
  if (!job) return res.status(404).json({ success: false, error: 'Email sending job not found' });
  let recipients;
  if (job.recipientStorageVersion === 2) {
    const records = await SendingRecipient.find({
      jobId: job._id,
      status: 'Failed',
      failedRecipientCleared: { $ne: true },
    }).sort({ recipientOrdinal: 1 }).select('recipient recipientKey').lean();
    recipients = [...new Map(records.map(item => [String(item.recipientKey || item.recipient).toLowerCase(), item.recipient])).values()];
  } else {
    recipients = getFailedRecipients(job);
  }
  const contents = recipients.length ? `${recipients.join('\n')}\n` : '';
  res.type('text/plain').attachment(`failed-recipients-${job._id}.txt`).send(contents);
});

router.post('/sending-jobs/:id/failed-recipients/clear', authenticateToken, requireUser, async (req, res) => {
  const job = await findEmailJobForRecipientActions(req.params.id, req.user._id);
  if (!job) return res.status(404).json({ success: false, error: 'Email sending job not found' });
  let recipients = [];
  if (job.recipientStorageVersion === 2) {
    await SendingRecipient.updateMany(
      { jobId: job._id, status: 'Failed' },
      { $set: { failedRecipientCleared: true } },
    );
  } else {
    await SendingJob.updateOne(
      { _id: job._id, userId: req.user._id, channel: 'email' },
      { $set: { 'recipients.$[recipient].failedRecipientCleared': true } },
      { arrayFilters: [{ 'recipient.status': 'Failed' }] },
    );
  }
  req.app.get('io')?.to(String(job.userId)).emit('email-failed-recipients-cleared', {
    jobId: String(job._id),
    recipients,
    count: recipients.length,
  });
  res.json({ success: true, jobId: job._id, recipients, count: recipients.length });
});

router.post('/sending-jobs/:id/cancel', authenticateToken, requireUser, async (req, res) => {
  let job = await SendingJob.findOne({ _id: req.params.id, userId: req.user._id });
  if (!job) return res.status(404).json({ success: false, error: 'Sending job not found' });
  if (job.status === 'Completed' || job.status === 'Failed' || job.status === 'Cancelled') {
    return res.json({ success: true, job });
  }
  job = await cancelSendingJob(job._id);
  res.json({ success: true, job });
});

router.post('/sending-jobs/:id/pause', authenticateToken, requireUser, async (req, res) => {
  const existing = await SendingJob.findOne({ _id: req.params.id, userId: req.user._id });
  if (!existing) return res.status(404).json({ success: false, error: 'Sending job not found' });
  const job = await pauseSendingJob(existing._id);
  res.json({ success: true, job });
});

router.post('/sending-jobs/:id/resume', authenticateToken, requireUser, async (req, res) => {
  const existing = await SendingJob.findOne({ _id: req.params.id, userId: req.user._id });
  if (!existing) return res.status(404).json({ success: false, error: 'Sending job not found' });
  const job = await resumeSendingJob(existing._id);
  res.json({ success: true, job });
});

router.get('/sending-ip', authenticateToken, requireUser, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('selfManagedIp selfManagedIpRegisteredAt selfManagedIpUpdatedAt');
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });
    res.json({
      success: true,
      ip: user.selfManagedIp || null,
      status: user.selfManagedIp ? 'Authorized' : 'Not Registered',
      registeredAt: user.selfManagedIpRegisteredAt || null,
      updatedAt: user.selfManagedIpUpdatedAt || null,
    });
  } catch (error) {
    console.error('[Sending IP] Failed to load user registration:', error);
    res.status(500).json({ success: false, error: 'Unable to load sending IP registration' });
  }
});

router.put('/sending-ip', authenticateToken, requireUser, async (req, res) => {
  try {
    const ip = normalizeIp(req.body?.ip);
    const detectedIp = normalizeIp(req.headers['x-user-public-ip']);
    if (!isPublicIp(ip)) {
      return res.status(400).json({ success: false, error: 'Enter a valid public IPv4 or IPv6 address' });
    }
    if (!isPublicIp(detectedIp) || detectedIp !== ip) {
      return res.status(400).json({ success: false, error: 'The registered IP must match your detected public IP' });
    }

    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    registerSelfManagedIp(user, ip);
    await user.save();

    res.json({
      success: true,
      ip,
      status: 'Authorized',
      registeredAt: user.selfManagedIpRegisteredAt,
      updatedAt: user.selfManagedIpUpdatedAt,
    });
  } catch (error) {
    console.error('[Sending IP] Failed to register public IP:', error);
    res.status(500).json({ success: false, error: 'Unable to register sending IP' });
  }
});

module.exports = router;
