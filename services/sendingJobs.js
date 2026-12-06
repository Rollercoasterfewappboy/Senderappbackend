const SendingJob = require('../models/SendingJob.js');
const EmailProvider = require('../models/EmailProvider.js');
const SmsProvider = require('../models/SmsProvider.js');
const EmailLog = require('../models/EmailLog.js');
const SmsLog = require('../models/SmsLog.js');
const { sendEmailWithProvider } = require('../utils/emailSenders.js');
const { sendSmsWithProvider, normalizePhone } = require('../utils/smsProviders.js');
const placeholderService = require('./placeholderService.js');
const smsPlaceholderService = require('./smsPlaceholderService.js');

const activeJobs = new Set();

async function refreshCancellation(job) {
  const latest = await SendingJob.findById(job._id).select('cancellationRequested status');
  return !!(latest && latest.cancellationRequested);
}

async function finalizeJob(job) {
  const processed = job.recipients || [];
  const success = processed.filter(r => ['Accepted', 'Submitted', 'Delivered', 'Success'].includes(r.status)).length;
  const failed = processed.filter(r => r.status === 'Failed').length;
  const unknown = processed.filter(r => r.status === 'Unknown').length;
  const cancelled = processed.filter(r => r.status === 'Cancelled').length;

  job.processedCount = processed.filter(r => r.status !== 'Pending' && r.status !== 'Queued').length;
  job.successCount = success;
  job.failedCount = failed;
  job.unknownCount = unknown;
  job.completedAt = new Date();

  if (await refreshCancellation(job)) {
    job.status = success + unknown + failed > 0 ? 'Partially Cancelled' : 'Cancelled';
  } else if (failed > 0 && success === 0) {
    job.status = 'Failed';
  } else {
    job.status = 'Completed';
  }
  await job.save();
  return job;
}

