const express = require('express');
const SorterLicense = require('../models/SorterLicense.js');
const { authenticateToken, requireUser } = require('../middleware/auth.js');
const {
  SENDER_PRODUCT_ID,
  redeemProductLicense,
} = require('../services/sorterLicensing.js');
const { findActiveGlobalLicense } = require('../services/globalLicensing.js');

const router = express.Router();

router.get('/', authenticateToken, requireUser, async (req, res) => {
  try {
    const globalLicense = await findActiveGlobalLicense(req.user._id);
    if (globalLicense) {
      return res.json({
        success: true,
        active: true,
        license: {
          product: 'GLOBAL_APPLICATION_LICENSE',
          status: 'Redeemed',
          entitlementActive: true,
          activationDate: globalLicense.redeemedAt,
          expiryDate: null,
          licenseType: 'Global Application',
        },
      });
    }

    const license = await SorterLicense.findOne({
      product: SENDER_PRODUCT_ID,
      redeemedBy: req.user._id,
      status: { $in: ['Redeemed', 'Expired', 'Disabled', 'Revoked', 'Deleted'] },
    }).sort({ updatedAt: -1 }).select('status entitlementActive redeemedAt expiresAt');
    const active = Boolean(license?.entitlementActive && (!license.expiresAt || license.expiresAt > new Date()));
    return res.json({
      success: true,
      active,
      license: license ? {
        product: SENDER_PRODUCT_ID,
        status: license.expiresAt && license.expiresAt <= new Date() ? 'Expired' : license.status,
        entitlementActive: active,
        activationDate: license.redeemedAt,
        expiryDate: license.expiresAt,
        licenseType: 'Lifetime',
      } : null,
    });
  } catch (error) {
    console.error('[Sender License] Status lookup failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to load Sender License status.' });
  }
});

router.post('/redeem', authenticateToken, requireUser, async (req, res) => {
  try {
    const result = await redeemProductLicense({
      userId: req.user._id,
      key: req.body?.key,
      product: SENDER_PRODUCT_ID,
    });
    if (!result.success) {
      return res.status(result.status).json({ success: false, code: result.code, error: result.error });
    }
    return res.json({
      success: true,
      message: 'Sender License activated for Email Sender and SMS Sender.',
      license: {
        product: SENDER_PRODUCT_ID,
        status: result.license.status,
        activationDate: result.license.redeemedAt,
        expiryDate: null,
        licenseType: 'Lifetime',
      },
    });
  } catch (error) {
    console.error('[Sender License] Redemption failed:', error);
    return res.status(500).json({ success: false, code: 'SERVER_ERROR', error: 'Unable to validate Sender License.' });
  }
});

module.exports = router;
