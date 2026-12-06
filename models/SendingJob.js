const mongoose = require('mongoose');

const RecipientSchema = new mongoose.Schema({
  recipient: { type: String, required: true },
  status: {
    type: String,
    enum: ['Pending', 'Queued', 'Processing', 'Accepted', 'Submitted', 'Delivered', 'Success', 'Failed', 'Deferred', 'Cancelled', 'Unknown'],
    default: 'Pending',
  },
  providerMessageId: String,
  error: String,
  attempts: { type: Number, default: 0 },
  processedAt: Date,
}, { _id: false });

const SendingJobSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  channel: { type: String, enum: ['email', 'sms'], required: true, index: true },
  status: {
    type: String,
    enum: ['Pending', 'Queued', 'Processing', 'Cancellation Requested', 'Cancelled', 'Partially Cancelled', 'Completed', 'Failed'],
    default: 'Queued',
    index: true,
  },
  cancellationRequested: { type: Boolean, default: false, index: true },
  cancellationRequestedAt: Date,
  cancelledAt: Date,
  idempotencyKey: { type: String, index: true },
  payload: { type: mongoose.Schema.Types.Mixed, required: true },
  recipients: [RecipientSchema],
  processedCount: { type: Number, default: 0 },
  successCount: { type: Number, default: 0 },
  failedCount: { type: Number, default: 0 },
  unknownCount: { type: Number, default: 0 },
  startedAt: Date,
  completedAt: Date,
  error: String,
}, { timestamps: true });

SendingJobSchema.index({ userId: 1, channel: 1, createdAt: -1 });
SendingJobSchema.index({ idempotencyKey: 1, userId: 1 });

module.exports = mongoose.model('SendingJob', SendingJobSchema);
