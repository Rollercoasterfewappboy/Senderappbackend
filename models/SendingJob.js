const mongoose = require('mongoose');

const RecipientSchema = new mongoose.Schema({
  recipient: { type: String, required: true },
  status: {
    type: String,
    enum: ['Pending', 'Queued', 'Processing', 'Retrying', 'Accepted', 'Submitted', 'Delivered', 'Success', 'Failed', 'Deferred', 'Cancelled', 'Unknown', 'Uncertain'],
    default: 'Pending',
  },
  providerMessageId: String,
  error: String,
  failedRecipientCleared: { type: Boolean, default: false },
  attempts: { type: Number, default: 0 },
  attemptHistory: [{
    attemptedAt: Date,
    workerId: String,
    smtpName: String,
    responseCode: Number,
    error: String,
    outcome: { type: String, enum: ['Accepted', 'Temporary Failure', 'Permanent Failure', 'Uncertain'] },
  }],
  workerId: String,
  smtpResponseCode: Number,
  nextAttemptAt: Date,
  processedAt: Date,
}, { _id: false });

const SendingJobSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  channel: { type: String, enum: ['email', 'sms'], required: true, index: true },
  status: {
    type: String,
    enum: ['Pending', 'Queued', 'Processing', 'Paused', 'Cancellation Requested', 'Cancelled', 'Partially Cancelled', 'Completed', 'Failed'],
    default: 'Queued',
    index: true,
  },
  operationState: {
    type: String,
    enum: ['Ready', 'Sending', 'Pausing', 'Paused', 'Resuming', 'Stopping', 'Cancelled', 'Completed', 'Failed'],
    default: 'Ready',
    index: true,
  },
  cancellationRequested: { type: Boolean, default: false, index: true },
  pauseRequested: { type: Boolean, default: false, index: true },
  cancellationRequestedAt: Date,
  cancelledAt: Date,
  idempotencyKey: { type: String, index: true },
  smtpSettingsSnapshot: { type: mongoose.Schema.Types.Mixed, default: undefined },
  payload: { type: mongoose.Schema.Types.Mixed, required: true },
  recipients: [RecipientSchema],
  workers: [{
    workerId: String,
    status: { type: String, enum: ['Idle', 'Active', 'Processing', 'Waiting', 'Retrying', 'Completed', 'Failed', 'Stopped'] },
    recipient: String,
    processedCount: { type: Number, default: 0 },
    error: String,
    updatedAt: Date,
  }],
  configuredThreads: { type: Number, default: 1 },
  activeThreads: { type: Number, default: 0 },
  currentConnections: { type: Number, default: 0 },
  maxConcurrentConnections: { type: Number, default: 1 },
  startedAt: Date,
  lastSubmissionAt: Date,
  queueWaitMs: { type: Number, default: 0 },
  smtpSendMsTotal: { type: Number, default: 0 },
  averageProcessingMs: { type: Number, default: 0 },
  totalProcessingMs: { type: Number, default: 0 },
  processedCount: { type: Number, default: 0 },
  successCount: { type: Number, default: 0 },
  failedCount: { type: Number, default: 0 },
  unknownCount: { type: Number, default: 0 },
  deferredCount: { type: Number, default: 0 },
  retryCount: { type: Number, default: 0 },
  workerErrors: { type: Number, default: 0 },
  completedAt: Date,
  error: String,
}, { timestamps: true });

SendingJobSchema.index({ userId: 1, channel: 1, createdAt: -1 });
SendingJobSchema.index({ idempotencyKey: 1, userId: 1 });

module.exports = mongoose.model('SendingJob', SendingJobSchema);
