const SendingJob = require('../models/SendingJob.js');
const EmailProvider = require('../models/EmailProvider.js');
const SmsProvider = require('../models/SmsProvider.js');
const EmailLog = require('../models/EmailLog.js');
const SmsLog = require('../models/SmsLog.js');
const SorterLicense = require('../models/SorterLicense.js');
const { sendEmailWithProvider } = require('../utils/emailSenders.js');
const { sendSmsWithProvider, normalizePhone } = require('../utils/smsProviders.js');
const { normalizeSmtpConfig } = require('../utils/smtpConfiguration.js');
const placeholderService = require('./placeholderService.js');
const smsPlaceholderService = require('./smsPlaceholderService.js');
const { SENDER_PRODUCT_ID } = require('./sorterLicensing.js');
const { findActiveGlobalLicense } = require('./globalLicensing.js');

const activeJobs = new Set();
const activeJobRuns = new Map();
const jobControls = new Map();
let activeWorkerCount = 0;
const globalWorkerWaiters = [];
let sendingIo = null;
const finalRecipientStatuses = new Set([
  'Accepted', 'Submitted', 'Delivered', 'Success', 'Failed', 'Unknown', 'Uncertain', 'Cancelled',
]);

function isFinalRecipientStatus(status) {
  return finalRecipientStatuses.has(status);
}

function setSendingJobIo(io) {
  sendingIo = io;
}

function getJobProgress(job) {
  const successfulStatuses = job.channel === 'email'
    ? ['Accepted', 'Success']
    : ['Submitted', 'Delivered', 'Success'];
  const uniqueRecipients = new Map(
    (job.recipients || []).map(recipient => [String(recipient.recipient || '').toLowerCase(), recipient])
  );
  const recipients = [...uniqueRecipients.values()];
  const successful = recipients.filter(recipient => successfulStatuses.includes(recipient.status)).length;
  const failed = recipients.filter(recipient => recipient.status === 'Failed').length;
  const pending = recipients.filter(recipient => ['Pending', 'Queued'].includes(recipient.status)).length;
  const processing = recipients.filter(recipient => recipient.status === 'Processing').length;
  const retrying = recipients.filter(recipient => recipient.status === 'Retrying').length;
  const deferred = recipients.filter(recipient => recipient.status === 'Deferred').length;
  const uncertain = recipients.filter(recipient => ['Unknown', 'Uncertain'].includes(recipient.status)).length;
  const cancelled = recipients.filter(recipient => recipient.status === 'Cancelled').length;
  return {
    total: recipients.length,
    successful,
    failed,
    remaining: pending + processing + retrying + deferred,
    pending,
    processing,
    retrying,
    deferred,
    uncertain,
    cancelled,
  };
}

function emitJobProgress(job, eventType, recipient, extra = {}) {
  if (!sendingIo || !job) return;
  const channelPrefix = job.channel === 'email' ? 'email' : 'sms';
  const progress = getJobProgress(job);
  const workers = job.workers || [];
  const data = {
    jobId: String(job._id),
    ...progress,
    configuredThreads: job.configuredThreads || 1,
    activeThreads: workers.filter(worker => ['Active', 'Processing'].includes(worker.status)).length,
    currentConnections: job.currentConnections || 0,
    maxConcurrentConnections: job.maxConcurrentConnections || 1,
    workers: workers.map(worker => ({
      workerId: worker.workerId,
      status: worker.status,
      recipient: worker.recipient || null,
      processedCount: worker.processedCount || 0,
      error: worker.error || null,
    })),
    averageProcessingMs: job.averageProcessingMs || 0,
    totalProcessingMs: job.totalProcessingMs || 0,
    totalProcessed: job.processedCount || 0,
    startedAt: job.startedAt || job.createdAt || null,
    lastSubmissionAt: job.lastSubmissionAt || null,
    retryCount: job.retryCount || 0,
    operationState: job.operationState || (job.status === 'Paused' ? 'Paused' : job.status === 'Processing' ? 'Sending' : job.status),
    smtpSendMsTotal: job.smtpSendMsTotal || 0,
    queueWaitMs: job.queueWaitMs || 0,
    ...extra,
  };

  if (eventType === 'start') {
    data.recipients = (job.recipients || []).map(item => ({
      recipient: item.recipient,
      email: job.channel === 'email' ? item.recipient : undefined,
      status: item.status,
      error: item.error || null,
    }));
  }

  if (recipient) {
    const successStatuses = job.channel === 'email'
      ? ['Accepted', 'Success']
      : ['Submitted', 'Delivered', 'Success'];
    data.last = {
      recipient: recipient.recipient,
      email: job.channel === 'email' ? recipient.recipient : undefined,
      status: recipient.status,
      success: successStatuses.includes(recipient.status)
        ? true
        : recipient.status === 'Failed'
          ? false
          : undefined,
      error: recipient.error || null,
      sentAt: recipient.processedAt || new Date().toISOString(),
      ...extra.last,
    };
  }

  sendingIo.to(String(job.userId)).emit(`${channelPrefix}-send-${eventType}`, data);
}

async function refreshCancellation(job) {
  const latest = await SendingJob.findById(job._id).select('cancellationRequested status');
  return !!(latest && latest.cancellationRequested);
}