async function processEmailJob(jobId) {
  if (activeJobs.has(String(jobId))) return;
  activeJobs.add(String(jobId));
  try {
    let job = await SendingJob.findById(jobId);
    if (!job || ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'].includes(job.status)) return;
    if (job.cancellationRequested) {
      job.status = 'Cancelled';
      job.cancelledAt = new Date();
      for (const recipient of job.recipients) {
        recipient.status = 'Cancelled';
      }
      await job.save();
      return;
    }

    job.status = 'Processing';
    job.startedAt = job.startedAt || new Date();
    await job.save();

    const providerDoc = await EmailProvider.findOne({ userId: job.userId });
    if (!providerDoc) {
      job.status = 'Failed';
      job.error = 'No email provider configured';
      for (const recipient of job.recipients) recipient.status = 'Failed';
      await job.save();
      return;
    }

    for (const recipient of job.recipients) {
      job = await SendingJob.findById(jobId);
      if (await refreshCancellation(job)) break;
      recipient.status = 'Processing';
      recipient.attempts = (recipient.attempts || 0) + 1;
      await job.save();

      const recipientName = recipient.recipient.split('@')[0] || recipient.recipient;
      const renderedPayload = {
        subject: placeholderService.render(job.payload.subject || '', { email: recipient.recipient, recipientName }, { sanitize: true, logWarnings: false }),
        body: placeholderService.render(job.payload.body || '', { email: recipient.recipient, recipientName }, { sanitize: false, logWarnings: false }),
        bodyPlainText: placeholderService.render(job.payload.bodyPlainText || '', { email: recipient.recipient, recipientName }, { sanitize: true, logWarnings: false }),
      };
      try {
        const result = await sendEmailWithProvider({
          providerDoc,
          to: [recipient.recipient],
          bcc: [],
          subject: renderedPayload.subject,
          body: renderedPayload.body,
          bodyPlainText: renderedPayload.bodyPlainText,
          ctaText: job.payload.ctaText,
          ctaLink: job.payload.ctaLink,
          replyTo: job.payload.replyTo,
          fromName: job.payload.fromName,
          fromEmail: job.payload.fromEmail,
          attachments: job.payload.attachments || [],
        });

        recipient.status = result.success ? 'Accepted' : 'Failed';
        recipient.error = result.success ? null : (result.error || 'SMTP send failed');
        recipient.processedAt = new Date();
        await job.save();

        await EmailLog.create({
          userId: job.userId,
          to: [recipient.recipient],
          bcc: [],
          subject: renderedPayload.subject,
          body: renderedPayload.body,
          bodyPlainText: renderedPayload.bodyPlainText,
          attachments: (job.payload.attachments || []).map(a => a.path).filter(Boolean),
          replyTo: job.payload.replyTo,
          fromName: job.payload.fromName,
          fromEmail: job.payload.fromEmail,
          provider: providerDoc.provider,
          smtpUsed: result.smtpUsed || null,
          status: result.success ? 'Success' : 'Failed',
          error: recipient.error,
          sentAt: new Date(),
        });
      } catch (error) {
        recipient.status = 'Unknown';
        recipient.error = error.message;
        recipient.processedAt = new Date();
        await job.save();
      }
    }

    job = await SendingJob.findById(jobId);
    for (const recipient of job.recipients) {
      if (recipient.status === 'Pending' || recipient.status === 'Queued') recipient.status = 'Cancelled';
    }
    if (job.cancellationRequested) job.cancelledAt = new Date();
    await job.save();
    await finalizeJob(job);
  } finally {
    activeJobs.delete(String(jobId));
  }
}

async function processSmsJob(jobId) {
  if (activeJobs.has(String(jobId))) return;
  activeJobs.add(String(jobId));
  try {
    let job = await SendingJob.findById(jobId);
    if (!job || ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'].includes(job.status)) return;
    if (job.cancellationRequested) {
      job.status = 'Cancelled';
      job.cancelledAt = new Date();
      for (const recipient of job.recipients) {
        recipient.status = 'Cancelled';
      }
      await job.save();
      return;
    }

    job.status = 'Processing';
    job.startedAt = job.startedAt || new Date();
    await job.save();

    const providerDoc = await SmsProvider.findOne({ userId: job.userId });
    if (!providerDoc || !providerDoc.enabled) {
      job.status = 'Failed';
      job.error = 'SMS provider not configured or disabled';
      for (const recipient of job.recipients) recipient.status = 'Failed';
      await job.save();
      return;
    }

    for (const recipient of job.recipients) {
      job = await SendingJob.findById(jobId);
      if (await refreshCancellation(job)) break;
      recipient.status = 'Processing';
      recipient.attempts = (recipient.attempts || 0) + 1;
      await job.save();

      try {
        const renderedMessage = smsPlaceholderService.render(job.payload.message, { recipientNumber: recipient.recipient }, { timezone: 'UTC' });
        const result = await sendSmsWithProvider({
          providerDoc,
          to: [recipient.recipient],
          message: renderedMessage,
          userId: job.userId,
        });
        const item = result.results && result.results[0];
        recipient.status = item && item.success ? 'Submitted' : 'Failed';
        recipient.providerMessageId = item && item.id ? String(item.id) : undefined;
        recipient.error = item && item.error ? item.error : (result.error || null);
        recipient.processedAt = new Date();
        await job.save();
      } catch (error) {
        recipient.status = 'Unknown';
        recipient.error = error.message;
        recipient.processedAt = new Date();
        await job.save();
      }
    }

    job = await SendingJob.findById(jobId);
    for (const recipient of job.recipients) {
      if (recipient.status === 'Pending' || recipient.status === 'Queued') recipient.status = 'Cancelled';
    }
    if (job.cancellationRequested) job.cancelledAt = new Date();
    await job.save();
    await finalizeJob(job);
  } finally {
    activeJobs.delete(String(jobId));
  }
}

async function startSendingJob(jobId) {
  const job = await SendingJob.findById(jobId).select('channel');
  if (!job) return;
  setImmediate(() => {
    if (job.channel === 'email') processEmailJob(jobId).catch(console.error);
    else processSmsJob(jobId).catch(console.error);
  });
}

async function recoverQueuedJobs() {
  const jobs = await SendingJob.find({
    status: { $in: ['Pending', 'Queued', 'Processing', 'Cancellation Requested'] },
  }).select('_id');
  for (const job of jobs) await startSendingJob(job._id);
}

module.exports = { processEmailJob, processSmsJob, startSendingJob, recoverQueuedJobs };
