const crypto = require('node:crypto');
const SorterLicense = require('../models/SorterLicense.js');
const { findActiveGlobalLicense } = require('./globalLicensing.js');

const PRODUCT_ID = 'EMAIL_SORTER_PRO_MAX';
const VERIFIER_PRODUCT_ID = 'ADVANCED_EMAIL_VERIFIER';
const SENDER_PRODUCT_ID = 'SENDER_LICENSE';

function normalizeLicenseKey(value) {
  return String(value || '').trim().toUpperCase();
}

function hashLicenseKey(value) {
  return crypto.createHash('sha256').update(normalizeLicenseKey(value)).digest('hex');
}

function generateLicenseKey() {
  return `ESPM-${crypto.randomBytes(24).toString('hex').toUpperCase()}`;
}

function generateProductLicenseKey(product) {
  const prefixes = {
    [PRODUCT_ID]: 'ESPM',
    [VERIFIER_PRODUCT_ID]: 'AEV',
    [SENDER_PRODUCT_ID]: 'SENDER',
  };
  const prefix = prefixes[product];
  if (!prefix) throw new Error('Unsupported license product');
  return `${prefix}-${crypto.randomBytes(24).toString('hex').toUpperCase()}`;
}

function maskLicenseKey(value) {
  const key = normalizeLicenseKey(value);
  return `${key.slice(0, 9)}...${key.slice(-4)}`;
}

function requireProductEntitlement(product, productName, code = 'PRODUCT_LICENSE_REQUIRED') {
  return async (req, res, next) => {
    try {
      const globalLicense = await findActiveGlobalLicense(req.user._id);
      if (globalLicense) {
        req.globalLicense = globalLicense;
        req.productLicense = globalLicense;
        return next();
      }

      const now = new Date();
      const license = await SorterLicense.findOne({
        product,
        redeemedBy: req.user._id,
        status: 'Redeemed',
        entitlementActive: true,
        $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
      }).select('keyId redeemedAt expiresAt');
      if (!license) {
        return res.status(403).json({
          success: false,
          code,
          error: `An active ${productName} license is required.`,
        });
      }
      req.productLicense = license;
      return next();
    } catch (error) {
      console.error(`[${productName}] Entitlement check failed:`, error);
      return res.status(500).json({ success: false, error: 'Unable to validate product license.' });
    }
  };
}

async function redeemProductLicense({ userId, key, product }) {
  const normalizedKey = normalizeLicenseKey(key);
  if (!normalizedKey || normalizedKey.length > 200) {
    const keyTypes = {
      [PRODUCT_ID]: 'sorter',
      [VERIFIER_PRODUCT_ID]: 'verifier',
      [SENDER_PRODUCT_ID]: 'sender',
    };
    const keyType = keyTypes[product] || 'product';
    return { success: false, status: 400, code: 'INVALID_KEY', error: `Enter a valid ${keyType} license key.` };
  }
  const keyHash = hashLicenseKey(normalizedKey);
  const now = new Date();
  const redeemed = await SorterLicense.findOneAndUpdate(
    {
      keyHash,
      product,
      status: 'Active',
      redemptionStatus: 'Unredeemed',
      $and: [
        { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
        { assignedTo: userId },
      ],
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
  ).select('keyId status redeemedAt expiresAt entitlementActive');

  if (redeemed) return { success: true, license: redeemed };

  const existing = await SorterLicense.findOne({ keyHash, product })
    .select('status redemptionStatus assignedTo expiresAt');
  if (!existing) return { success: false, status: 400, code: 'INVALID_KEY', error: 'Invalid license key.' };
  if (existing.assignedTo && String(existing.assignedTo) !== String(userId)) {
    return { success: false, status: 400, code: 'KEY_ASSIGNED', error: 'This license key is assigned to another account.' };
  }
  if (!existing.assignedTo) {
    return { success: false, status: 400, code: 'KEY_NOT_ASSIGNED', error: 'This license key has not been assigned to a user.' };
  }
  if (existing.expiresAt && existing.expiresAt <= now) {
    await SorterLicense.updateOne({ _id: existing._id, status: { $ne: 'Redeemed' } }, { $set: { status: 'Expired' } });
    return { success: false, status: 400, code: 'KEY_EXPIRED', error: 'This license key has expired.' };
  }
  const messages = {
    Disabled: ['KEY_DISABLED', 'This license key has been disabled by Global Admin.'],
    Revoked: ['KEY_REVOKED', 'This license key has been revoked.'],
    Deleted: ['KEY_DELETED', 'This license key is no longer available.'],
    Generated: ['KEY_NOT_ACTIVE', 'This license key is not active yet. Contact Global Admin.'],
  };
  if (messages[existing.status]) {
    const [code, error] = messages[existing.status];
    return { success: false, status: 400, code, error };
  }
  if (existing.status === 'Redeemed' || existing.redemptionStatus === 'Redeemed') {
    return { success: false, status: 409, code: 'KEY_REDEEMED', error: 'This one-time license key has already been redeemed.' };
  }
  return { success: false, status: 400, code: 'KEY_UNAVAILABLE', error: 'This license key is unavailable.' };
}

module.exports = {
  PRODUCT_ID,
  VERIFIER_PRODUCT_ID,
  SENDER_PRODUCT_ID,
  generateLicenseKey,
  generateProductLicenseKey,
  hashLicenseKey,
  maskLicenseKey,
  normalizeLicenseKey,
  redeemProductLicense,
  requireProductEntitlement,
};
