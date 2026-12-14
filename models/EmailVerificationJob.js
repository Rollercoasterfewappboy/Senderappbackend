const mongoose = require('mongoose');

const EmailVerificationJobSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  filename: { type: String, default: '' },
  status: {
    type: String,
    enum: ['Pending', 'Queued', 'Processing', 'Pause Requested', 'Paused', 'Cancellation Requested', 'Cancelled', 'Completed', 'Failed'],
    default: 'Pending',
    index: true,
  },
  imported: { type: Number, default: 0 },
  duplicatesRemoved: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  processed: { type: Number, default: 0 },
  valid: { type: Number, default: 0 },
  invalid: { type: Number, default: 0 },
  catchAll: { type: Number, default: 0 },
  risky: { type: Number, default: 0 },
  unknown: { type: Number, default: 0 },
  concurrency: { type: Number, min: 1, max: 5, default: 2 },
  delayMs: { type: Number, min: 0, max: 2000, default: 250 },
  error: { type: String, default: null },
}, { timestamps: true });

EmailVerificationJobSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model('EmailVerificationJob', EmailVerificationJobSchema);
