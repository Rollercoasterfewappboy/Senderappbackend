const mongoose = require('mongoose');

const DraftSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  type: { type: String, enum: ['email', 'sms'], required: true, index: true },
  title: { type: String, default: '' },
  data: { type: mongoose.Schema.Types.Mixed, default: {} },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });

DraftSchema.index({ userId: 1, type: 1, updatedAt: -1 });

module.exports = mongoose.model('Draft', DraftSchema);