function getControlState(jobId, job) {
  const key = String(jobId);
  let control = jobControls.get(key);
  if (!control) {
    control = {
      paused: Boolean(job?.pauseRequested),
      cancelled: Boolean(job?.cancellationRequested),
      resuming: false,
      inFlight: 0,
      activeSubmissions: 0,
      finalizingSubmissions: 0,
      idleWaiters: new Set(),
      resumeWaiters: new Set(),
    };
    jobControls.set(key, control);
  }
  return control;
}

function wakeControlWaiters(control) {
  for (const resolve of control.resumeWaiters) resolve();
  control.resumeWaiters.clear();
}

function beginTrackedOperation(control) {
  control.inFlight += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    control.inFlight = Math.max(0, control.inFlight - 1);
  };
}

function whenControlIdle(control) {
  if (control.activeSubmissions + control.finalizingSubmissions === 0) return Promise.resolve();
  return new Promise(resolve => control.idleWaiters.add(resolve));
}

function markSubmissionStarted(control) {
  control.activeSubmissions += 1;
}

function markSubmissionFinished(control) {
  if (control.activeSubmissions > 0) {
    control.activeSubmissions -= 1;
  }
}

function markSubmissionOutcomePending(control) {
  if (control.activeSubmissions === 0 && control.finalizingSubmissions === 0) {
    control.finalizingSubmissions = 1;
  }
}

function markSubmissionOutcomePersisted(control) {
  control.finalizingSubmissions = Math.max(0, control.finalizingSubmissions - 1);
  if (control.activeSubmissions + control.finalizingSubmissions === 0) {
    for (const resolve of control.idleWaiters) resolve();
    control.idleWaiters.clear();
  }
}

function createSubmissionTracker(control) {
  let active = false;
  let finalizing = false;
  let hasSubmission = false;
  return {
    started() {
      if (active) return;
      active = true;
      hasSubmission = true;
      markSubmissionStarted(control);
    },
    finished() {
      if (!active) return;
      active = false;
      finalizing = true;
      markSubmissionFinished(control);
    },
    outcomePending() {
      if (!hasSubmission || finalizing) return;
      finalizing = true;
      markSubmissionOutcomePending(control);
    },
    outcomePersisted() {
      if (!finalizing) return;
      finalizing = false;
      markSubmissionOutcomePersisted(control);
    },
  };
}
function createSendingControl(control) {
  return {
    isPaused: () => control.paused,
    onRunnable: () => transitionResumingJob(control.jobId, control),
    throwIfCancelled: () => {
      if (control.cancelled) {
        const error = new Error('Sending was cancelled');
        error.code = 'SENDING_CANCELLED';
        throw error;
      }
    },
  };
}

async function transitionResumingJob(jobId, control) {
  if (!control.resuming || control.paused || control.cancelled) return;
  control.resuming = false;
  const resumedJob = await SendingJob.findOneAndUpdate(
    { _id: jobId, operationState: 'Resuming', cancellationRequested: false, pauseRequested: false },
    { $set: { status: 'Processing', operationState: 'Sending' } },
    { new: true },
  );
  if (resumedJob) emitJobProgress(resumedJob, 'progress');
}

async function waitForJobRunnable(jobId, control, workerId) {
  let markedWaiting = false;
  while (control.paused && !control.cancelled) {
    if (!markedWaiting) {
      await updateWorkerState(jobId, workerId, { status: 'Waiting' });
      markedWaiting = true;
    }
    await new Promise(resolve => {
      control.resumeWaiters.add(resolve);
      if (!control.paused || control.cancelled) {
        control.resumeWaiters.delete(resolve);
        resolve();
      }
    });
  }
  if (markedWaiting && !control.cancelled) await transitionResumingJob(jobId, control);
  return !control.cancelled;
}

async function waitForControlResume(control) {
  while (control.paused && !control.cancelled) {
    await new Promise(resolve => {
      control.resumeWaiters.add(resolve);
      if (!control.paused || control.cancelled) {
        control.resumeWaiters.delete(resolve);
        resolve();
      }
    });
  }
}

