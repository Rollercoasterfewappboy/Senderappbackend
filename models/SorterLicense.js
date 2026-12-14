const mongoose = require('mongoose');

const SorterLicenseSchema = new mongoose.Schema({
  product: { type: String, enum: ['EMAIL_SORTER_PRO_MAX', 'ADVANCED_EMAIL_VERIFIER', 'SENDER_LICENSE'], required: true, index: true },
  keyHash: { type: String, required: true, unique: true, select: false },
  keyId: { type: String, required: true, unique: true },
  maskedKey: { type: String, required: true },
  status: {
    type: String,
    enum: ['Generated', 'Active', 'Disabled', 'Redeemed', 'Expired', 'Revoked', 'Deleted'],
    default: 'Generated',
    index: true,
  },
  redemptionStatus: { type: String, enum: ['Unredeemed', 'Redeemed'], default: 'Unredeemed' },
  entitlementActive: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
  assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  redeemedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  redeemedAt: { type: Date, default: null },
  expiresAt: { type: Date, default: null },
  deletedAt: { type: Date, default: null },
  history: [{
    action: { type: String, required: true },
    actor: { type: String, required: true },
    at: { type: Date, default: Date.now },
  }],
}, { timestamps: true });

module.exports = mongoose.model('SorterLicense', SorterLicenseSchema);
