const crypto = require('node:crypto');
const GlobalLicense = require('../models/GlobalLicense.js');

function normalizeGlobalLicenseKey(value) {
  return String(value || '').trim().toUpperCase();
}

function hashGlobalLicenseKey(value) {
  return crypto.createHash('sha256').update(normalizeGlobalLicenseKey(value)).digest('hex');
}

function generateGlobalLicenseKey() {
  return `IGLOBAL-${crypto.randomBytes(24).toString('hex').toUpperCase()}`;
}

function maskGlobalLicenseKey(value) {
  const key = normalizeGlobalLicenseKey(value);
  return `${key.slice(0, 12)}...${key.slice(-4)}`;
}

async function findActiveGlobalLicense(userId) {
  if (!userId) return null;
  return GlobalLicense.findOne({
    assignedTo: userId,
    redeemedBy: userId,
    status: 'Redeemed',
    redemptionStatus: 'Redeemed',
    entitlementActive: true,
  }).select('keyId maskedKey redeemedAt');
}

async function redeemGlobalLicense({ userId, key }) {
  const normalizedKey = normalizeGlobalLicenseKey(key);
  if (!normalizedKey || normalizedKey.length > 200) {
    return { success: false, status: 400, code: 'INVALID_KEY', error: 'Enter a valid Global Application License key.' };
  }

  const keyHash = hashGlobalLicenseKey(normalizedKey);
  const now = new Date();
  const license = await GlobalLicense.findOneAndUpdate(
    {
      keyHash,
      assignedTo: userId,
      status: 'Active',
      redemptionStatus: 'Unredeemed',
      entitlementActive: false,
    },
    {
      $set: {
        status: 'Redeemed',
        redemptionStatus: 'Redeemed',
        entitlementActive: true,
        redeemedBy: userId,
        redeemedAt: now,
      },
      $push: { history: { action: 'Redeemed', actor: String(userId), at: now } },
    },
    { new: true },
  ).select('keyId maskedKey status redeemedAt entitlementActive');

  if (license) return { success: true, license };

  const existing = await GlobalLicense.findOne({ keyHash })
    .select('status redemptionStatus assignedTo redeemedBy entitlementActive');
  if (!existing) {
    return { success: false, status: 400, code: 'INVALID_KEY', error: 'Invalid Global Application License key.' };
  }
  if (!existing.assignedTo) {
    return { success: false, status: 400, code: 'KEY_NOT_ASSIGNED', error: 'This Global License has not been assigned to a user.' };
  }
  if (String(existing.assignedTo) !== String(userId)) {
    return { success: false, status: 403, code: 'USER_MISMATCH', error: 'This Global License key is assigned to another user account.' };
  }

  if (
    existing.status === 'Redeemed'
    && existing.redemptionStatus === 'Redeemed'
    && existing.entitlementActive
    && String(existing.redeemedBy) === String(userId)
  ) {
    return { success: true, alreadyActive: true, license: existing };
  }

  const messages = {
    Disabled: ['KEY_DISABLED', 'This Global License has been disabled by the Global Admin.'],
    Revoked: ['KEY_REVOKED', 'This Global License has been revoked.'],
    Deleted: ['KEY_DELETED', 'This Global License is no longer available.'],
    Generated: ['KEY_NOT_ACTIVE', 'This Global License is not active yet. Contact the Global Admin.'],
  };
  if (messages[existing.status]) {
    const [code, error] = messages[existing.status];
    return { success: false, status: 403, code, error };
  }
  if (existing.status === 'Redeemed' || existing.redemptionStatus === 'Redeemed') {
    return { success: false, status: 409, code: 'KEY_ALREADY_REDEEMED', error: 'This Global License key has already been activated.' };
  }
  return { success: false, status: 400, code: 'KEY_UNAVAILABLE', error: 'This Global License is unavailable.' };
}

module.exports = {
  findActiveGlobalLicense,
  generateGlobalLicenseKey,
  hashGlobalLicenseKey,
  maskGlobalLicenseKey,
  normalizeGlobalLicenseKey,
  redeemGlobalLicense,
};
