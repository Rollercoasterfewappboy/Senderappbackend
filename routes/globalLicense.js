const express = require('express');
const SorterLicense = require('../models/SorterLicense.js');
const GlobalLicense = require('../models/GlobalLicense.js');
const { authenticateToken, requireUser } = require('../middleware/auth.js');
const { findActiveGlobalLicense, redeemGlobalLicense } = require('../services/globalLicensing.js');
const {
  PRODUCT_ID,
  VERIFIER_PRODUCT_ID,
  SENDER_PRODUCT_ID,
} = require('../services/sorterLicensing.js');

const router = express.Router();
const PRODUCT_IDS = [PRODUCT_ID, VERIFIER_PRODUCT_ID, SENDER_PRODUCT_ID];

function isIndividualLicenseActive(license, now) {
  return Boolean(
    license
    && license.status === 'Redeemed'
    && license.entitlementActive
    && (!license.expiresAt || license.expiresAt > now),
  );
}

router.get('/status', authenticateToken, requireUser, async (req, res) => {
  try {
    const now = new Date();
    const [activeGlobal, latestGlobal, individualLicenses] = await Promise.all([
      findActiveGlobalLicense(req.user._id),
      GlobalLicense.findOne({ assignedTo: req.user._id }).sort({ updatedAt: -1 })
        .select('keyId maskedKey status redemptionStatus entitlementActive redeemedAt'),
      SorterLicense.find({
        product: { $in: PRODUCT_IDS },
        redeemedBy: req.user._id,
        status: { $in: ['Redeemed', 'Expired', 'Disabled', 'Revoked', 'Deleted'] },
      }).sort({ updatedAt: -1 }).select('product status entitlementActive redeemedAt expiresAt'),
    ]);

    const activeIndividualProducts = new Set();
    for (const license of individualLicenses) {
      if (isIndividualLicenseActive(license, now)) activeIndividualProducts.add(license.product);
    }

    const globalActive = Boolean(activeGlobal);
    const features = {
      sender: {
        active: globalActive || activeIndividualProducts.has(SENDER_PRODUCT_ID),
        source: globalActive ? 'global' : activeIndividualProducts.has(SENDER_PRODUCT_ID) ? 'individual' : null,
      },
      sorter: {
        active: globalActive || activeIndividualProducts.has(PRODUCT_ID),
        source: globalActive ? 'global' : activeIndividualProducts.has(PRODUCT_ID) ? 'individual' : null,
      },
      verifier: {
        active: globalActive || activeIndividualProducts.has(VERIFIER_PRODUCT_ID),
        source: globalActive ? 'global' : activeIndividualProducts.has(VERIFIER_PRODUCT_ID) ? 'individual' : null,
      },
    };

    return res.json({
      success: true,
      globalLicense: activeGlobal
        ? {
          ...activeGlobal.toObject(),
          status: 'Redeemed',
          redemptionStatus: 'Redeemed',
          entitlementActive: true,
        }
        : latestGlobal
          ? {
            keyId: latestGlobal.keyId,
            maskedKey: latestGlobal.maskedKey,
            status: latestGlobal.status,
            redemptionStatus: latestGlobal.redemptionStatus,
            entitlementActive: false,
            redeemedAt: latestGlobal.redeemedAt,
          }
          : null,
      globalActive,
      features,
      allFeatureAccessActive: Object.values(features).every((feature) => feature.active),
    });
  } catch (error) {
    console.error('[Global License] Status lookup failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to load Global License status.' });
  }
});

router.post('/redeem', authenticateToken, requireUser, async (req, res) => {
  try {
    const result = await redeemGlobalLicense({ userId: req.user._id, key: req.body?.key });
    if (!result.success) {
      return res.status(result.status).json({ success: false, code: result.code, error: result.error });
    }
    const activeGlobal = await findActiveGlobalLicense(req.user._id);
    const globalActive = Boolean(activeGlobal);
    const features = {
      sender: { active: true, source: 'global' },
      sorter: { active: true, source: 'global' },
      verifier: { active: true, source: 'global' },
    };
    return res.json({
      success: true,
      alreadyActive: Boolean(result.alreadyActive),
      globalActive,
      globalLicense: activeGlobal ? {
        keyId: activeGlobal.keyId,
        maskedKey: activeGlobal.maskedKey,
        status: 'Redeemed',
        redemptionStatus: 'Redeemed',
        entitlementActive: true,
        redeemedAt: activeGlobal.redeemedAt,
      } : null,
      features,
      allFeatureAccessActive: Object.values(features).every((feature) => feature.active),
      message: result.alreadyActive
        ? 'Your Global Application License is already active.'
        : 'Global Application License activated. All licensed InboxGuaranteed features are unlocked.',
      license: {
        keyId: result.license.keyId,
        maskedKey: result.license.maskedKey,
        status: 'Redeemed',
        activationDate: result.license.redeemedAt,
        licenseType: 'Global Application',
      },
    });
  } catch (error) {
    console.error('[Global License] Redemption failed:', error);
    return res.status(500).json({ success: false, code: 'SERVER_ERROR', error: 'Unable to validate Global License key.' });
  }
});

module.exports = router;
