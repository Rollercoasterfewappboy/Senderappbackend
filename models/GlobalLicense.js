const mongoose = require('mongoose');

const GlobalLicenseSchema = new mongoose.Schema({
  keyHash: { type: String, required: true, unique: true, select: false },
  keyId: { type: String, required: true, unique: true },
  maskedKey: { type: String, required: true },
  status: {
    type: String,
    enum: ['Generated', 'Active', 'Redeemed', 'Disabled', 'Revoked', 'Deleted'],
    default: 'Generated',
    index: true,
  },
  statusBeforeDisable: {
    type: String,
    enum: ['Generated', 'Active', 'Redeemed', null],
    default: null,
  },
  redemptionStatus: { type: String, enum: ['Unredeemed', 'Redeemed'], default: 'Unredeemed' },
  entitlementActive: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
  assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  redeemedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  redeemedAt: { type: Date, default: null },
  revokedAt: { type: Date, default: null },
  deletedAt: { type: Date, default: null },
  history: [{
    action: { type: String, required: true },
    actor: { type: String, required: true },
    at: { type: Date, default: Date.now },
  }],
}, { timestamps: true });

module.exports = mongoose.model('GlobalLicense', GlobalLicenseSchema);
