const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const AuthSession = require('../models/AuthSession.js');

const ACTIVE_STALE_MS = Number(process.env.SINGLE_SESSION_STALE_MS || 10 * 60 * 1000);
const SESSION_TTL_MS = Number(process.env.SINGLE_SESSION_TTL_MS || 30 * 24 * 60 * 60 * 1000);

async function expireStaleSessions() {
  await AuthSession.updateMany(
    { status: 'Active', lastHeartbeatAt: { $lt: new Date(Date.now() - ACTIVE_STALE_MS) } },
    { $set: { status: 'Expired' } },
  );
}

async function getActiveSession(userId) {
  await expireStaleSessions();
  return AuthSession.findOne({ userId, status: 'Active' });
}

async function claimSession({ userId, clientType, installationId, metadata = {} }) {
  await expireStaleSessions();
  const existing = await AuthSession.findOne({ userId, status: 'Active' });
  if (existing) return { success: false, code: 'SESSION_ACTIVE', session: existing };

  const sessionId = crypto.randomUUID();
  const now = new Date();
  try {
    const session = await AuthSession.create({
      userId,
      sessionId,
      installationId: clientType === 'electron_desktop' ? installationId : null,
      clientType,
      status: 'Active',
      createdAt: now,
      lastHeartbeatAt: now,
      lastValidatedAt: now,
      expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
      metadata,
    });
    return { success: true, session };
  } catch (error) {
    if (error?.code === 11000) {
      const active = await AuthSession.findOne({ userId, status: 'Active' });
      return { success: false, code: 'SESSION_ACTIVE', session: active };
    }
    throw error;
  }
}

function issueSessionToken(user, session) {
  return jwt.sign(
    { userId: String(user._id), email: user.email, sid: session.sessionId, clientType: session.clientType },
    process.env.JWT_SECRET,
    { expiresIn: '15m' },
  );
}

async function validateSessionToken(token) {
  const decoded = jwt.verify(token, process.env.JWT_SECRET);
  if (!decoded.sid) return { success: false, code: 'SESSION_REQUIRED' };
  const session = await AuthSession.findOne({ sessionId: decoded.sid, userId: decoded.userId, status: 'Active' });
  if (!session) return { success: false, code: 'SESSION_INACTIVE' };
  if (session.expiresAt <= new Date()) {
    await AuthSession.updateOne({ _id: session._id }, { $set: { status: 'Expired' } });
    return { success: false, code: 'SESSION_EXPIRED' };
  }
  return { success: true, decoded, session };
}

async function logoutSession(sessionId) {
  const now = new Date();
  const session = await AuthSession.findOneAndUpdate(
    { sessionId, status: 'Active' },
    { $set: { status: 'LoggedOut', logoutAt: now } },
    { new: true },
  );
  return Boolean(session);
}

module.exports = {
  claimSession,
  expireStaleSessions,
  getActiveSession,
  issueSessionToken,
  logoutSession,
  validateSessionToken,
};
