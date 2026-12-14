const mongoose = require('mongoose');

const SorterCacheSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  domain: { type: String, required: true, lowercase: true },
  provider: { type: String, default: null },
  providerCategory: { type: String, default: null },
  confidence: { type: String, enum: ['Confirmed', 'Probable', 'Insufficient Evidence', 'Unknown'], default: 'Unknown' },
  mxRecords: [{ exchange: String, priority: Number }],
  dnsStatus: { type: String, required: true },
  evidence: { type: String, default: '' },
  checkedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true },
  definitionVersion: { type: Number, default: 1 },
}, { timestamps: true });

SorterCacheSchema.index({ userId: 1, domain: 1 }, { unique: true });
SorterCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('SorterCache', SorterCacheSchema);
