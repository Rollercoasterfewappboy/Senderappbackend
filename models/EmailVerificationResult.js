const mongoose = require('mongoose');

const EmailVerificationResultSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'EmailVerificationJob', required: true, index: true },
  originalEmail: { type: String, required: true },
  email: { type: String, required: true },
  domain: { type: String, default: '', index: true },
  status: {
    type: String,
    enum: ['Pending', 'Valid', 'Invalid', 'Catch-All', 'Risky', 'Unknown'],
    default: 'Pending',
    index: true,
  },
  networkRetryCount: { type: Number, default: 0 },
  provider: { type: String, default: null },
  providerCategory: { type: String, default: null },
  syntaxStatus: { type: String, enum: ['Valid', 'Invalid'], default: 'Invalid' },
  mailboxExistence: { type: String, default: 'Unconfirmed' },
  verificationLevel: { type: String, enum: ['Mailbox Confirmed', 'Domain Verified', 'Not Established'], default: 'Not Established' },
  domainStatus: { type: String, enum: ['Valid', 'Invalid', 'Unknown'], default: 'Unknown' },
  dnsStatus: { type: String, default: 'Not Checked' },
  mxStatus: { type: String, default: 'Not Checked' },
  mxRecords: [{ exchange: String, priority: Number }],
  dnsRecords: { type: mongoose.Schema.Types.Mixed, default: () => ({ a: [], aaaa: [], cname: [], mxTargets: [] }) },
  mxTargetResolution: { type: mongoose.Schema.Types.Mixed, default: () => [] },
  mailServerAvailability: { type: String, default: 'Not Probed' },
  smtpStatus: { type: String, default: 'Not Tested' },
  portStatus: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  disposableStatus: { type: String, enum: ['Known Disposable', 'Not Identified', 'Unknown'], default: 'Unknown' },
  disposableDatasetVersion: { type: String, default: '' },
  roleBased: { type: Boolean, default: false },
  catchAllStatus: { type: String, default: 'Not Checked' },
  authorizedSendingIpUsed: { type: Boolean, default: false },
  actualOutboundSourceIp: { type: String, default: null },
  verificationMethod: { type: String, default: 'Syntax + passive DNS/MX' },
  reason: { type: String, default: '' },
  confidence: { type: String, enum: ['None', 'Low', 'Medium', 'High'], default: 'None' },
  verifiedAt: { type: Date, default: null },
}, { timestamps: true });

EmailVerificationResultSchema.index({ jobId: 1, email: 1 }, { unique: true });
EmailVerificationResultSchema.index({ jobId: 1, status: 1, _id: 1 });
EmailVerificationResultSchema.index({ jobId: 1, status: 1, domain: 1 });
EmailVerificationResultSchema.index({ jobId: 1, userId: 1, _id: 1 });

module.exports = mongoose.model('EmailVerificationResult', EmailVerificationResultSchema);
