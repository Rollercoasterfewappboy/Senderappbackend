const mongoose = require('mongoose');

const SorterResultSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'SorterJob', required: true, index: true },
  originalEmail: { type: String, required: true },
  email: { type: String, required: true },
  domain: { type: String, default: '', index: true },
  status: { type: String, enum: ['Pending', 'Classified', 'Invalid', 'Unknown'], default: 'Pending', index: true },
  networkRetryCount: { type: Number, default: 0 },
  provider: { type: String, default: null },
  providerCategory: { type: String, default: null },
  confidence: { type: String, enum: ['Confirmed', 'Probable', 'Insufficient Evidence', 'Unknown'], default: 'Unknown' },
  mxRecords: [{ exchange: String, priority: Number }],
  dnsStatus: { type: String, default: 'Pending' },
  evidence: { type: String, default: '' },
  source: { type: String, default: '' },
}, { timestamps: true });

SorterResultSchema.index({ jobId: 1, email: 1 }, { unique: true });
SorterResultSchema.index({ jobId: 1, status: 1, domain: 1 });
SorterResultSchema.index({ jobId: 1, provider: 1 });

module.exports = mongoose.model('SorterResult', SorterResultSchema);