async function waitWithSendingControl(durationMs, control) {
  let remainingMs = Math.max(0, durationMs);
  while (remainingMs > 0) {
    while (control.paused && !control.cancelled) {
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (control.cancelled) return false;
    const startedAt = Date.now();
    await new Promise(resolve => setTimeout(resolve, Math.min(100, remainingMs)));
    if (!control.paused) remainingMs = Math.max(0, remainingMs - (Date.now() - startedAt));
  }
  return !control.cancelled;
}

async function acquireGlobalWorker(control) {
  while (control.paused && !control.cancelled) {
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  while (activeWorkerCount >= 30) {
    if (control.cancelled) return null;
    await new Promise(resolve => globalWorkerWaiters.push(resolve));
    if (activeWorkerCount >= 30) await new Promise(resolve => setTimeout(resolve, 100));
    while (control.paused && !control.cancelled) {
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  if (control.cancelled) return null;
  activeWorkerCount += 1;
  return () => {
    activeWorkerCount = Math.max(0, activeWorkerCount - 1);
    const waiter = globalWorkerWaiters.shift();
    if (waiter) waiter();
  };
}

async function updateRecipient(jobId, recipientAddress, { set = {}, inc = {}, push = {}, jobInc = {}, allowedStatuses, jobConditions = {} } = {}) {
  const filter = { _id: jobId, 'recipients.recipient': recipientAddress, ...jobConditions };
  const recipientFilter = { 'recipient.recipient': recipientAddress };
  if (Array.isArray(allowedStatuses) && allowedStatuses.length > 0) {
    filter.recipients = { $elemMatch: { recipient: recipientAddress, status: { $in: allowedStatuses } } };
    recipientFilter['recipient.status'] = { $in: allowedStatuses };
  }
  const update = {};
  const setFields = Object.fromEntries(Object.entries(set).map(([field, value]) => [`recipients.$[recipient].${field}`, value]));
  const incFields = Object.fromEntries(Object.entries(inc).map(([field, value]) => [`recipients.$[recipient].${field}`, value]));
  const pushFields = Object.fromEntries(Object.entries(push).map(([field, value]) => [`recipients.$[recipient].${field}`, value]));
  if (Object.keys(setFields).length) update.$set = setFields;
  const rootIncFields = Object.fromEntries(Object.entries(jobInc).map(([field, value]) => [field, value]));
  const allIncFields = { ...incFields, ...rootIncFields };
  if (Object.keys(allIncFields).length) update.$inc = allIncFields;
  if (Object.keys(pushFields).length) update.$push = pushFields;
  const result = await SendingJob.updateOne({ ...filter }, update, { arrayFilters: [recipientFilter] });
  if (result.modifiedCount !== 1) return null;
  return SendingJob.findById(jobId);
}

async function updateWorkerState(jobId, workerId, updates) {
  const fields = Object.fromEntries(Object.entries(updates).map(([field, value]) => [`workers.$[worker].${field}`, value]));
  fields['workers.$[worker].updatedAt'] = new Date();
  await SendingJob.updateOne({ _id: jobId, 'workers.workerId': workerId }, {
    $set: fields,
  }, {
    arrayFilters: [{ 'worker.workerId': workerId }],
  });
  let job = await SendingJob.findById(jobId);
  if (!job) return null;
  job.activeThreads = (job.workers || []).filter(worker => ['Active', 'Processing'].includes(worker.status)).length;
  return job;
}

function updateAdaptiveConcurrency(shared, succeeded) {
  if (!shared.autoAdjustThreads) return;
  if (succeeded) {
    shared.stableSuccesses += 1;
    if (shared.stableSuccesses >= 10 && shared.activeWorkerLimit < shared.configuredThreads) {
      shared.activeWorkerLimit += 1;
      shared.stableSuccesses = 0;
    }
    return;
  }
  shared.stableSuccesses = 0;
  shared.activeWorkerLimit = Math.max(1, shared.activeWorkerLimit - 1);
}

async function finalizeJob(job) {
  const processed = job.recipients || [];
  const success = processed.filter(r => ['Accepted', 'Submitted', 'Delivered', 'Success'].includes(r.status)).length;
  const failed = processed.filter(r => r.status === 'Failed').length;
  const unknown = processed.filter(r => ['Unknown', 'Uncertain'].includes(r.status)).length;
  const cancelled = processed.filter(r => r.status === 'Cancelled').length;

  job.processedCount = processed.filter(r => r.status !== 'Pending' && r.status !== 'Queued').length;
  job.deferredCount = processed.filter(r => r.status === 'Deferred').length;
  job.retryCount = processed.reduce((total, recipient) => total + Math.max(0, (recipient.attempts || 0) - 1), 0);
  job.successCount = success;
  job.failedCount = failed;
  job.unknownCount = unknown;
  job.averageProcessingMs = job.processedCount > 0
    ? Math.round((job.totalProcessingMs || 0) / job.processedCount)
    : 0;
  job.completedAt = new Date();

  if (await refreshCancellation(job)) {
    job.status = success + unknown + failed > 0 ? 'Partially Cancelled' : 'Cancelled';
    job.operationState = 'Cancelled';
  } else if (failed > 0 && success === 0) {
    job.status = 'Failed';
    job.operationState = 'Failed';
  } else {
    job.status = 'Completed';
    job.operationState = 'Completed';
  }
  await job.save();
  return job;
}

async function processEmailJob(jobId) {
  if (activeJobs.has(String(jobId))) return;
  activeJobs.add(String(jobId));
  const workerIds = [];
  try {
    let job = await SendingJob.findById(jobId);
    if (!job || ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'].includes(job.status)) return;
    const control = getControlState(jobId, job);
    control.jobId = jobId;
    await waitForControlResume(control);
    job = await SendingJob.findById(jobId);
    if (!job || ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'].includes(job.status)) return;
    if (control.cancelled || job.cancellationRequested) {
      job.status = 'Cancelled';
      job.cancelledAt = new Date();
      for (const recipient of job.recipients) {
        if (recipient.status === 'Processing') {
          recipient.status = 'Unknown';
          recipient.error = 'Sending was interrupted before its outcome could be confirmed.';
          recipient.processedAt = new Date();
        } else if (['Pending', 'Queued', 'Retrying', 'Deferred'].includes(recipient.status)) {
          recipient.status = 'Cancelled';
          recipient.processedAt = new Date();
        }
      }
      await job.save();
      job = await finalizeJob(job);
      emitJobProgress(job, 'start');
      emitJobProgress(job, 'cancelled');
      return;
    }

    const providerDoc = await EmailProvider.findOne({ userId: job.userId });
    const firstEnabledSmtp = providerDoc?.provider === 'smtp'
      ? (Array.isArray(providerDoc.smtp)
        ? providerDoc.smtp.find(config => config.enabled !== false)
        : providerDoc.smtp)
      : null;
    const smtpConfig = normalizeSmtpConfig(
      job.smtpSettingsSnapshot?.provider === 'smtp' && job.smtpSettingsSnapshot?.smtp
        ? job.smtpSettingsSnapshot.smtp
        : firstEnabledSmtp || {}
    );
    const configuredThreads = smtpConfig.multithreadingEnabled ? smtpConfig.threadCount : 1;
    const maxConnections = smtpConfig.maxConcurrentConnections;
    const jobContext = { userId: job.userId, payload: job.payload };

    job.status = 'Processing';
    job.operationState = 'Sending';
    job.startedAt = job.startedAt || new Date();
    job.queueWaitMs = Math.max(0, job.startedAt.getTime() - job.createdAt.getTime());
    job.configuredThreads = configuredThreads;
    job.maxConcurrentConnections = maxConnections;
    job.activeThreads = 0;
    job.workers = Array.from({ length: configuredThreads }, (_, index) => ({
      workerId: `${process.pid}-${jobId}-${index + 1}`,
      status: 'Idle',
      processedCount: 0,
      updatedAt: new Date(),
    }));
    workerIds.push(...job.workers.map(worker => worker.workerId));
    await job.save();
    emitJobProgress(job, 'start');

    if (!providerDoc) {
      job.error = 'No email provider configured';
      for (const recipient of job.recipients) {
        if (isFinalRecipientStatus(recipient.status)) continue;
        recipient.status = 'Failed';
        recipient.error = job.error;
        recipient.processedAt = new Date();
        await job.save();
        emitJobProgress(job, 'progress', recipient);
      }
      await finalizeJob(job);
      emitJobProgress(job, 'complete');
      return;
    }

    const sendingControl = createSendingControl(control);
    const shared = {
      nextRecipientIndex: 0,
      configuredThreads,
      activeWorkerLimit: configuredThreads,
      stableSuccesses: 0,
      autoAdjustThreads: smtpConfig.autoAdjustThreads && configuredThreads > 1,
      currentConnections: 0,
      accountConnections: new Map(),
      lastSubmissionAt: job.lastSubmissionAt || null,
    };
    const initialRecipients = job.recipients.map(recipient => ({
      recipient: recipient.recipient,
      attempts: recipient.attempts || 0,
      status: recipient.status,
    }));

    let pendingRuntimeMetrics = {};
    let runtimeMetricsTimer = null;
    let runtimeMetricsPromise = Promise.resolve();
    const flushRuntimeMetrics = () => {
      if (runtimeMetricsTimer) {
        clearTimeout(runtimeMetricsTimer);
        runtimeMetricsTimer = null;
      }
      if (Object.keys(pendingRuntimeMetrics).length > 0) {
        const updates = pendingRuntimeMetrics;
        pendingRuntimeMetrics = {};
        runtimeMetricsPromise = runtimeMetricsPromise.then(async () => {
          await SendingJob.updateOne({ _id: jobId }, { $set: updates });
          const currentJob = await SendingJob.findById(jobId);
          if (currentJob) emitJobProgress(currentJob, 'progress');
        }).catch(error => {
          console.error(`[Email Job] Failed to flush runtime metrics for ${jobId}:`, error.message);
        });
      }
      return runtimeMetricsPromise;
    };

    const publishWorkerState = async (workerId, status, recipient, extra = {}) => {
      const currentJob = await updateWorkerState(jobId, workerId, {
        status,
        recipient: recipient?.recipient || null,
        error: extra.error || null,
      });
      if (currentJob) emitJobProgress(currentJob, 'progress', recipient, extra);
    };

    const publishRuntimeMetrics = (updates) => {
      Object.assign(pendingRuntimeMetrics, updates);
      if (!runtimeMetricsTimer) {
        runtimeMetricsTimer = setTimeout(flushRuntimeMetrics, 250);
        runtimeMetricsTimer.unref?.();
      }
    };

    const runWorker = async (workerIndex) => {
      const workerId = workerIds[workerIndex];
      let workerProcessedCount = 0;
      const releaseGlobalWorker = await acquireGlobalWorker(control);
      if (!releaseGlobalWorker) {
        await publishWorkerState(workerId, 'Stopped');
        return;
      }

      try {
        await publishWorkerState(workerId, 'Active');
        while (shared.nextRecipientIndex < initialRecipients.length) {
          if (!await waitForJobRunnable(jobId, control, workerId)) break;
          if (workerIndex >= shared.activeWorkerLimit) {
            await publishWorkerState(workerId, 'Waiting');
            await new Promise(resolve => setTimeout(resolve, 200));
            continue;
          }

          const recipientIndex = shared.nextRecipientIndex++;
          const recipient = initialRecipients[recipientIndex];
          if (!recipient || isFinalRecipientStatus(recipient.status)) continue;
          if (recipient.status === 'Processing') {
            const uncertainJob = await updateRecipient(jobId, recipient.recipient, {
              set: {
                status: 'Uncertain',
                error: 'Sending was interrupted before its outcome could be confirmed.',
                processedAt: new Date(),
              },
              allowedStatuses: ['Processing'],
            });
            if (uncertainJob) emitJobProgress(uncertainJob, 'progress', recipient);
            continue;
          }

          let attempt = recipient.attempts;
          let completed = false;
          while (!completed) {
            if (!await waitForJobRunnable(jobId, control, workerId)) {
              const cancelledJob = await updateRecipient(jobId, recipient.recipient, {
                set: { status: 'Cancelled', error: 'Sending was cancelled before this recipient was submitted.', processedAt: new Date() },
                allowedStatuses: ['Pending', 'Queued', 'Retrying', 'Deferred'],
              });
              if (cancelledJob) emitJobProgress(cancelledJob, 'progress', recipient);
              completed = true;
              break;
            }

            const releaseTrackedOperation = beginTrackedOperation(control);
            let retryDelayMs = 0;
            let processingRecipient;
            let renderedPayload;
            let result;
            let outcomeStatus;
            let outcome;
            let updatedJob;
            let finishedAt;
            let errorMessage;
            const submissionTracker = createSubmissionTracker(control);
            try {
              const attemptStartedAt = new Date();
              const processingJob = await updateRecipient(jobId, recipient.recipient, {
                set: {
                  status: 'Processing',
                  error: null,
                  workerId,
                  nextAttemptAt: null,
                },
                inc: { attempts: 1 },
                allowedStatuses: ['Pending', 'Queued', 'Retrying', 'Deferred'],
                jobConditions: { pauseRequested: false, cancellationRequested: false },
              });
              if (!processingJob) {
                shared.nextRecipientIndex = Math.min(shared.nextRecipientIndex, recipientIndex);
                completed = !control.paused && !control.cancelled;
                continue;
              }

              processingRecipient = processingJob.recipients.find(item => item.recipient === recipient.recipient);
              attempt = processingRecipient.attempts;
              await publishWorkerState(workerId, 'Processing', processingRecipient);
              emitJobProgress(processingJob, 'progress', processingRecipient);

              const recipientName = recipient.recipient.split('@')[0] || recipient.recipient;
              renderedPayload = {
                subject: placeholderService.render(jobContext.payload.subject || '', { email: recipient.recipient, recipientName }, { sanitize: true, logWarnings: false }),
                body: placeholderService.render(jobContext.payload.body || '', { email: recipient.recipient, recipientName }, { sanitize: false, logWarnings: false }),
                bodyPlainText: placeholderService.render(jobContext.payload.bodyPlainText || '', { email: recipient.recipient, recipientName }, { sanitize: true, logWarnings: false }),
              };
              const elapsedStartedAt = Date.now();
              const isSmtpProvider = providerDoc.provider === 'smtp';
              if (!isSmtpProvider) submissionTracker.started();
              try {
                result = await sendEmailWithProvider({
                  providerDoc,
                  to: [recipient.recipient],
                  bcc: [],
                  subject: renderedPayload.subject,
                  body: renderedPayload.body,
                  bodyPlainText: renderedPayload.bodyPlainText,
                  ctaText: jobContext.payload.ctaText,
                  ctaLink: jobContext.payload.ctaLink,
                  replyTo: jobContext.payload.replyTo,
                  fromName: jobContext.payload.fromName,
                  fromEmail: jobContext.payload.fromEmail,
                  attachments: jobContext.payload.attachments || [],
                  workerId,
                  sendingControl,
                  onConnectionChange: (count, accountKey) => {
                    shared.accountConnections.set(accountKey, count);
                    shared.currentConnections = [...shared.accountConnections.values()].reduce((total, current) => total + current, 0);
                    publishRuntimeMetrics({
                      currentConnections: shared.currentConnections,
                      ...(shared.lastSubmissionAt ? { lastSubmissionAt: shared.lastSubmissionAt } : {}),
                    });
                  },
                  onSubmissionReserved: (submittedAt) => {
                    shared.lastSubmissionAt = submittedAt;
                    publishRuntimeMetrics({ lastSubmissionAt: submittedAt });
                  },
                  onSubmissionStarted: submissionTracker.started,
                  onSubmissionFinished: submissionTracker.finished,
                });
              } finally {
                if (!isSmtpProvider) submissionTracker.finished();
              }
              submissionTracker.outcomePending();
              const processingMs = Date.now() - elapsedStartedAt;

              errorMessage = result.success ? null : (result.error || 'SMTP send failed');
              if (result.success) {
                outcomeStatus = 'Accepted';
                outcome = 'Accepted';
                updateAdaptiveConcurrency(shared, true);
              } else if (result.errorCode === 'SENDING_CANCELLED') {
                outcomeStatus = 'Cancelled';
                outcome = 'Uncertain';
              } else if (result.uncertain) {
                outcomeStatus = 'Uncertain';
                outcome = 'Uncertain';
                updateAdaptiveConcurrency(shared, false);
              } else if (result.temporary && smtpConfig.retryEnabled && attempt <= smtpConfig.maxRetryAttempts) {
                retryDelayMs = result.retryAfterMs ?? Math.min(300000, 1000 * (2 ** (attempt - 1)));
                outcomeStatus = result.retryAfterMs ? 'Deferred' : 'Retrying';
                outcome = 'Temporary Failure';
                updateAdaptiveConcurrency(shared, false);
              } else {
                outcomeStatus = 'Failed';
                outcome = 'Permanent Failure';
              }

              finishedAt = new Date();
              updatedJob = await updateRecipient(jobId, recipient.recipient, {
                set: {
                  status: outcomeStatus,
                  error: errorMessage,
                  smtpResponseCode: result.responseCode || null,
                  processedAt: ['Accepted', 'Failed', 'Unknown', 'Uncertain', 'Cancelled'].includes(outcomeStatus) ? finishedAt : null,
                  nextAttemptAt: retryDelayMs ? new Date(Date.now() + retryDelayMs) : null,
                },
                push: {
                  attemptHistory: {
                    attemptedAt: attemptStartedAt,
                    workerId,
                    smtpName: result.smtpUsed || null,
                    responseCode: result.responseCode || null,
                    error: errorMessage,
                    outcome,
                  },
                },
                jobInc: {
                  totalProcessingMs: processingMs,
                  smtpSendMsTotal: Number(result.smtpSendMs) || 0,
                  ...(retryDelayMs === 0 && ['Accepted', 'Failed', 'Unknown', 'Uncertain', 'Cancelled'].includes(outcomeStatus)
                    ? { processedCount: 1 }
                    : {}),
                },
                allowedStatuses: ['Processing'],
              });
              submissionTracker.outcomePersisted();
            } finally {
              submissionTracker.finished();
              submissionTracker.outcomePersisted();
              releaseTrackedOperation();
            }
            if (!processingRecipient) continue;

            if (retryDelayMs > 0) {
              await SendingJob.updateOne({ _id: jobId }, { $inc: { retryCount: 1, deferredCount: result.retryAfterMs ? 1 : 0 } });
              if (updatedJob) {
                const updatedRecipient = updatedJob.recipients.find(item => item.recipient === recipient.recipient);
                await publishWorkerState(workerId, 'Retrying', updatedRecipient);
                emitJobProgress(updatedJob, 'progress', updatedRecipient);
              }
              const resumed = await waitWithSendingControl(retryDelayMs, control);
              if (!resumed) {
                const cancelledJob = await updateRecipient(jobId, recipient.recipient, {
                  set: { status: 'Cancelled', error: 'Sending was cancelled while waiting to retry.', processedAt: new Date(), nextAttemptAt: null },
                  allowedStatuses: ['Retrying', 'Deferred'],
                });
                if (cancelledJob) emitJobProgress(cancelledJob, 'progress', cancelledJob.recipients.find(item => item.recipient === recipient.recipient));
                completed = true;
              }
            } else {
              completed = true;
              if (updatedJob) {
                const updatedRecipient = updatedJob.recipients.find(item => item.recipient === recipient.recipient);
                await publishWorkerState(workerId, outcomeStatus === 'Accepted' ? 'Active' : outcomeStatus === 'Uncertain' || outcomeStatus === 'Cancelled' ? 'Stopped' : outcomeStatus === 'Failed' ? 'Failed' : 'Active', updatedRecipient, {
                  last: { smtpUsed: result.smtpUsed || null, subject: renderedPayload.subject },
                });
                try {
                  await EmailLog.create({
                    userId: jobContext.userId,
                    to: [recipient.recipient],
                    bcc: [],
                    subject: renderedPayload.subject,
                    body: renderedPayload.body,
                    bodyPlainText: renderedPayload.bodyPlainText,
                    attachments: (jobContext.payload.attachments || []).map(a => a.path).filter(Boolean),
                    replyTo: jobContext.payload.replyTo,
                    fromName: jobContext.payload.fromName,
                    fromEmail: jobContext.payload.fromEmail,
                    provider: providerDoc.provider,
                    smtpUsed: result.smtpUsed || null,
                    status: outcomeStatus === 'Accepted' ? 'Success' : outcomeStatus,
                    error: errorMessage,
                    sentAt: finishedAt,
                  });
                } catch (logError) {
                  console.error(`[Email Job] Failed to save activity log for ${recipient.recipient}:`, logError.message);
                }
              }
            }
          }

          const finishedWorker = await updateWorkerState(jobId, workerId, {
            status: control.cancelled ? 'Stopped' : 'Active',
            recipient: null,
            processedCount: ++workerProcessedCount,
            error: null,
          });
          if (finishedWorker) emitJobProgress(finishedWorker, 'progress');
        }
        await publishWorkerState(workerId, control.cancelled ? 'Stopped' : 'Completed');
      } catch (workerError) {
        console.error(`[Email Job] Worker ${workerId} failed:`, workerError.message);
        await publishWorkerState(workerId, 'Failed', null, { error: workerError.message });
      } finally {
        releaseGlobalWorker();
      }
    };

    await Promise.all(Array.from({ length: configuredThreads }, (_, index) => runWorker(index)));
    await flushRuntimeMetrics();
    job = await SendingJob.findById(jobId);
    if (!job) return;
    if (job.cancellationRequested) {
      job.cancelledAt = new Date();
      for (const recipient of job.recipients) {
        if (['Pending', 'Queued', 'Retrying', 'Deferred'].includes(recipient.status)) {
          recipient.status = 'Cancelled';
          recipient.processedAt = new Date();
        } else if (recipient.status === 'Processing') {
          recipient.status = 'Uncertain';
          recipient.error = 'Sending was interrupted before its outcome could be confirmed.';
          recipient.processedAt = new Date();
        }
      }
    } else {
      for (const recipient of job.recipients) {
        if (['Pending', 'Queued', 'Retrying', 'Deferred'].includes(recipient.status)) {
          recipient.status = 'Failed';
          recipient.error = 'The worker exited before this recipient could be completed.';
          recipient.processedAt = new Date();
        } else if (recipient.status === 'Processing') {
          recipient.status = 'Uncertain';
          recipient.error = 'Sending was interrupted before its outcome could be confirmed.';
          recipient.processedAt = new Date();
        }
      }
    }
    job.activeThreads = 0;
    job.currentConnections = 0;
    job.averageProcessingMs = job.processedCount > 0 ? Math.round((job.totalProcessingMs || 0) / job.processedCount) : 0;
    await job.save();
    job = await finalizeJob(job);
    emitJobProgress(job, job.status === 'Cancelled' || job.status === 'Partially Cancelled' ? 'cancelled' : 'complete');
  } finally {
    activeJobs.delete(String(jobId));
    jobControls.delete(String(jobId));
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
        if (recipient.status === 'Processing') {
          recipient.status = 'Unknown';
          recipient.error = 'Sending was interrupted before its outcome could be confirmed.';
          recipient.processedAt = new Date();
        } else if (recipient.status === 'Pending' || recipient.status === 'Queued') {
          recipient.status = 'Cancelled';
          recipient.processedAt = new Date();
        }
      }
      await job.save();
      job = await finalizeJob(job);
      emitJobProgress(job, 'start');
      emitJobProgress(job, 'cancelled');
      return;
    }

    job.status = 'Processing';
    job.startedAt = job.startedAt || new Date();
    await job.save();
    emitJobProgress(job, 'start');

    const providerDoc = await SmsProvider.findOne({ userId: job.userId });
    if (!providerDoc || !providerDoc.enabled) {
      job.error = 'SMS provider not configured or disabled';
      for (const recipient of job.recipients) {
        if (isFinalRecipientStatus(recipient.status)) continue;
        recipient.status = 'Failed';
        recipient.error = job.error;
        recipient.processedAt = new Date();
        await job.save();
        emitJobProgress(job, 'progress', recipient);
      }
      await finalizeJob(job);
      emitJobProgress(job, 'complete');
      return;
    }

    for (let recipientIndex = 0; recipientIndex < job.recipients.length; recipientIndex += 1) {
      job = await SendingJob.findById(jobId);
      if (!job) return;
      if (await refreshCancellation(job)) break;
      const recipient = job.recipients[recipientIndex];
      if (isFinalRecipientStatus(recipient.status)) continue;
      if (recipient.status === 'Processing') {
        recipient.status = 'Unknown';
        recipient.error = 'Sending was interrupted before its outcome could be confirmed.';
        recipient.processedAt = new Date();
        await job.save();
        emitJobProgress(job, 'progress', recipient);
        continue;
      }
      recipient.status = 'Processing';
      recipient.attempts = (recipient.attempts || 0) + 1;
      await job.save();
      emitJobProgress(job, 'progress', recipient);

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
        emitJobProgress(job, 'progress', recipient, {
          last: { providerMessageId: recipient.providerMessageId },
        });
      } catch (error) {
        recipient.status = 'Unknown';
        recipient.error = error.message;
        recipient.processedAt = new Date();
        await job.save();
        emitJobProgress(job, 'progress', recipient);
      }
    }

    job = await SendingJob.findById(jobId);
    for (const recipient of job.recipients) {
      if (recipient.status === 'Pending' || recipient.status === 'Queued') recipient.status = 'Cancelled';
      if (recipient.status === 'Processing') {
        recipient.status = 'Unknown';
        recipient.error = 'Sending was interrupted before its outcome could be confirmed.';
        recipient.processedAt = new Date();
      }
    }
    if (job.cancellationRequested) job.cancelledAt = new Date();
    await job.save();
    job = await finalizeJob(job);
    emitJobProgress(job, job.status === 'Cancelled' || job.status === 'Partially Cancelled' ? 'cancelled' : 'complete');
  } finally {
    activeJobs.delete(String(jobId));
  }
}

async function startSendingJob(jobId) {
  const job = await SendingJob.findById(jobId).select('userId channel status pauseRequested cancellationRequested');
  if (!job || job.pauseRequested || ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'].includes(job.status)) return;
  const [globalLicense, activeSenderLicense] = await Promise.all([
    findActiveGlobalLicense(job.userId),
    SorterLicense.exists({
      product: SENDER_PRODUCT_ID,
      redeemedBy: job.userId,
      status: 'Redeemed',
      entitlementActive: true,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    }),
  ]);
  if (!globalLicense && !activeSenderLicense) {
    const unlicensedJob = await SendingJob.findById(jobId);
    if (!unlicensedJob || ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'].includes(unlicensedJob.status)) return;
    const error = 'A valid Sender License is required to process email and SMS jobs.';
    for (const recipient of unlicensedJob.recipients) {
      if (isFinalRecipientStatus(recipient.status)) continue;
      recipient.status = 'Failed';
      recipient.error = error;
      recipient.processedAt = new Date();
    }
    unlicensedJob.status = 'Failed';
    unlicensedJob.operationState = 'Failed';
    unlicensedJob.error = error;
    unlicensedJob.completedAt = new Date();
    unlicensedJob.activeThreads = 0;
    unlicensedJob.currentConnections = 0;
    await unlicensedJob.save();
    emitJobProgress(unlicensedJob, 'start');
    emitJobProgress(unlicensedJob, 'complete');
    return;
  }
  const key = String(jobId);
  if (activeJobRuns.has(key)) return;
  const run = new Promise(resolve => setImmediate(resolve))
    .then(() => job.channel === 'email' ? processEmailJob(jobId) : processSmsJob(jobId))
    .catch(error => {
      console.error(`[Sending Job] Worker run failed for ${key}:`, error);
    })
    .finally(() => {
      if (activeJobRuns.get(key) === run) activeJobRuns.delete(key);
    });
  activeJobRuns.set(key, run);
}

const finalOperationStates = ['Completed', 'Failed', 'Cancelled'];

async function settlePausedJob(jobId, control) {
  await whenControlIdle(control);
  if (!control.paused || control.cancelled) return;
  const result = await SendingJob.updateOne(
    {
      _id: jobId,
      pauseRequested: true,
      cancellationRequested: false,
      operationState: { $nin: finalOperationStates },
      status: { $nin: ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'] },
    },
    { $set: { status: 'Paused', operationState: 'Paused' } },
  );
  if (result.modifiedCount) {
    const job = await SendingJob.findById(jobId);
    if (job) emitJobProgress(job, 'progress');
  }
}

async function pauseSendingJob(jobId) {
  const existing = await SendingJob.findById(jobId);
  if (!existing) return null;
  if (existing.cancellationRequested) return existing;
  if (finalOperationStates.includes(existing.operationState) || ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'].includes(existing.status)) return existing;
  const control = getControlState(jobId, existing);
  control.paused = true;
  control.resuming = false;
  const job = await SendingJob.findOneAndUpdate(
    { _id: jobId, cancellationRequested: false, operationState: { $nin: finalOperationStates }, status: { $nin: ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'] } },
    { $set: { pauseRequested: true, operationState: 'Pausing' } },
    { new: true },
  );
  if (!job) return SendingJob.findById(jobId);
  emitJobProgress(job, 'progress');
  if (!activeJobs.has(String(jobId)) || control.inFlight === 0) {
    await settlePausedJob(jobId, control);
  } else {
    whenControlIdle(control)
      .then(() => settlePausedJob(jobId, control))
      .catch(error => console.error(`[Sending Job] Failed to pause ${jobId}:`, error.message));
  }
  return SendingJob.findById(jobId);
}

async function resumeSendingJob(jobId) {
  const existing = await SendingJob.findById(jobId);
  if (!existing) return null;
  if (existing.cancellationRequested) return existing;
  if (finalOperationStates.includes(existing.operationState) || ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'].includes(existing.status)) return existing;
  if (!existing.pauseRequested && existing.operationState !== 'Paused' && existing.operationState !== 'Pausing') return existing;
  const job = await SendingJob.findOneAndUpdate(
    { _id: jobId, pauseRequested: true, cancellationRequested: false, operationState: { $nin: finalOperationStates } },
    { $set: { pauseRequested: false, status: 'Processing', operationState: 'Resuming' } },
    { new: true },
  );
  if (!job) return SendingJob.findById(jobId);
  const control = getControlState(jobId, job);
  control.paused = false;
  control.resuming = true;
  wakeControlWaiters(control);
  if (!activeJobs.has(String(jobId)) && !activeJobRuns.has(String(jobId))) await startSendingJob(jobId);
  emitJobProgress(job, 'progress');
  return job;
}

async function cancelSendingJob(jobId) {
  const existing = await SendingJob.findById(jobId);
  if (!existing) return null;
  if (finalOperationStates.includes(existing.operationState) || ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'].includes(existing.status)) return existing;
  const control = getControlState(jobId, existing);
  control.cancelled = true;
  control.paused = false;
  control.resuming = false;
  wakeControlWaiters(control);
  const job = await SendingJob.findOneAndUpdate(
    { _id: jobId, operationState: { $nin: finalOperationStates }, status: { $nin: ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'] } },
    { $set: {
      cancellationRequested: true,
      cancellationRequestedAt: new Date(),
      pauseRequested: false,
      status: 'Cancellation Requested',
      operationState: 'Stopping',
    } },
    { new: true },
  );
  if (!job) return SendingJob.findById(jobId);
  emitJobProgress(job, 'progress');
  if (!activeJobRuns.has(String(jobId)) && !activeJobs.has(String(jobId))) await startSendingJob(jobId);
  return job;
}

async function recoverQueuedJobs() {
  const jobs = await SendingJob.find({
    status: { $in: ['Pending', 'Queued', 'Processing', 'Cancellation Requested'] },
    pauseRequested: { $ne: true },
  }).select('_id');
  for (const job of jobs) await startSendingJob(job._id);
}

module.exports = {
  processEmailJob,
  processSmsJob,
  startSendingJob,
  recoverQueuedJobs,
  setSendingJobIo,
  getJobProgress,
  emitJobProgress,
  pauseSendingJob,
  resumeSendingJob,
  cancelSendingJob,
};
