const mongoose = require('mongoose');

const AuthSessionSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  sessionId: { type: String, required: true, unique: true },
  installationId: { type: String, default: null },
  clientType: { type: String, enum: ['electron_desktop', 'hosted_web'], required: true },
  status: { type: String, enum: ['Active', 'Expired', 'LoggedOut', 'Revoked'], default: 'Active', index: true },
  createdAt: { type: Date, default: Date.now },
  lastHeartbeatAt: { type: Date, default: Date.now },
  lastValidatedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true },
  logoutAt: Date,
  revokedAt: Date,
  metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
}, { timestamps: false });

AuthSessionSchema.index(
  { userId: 1 },
  { unique: true, partialFilterExpression: { status: 'Active' } },
);

module.exports = mongoose.model('AuthSession', AuthSessionSchema);
