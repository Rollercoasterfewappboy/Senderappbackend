const mongoose = require('mongoose');

const SorterJobSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  filename: { type: String, default: '' },
  status: {
    type: String,
    enum: ['Pending', 'Queued', 'Processing', 'Pause Requested', 'Paused', 'Cancellation Requested', 'Cancelled', 'Completed', 'Failed', 'Partially Completed'],
    default: 'Pending',
    index: true,
  },
  imported: { type: Number, default: 0 },
  duplicatesRemoved: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  processed: { type: Number, default: 0 },
  classified: { type: Number, default: 0 },
  unidentified: { type: Number, default: 0 },
  invalid: { type: Number, default: 0 },
  failedLookups: { type: Number, default: 0 },
  providerCounts: { type: mongoose.Schema.Types.Mixed, default: {} },
  error: { type: String, default: null },
}, { timestamps: true });

SorterJobSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model('SorterJob', SorterJobSchema);
