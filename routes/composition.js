const express = require('express');
const net = require('net');
const { authenticateToken, requireUser } = require('../middleware/auth.js');
const Draft = require('../models/Draft.js');
const SendingJob = require('../models/SendingJob.js');
const User = require('../models/User.js');

const router = express.Router();

function normalizeIp(ip) {
  if (!ip) return '';
  let value = String(ip).trim().toLowerCase();
  if (value.startsWith('::ffff:')) value = value.replace('::ffff:', '');
  return value;
}

function validIp(ip) {
  const value = normalizeIp(ip);
  return net.isIP(value) === 4 || net.isIP(value) === 6;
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
  let draft = await Draft.findOne({ userId: req.user._id, type, isActive: true }).sort({ updatedAt: -1 });
  if (!draft) draft = new Draft({ userId: req.user._id, type, isActive: true });
  draft.data = req.body.data || req.body || {};
  draft.title = req.body.title || (type === 'email' ? draft.data.subject : draft.data.message) || '';
  await draft.save();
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
  const jobs = await SendingJob.find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(100);
  res.json({ success: true, jobs });
});

router.get('/sending-jobs/:id', authenticateToken, requireUser, async (req, res) => {
  const job = await SendingJob.findOne({ _id: req.params.id, userId: req.user._id });
  if (!job) return res.status(404).json({ success: false, error: 'Sending job not found' });
  res.json({ success: true, job });
});

router.post('/sending-jobs/:id/cancel', authenticateToken, requireUser, async (req, res) => {
  const job = await SendingJob.findOne({ _id: req.params.id, userId: req.user._id });
  if (!job) return res.status(404).json({ success: false, error: 'Sending job not found' });
  if (job.status === 'Completed' || job.status === 'Failed' || job.status === 'Cancelled') {
    return res.json({ success: true, job });
  }
  job.cancellationRequested = true;
  job.cancellationRequestedAt = new Date();
  job.status = 'Cancellation Requested';
  await job.save();
  res.json({ success: true, job });
});

router.get('/sending-ip', authenticateToken, requireUser, async (req, res) => {
  const user = await User.findById(req.user._id).select('selfManagedIp selfManagedIpRegisteredAt selfManagedIpUpdatedAt');
  res.json({
    success: true,
    ip: user?.selfManagedIp || null,
    status: user?.selfManagedIp ? 'Authorized' : 'Not Registered',
    registeredAt: user?.selfManagedIpRegisteredAt || null,
    updatedAt: user?.selfManagedIpUpdatedAt || null,
  });
});

router.put('/sending-ip', authenticateToken, requireUser, async (req, res) => {
  const ip = normalizeIp(req.body.ip);
  if (!validIp(ip)) return res.status(400).json({ success: false, error: 'Enter a valid IPv4 or IPv6 address' });

  const user = await User.findById(req.user._id);
  const previousIp = normalizeIp(user.selfManagedIp);
  if (previousIp && previousIp !== ip) {
    user.authorizedIps = (user.authorizedIps || []).filter(item =>
      !(normalizeIp(item.ip) === previousIp && item.addedBy === 'user-self-service')
    );
  }

  if (ip !== previousIp) {
    user.selfManagedIpHistory = user.selfManagedIpHistory || [];
    user.selfManagedIpHistory.push({
      oldIp: previousIp || null,
      newIp: ip,
      changedAt: new Date(),
    });
  }

  const alreadyAuthorized = (user.authorizedIps || []).some(item => normalizeIp(item.ip) === ip);
  if (!alreadyAuthorized) {
    user.authorizedIps = user.authorizedIps || [];
    user.authorizedIps.push({
      ip,
      addedBy: 'user-self-service',
      addedAt: new Date(),
      autoAdded: false,
      status: 'approved',
    });
  }

  if (!previousIp) user.selfManagedIpRegisteredAt = new Date();
  user.selfManagedIp = ip;
  user.selfManagedIpUpdatedAt = new Date();
  await user.save();

  res.json({
    success: true,
    ip,
    status: 'Authorized',
    registeredAt: user.selfManagedIpRegisteredAt,
    updatedAt: user.selfManagedIpUpdatedAt,
  });
});

module.exports = router;
