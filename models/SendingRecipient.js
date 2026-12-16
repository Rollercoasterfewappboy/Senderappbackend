const mongoose = require('mongoose');

const AttemptSchema = new mongoose.Schema({
  attemptedAt: Date,
  workerId: String,
  smtpName: String,
  responseCode: Number,
  error: String,
  outcome: {
    type: String,
    enum: ['Accepted', 'Temporary Failure', 'Permanent Failure', 'Uncertain', 'Cancelled'],
  },
}, { _id: false });

const SendingRecipientSchema = new mongoose.Schema({
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'SendingJob', required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  channel: { type: String, enum: ['email', 'sms'], required: true },
  recipient: { type: String, required: true },
  recipientKey: { type: String, required: true },
  recipientOrdinal: { type: Number, required: true },
  status: {
    type: String,
    enum: ['Pending', 'Queued', 'Processing', 'Retrying', 'Accepted', 'Submitted', 'Delivered', 'Success', 'Failed', 'Deferred', 'Cancelled', 'Unknown', 'Uncertain'],
    default: 'Pending',
  },
  providerMessageId: String,
  error: String,
  failedRecipientCleared: { type: Boolean, default: false },
  attempts: { type: Number, default: 0 },
  attemptHistory: { type: [AttemptSchema], default: [] },
  workerId: String,
  smtpResponseCode: Number,
  nextAttemptAt: Date,
  processedAt: Date,
}, { timestamps: true });

SendingRecipientSchema.index({ jobId: 1, recipientKey: 1 }, { unique: true });
SendingRecipientSchema.index({ jobId: 1, status: 1, nextAttemptAt: 1, _id: 1 });
SendingRecipientSchema.index({ jobId: 1, status: 1, recipientOrdinal: 1 });
SendingRecipientSchema.index({ jobId: 1, recipientOrdinal: 1 });
SendingRecipientSchema.index({ jobId: 1, userId: 1, status: 1, _id: 1 });

module.exports = mongoose.model('SendingRecipient', SendingRecipientSchema);
