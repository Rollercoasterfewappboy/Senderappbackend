const express = require('express')
const crypto = require('crypto')
const jwt = require('jsonwebtoken')
const fs = require('fs')
const path = require('path')
const mongoose = require('mongoose')
const User = require('../models/User.js')
const GlobalAdmin = require('../models/GlobalAdmin.js')
const Note = require('../models/Note.js')
const EmailLog = require('../models/EmailLog.js')
const SmsLog = require('../models/SmsLog.js')
const SorterLicense = require('../models/SorterLicense.js')
const GlobalLicense = require('../models/GlobalLicense.js')
const SendingJob = require('../models/SendingJob.js')
const SorterJob = require('../models/SorterJob.js')
const SorterResult = require('../models/SorterResult.js')
const SorterCache = require('../models/SorterCache.js')
const EmailVerificationJob = require('../models/EmailVerificationJob.js')
const EmailVerificationResult = require('../models/EmailVerificationResult.js')
const { getUploadsDirectory } = require('../utils/storagePaths.js')
const { authenticateToken, requireGlobalAdmin, getHeaderIP } = require('../middleware/auth.js')
const { cancelSendingJob } = require('../services/sendingJobs.js')
const {
  generateProductLicenseKey,
  hashLicenseKey,
  maskLicenseKey,
  PRODUCT_ID,
  VERIFIER_PRODUCT_ID,
  SENDER_PRODUCT_ID,
} = require('../services/sorterLicensing.js')
const {
  findActiveGlobalLicense,
  generateGlobalLicenseKey,
  hashGlobalLicenseKey,
  maskGlobalLicenseKey,
} = require('../services/globalLicensing.js')
const LICENSE_PRODUCTS = [PRODUCT_ID, VERIFIER_PRODUCT_ID, SENDER_PRODUCT_ID]

const router = express.Router()

function normalizeSearch(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase()
}

function licenseSearchText(license) {
  const assigned = license.assignedTo || {}
  const redeemed = license.redeemedBy || {}
  const dates = [license.createdAt, license.updatedAt, license.expiresAt, license.redeemedAt]
    .filter(Boolean)
    .flatMap((date) => [new Date(date).toLocaleString(), new Date(date).toISOString(), new Date(date).toLocaleDateString()]);
  return [
    license.keyId,
    license.maskedKey,
    license.product,
    license.status,
    license.redemptionStatus,
    license.createdBy,
    assigned._id,
    assigned.email,
    assigned.firstName,
    assigned.lastName,
    `${assigned.firstName || ''} ${assigned.lastName || ''}`,
    redeemed._id,
    redeemed.email,
    redeemed.firstName,
    redeemed.lastName,
    `${redeemed.firstName || ''} ${redeemed.lastName || ''}`,
    license.entitlementActive ? 'active enabled' : 'inactive disabled',
    ...dates,
  ].filter(Boolean).join(' ').toLowerCase()
}

function normalizedSearchTerm(term) {
  return String(term || '').trim()
}

async function cancelUserSenderJobs(userId) {
  if (!userId) return
  const jobs = await SendingJob.find({
    userId,
    channel: { $in: ['email', 'sms'] },
    status: { $nin: ['Completed', 'Failed', 'Cancelled', 'Partially Cancelled'] },
  }).select('_id')
  await Promise.all(jobs.map(async (job) => {
    try {
      await cancelSendingJob(job._id)
    } catch (error) {
      console.error(`[Sender License] Failed to stop sending job ${job._id} after revocation:`, error)
    }
  }))
}

async function cancelSenderJobsIfNoEntitlement(userId) {
  if (!userId) return
  const [activeLicense, activeGlobalLicense] = await Promise.all([
    SorterLicense.exists({
      product: SENDER_PRODUCT_ID,
      redeemedBy: userId,
      status: 'Redeemed',
      entitlementActive: true,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    }),
    findActiveGlobalLicense(userId),
  ])
  if (!activeLicense && !activeGlobalLicense) await cancelUserSenderJobs(userId)
}

// Helper: generate random email/password
const generateCredentials = () => {
  const rand = crypto.randomBytes(6).toString('hex')
  const email = `user-${rand}@inboxguaranteed.com`
  const password = crypto.randomBytes(8).toString('hex')
  return { email, password }
}

// POST /login - Global admin login
router.post('/login', async (req, res) => {
  try {
    const normalizedEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''
    const password = typeof req.body?.password === 'string' ? req.body.password : ''

    // Validate inputs
    if (!normalizedEmail || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required' })
    }
    const envEmail = process.env.GLOBAL_ADMIN_EMAIL
      ? process.env.GLOBAL_ADMIN_EMAIL.trim().toLowerCase()
      : ''
    const envPassword = process.env.GLOBAL_ADMIN_PASSWORD
    const jwtSecret = process.env.JWT_SECRET

    if (!jwtSecret) {
      return res.status(500).json({ success: false, message: 'Global admin authentication is not configured on server' })
    }

    const admin = await GlobalAdmin.findOne({ email: normalizedEmail })
    if (admin) {
      if (admin.isLocked()) {
        return res.status(429).json({ success: false, message: 'Account is locked. Try again later.' })
      }
      const isPasswordValid = await admin.comparePassword(password)
      if (!isPasswordValid) {
        await admin.incLoginAttempts()
        return res.status(401).json({ success: false, message: 'Invalid email or password' })
      }
      if (admin.loginAttempts > 0) await admin.resetLoginAttempts()
      admin.lastLogin = new Date()
      await admin.save()
      const token = jwt.sign(
        { adminId: admin._id, email: admin.email, type: 'global-admin', isOriginal: admin.isOriginal },
        jwtSecret,
        { expiresIn: '7d' },
      )
      return res.json({
        success: true,
        message: 'Global admin login successful',
        token,
        admin: {
          id: admin._id,
          email: admin.email,
          isOriginal: admin.isOriginal,
          appPremiumMode: admin.appPremiumMode,
        },
      })
    }

    if (!envEmail || !envPassword || normalizedEmail !== envEmail || password !== envPassword) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' })
    }

    const token = jwt.sign(
      { adminId: 'env-admin', email: envEmail, type: 'global-admin', isOriginal: true },
      jwtSecret,
      { expiresIn: '7d' }
    )

    return res.json({
      success: true,
      message: 'Global admin login successful',
      token,
      admin: {
        id: null,
        email: envEmail,
        isOriginal: true,
        appPremiumMode: false
      }
    })
  } catch (err) {
    console.error('Global admin login error:', err)
    return res.status(500).json({ success: false, message: 'Login failed', error: err.message })
  }
})

// POST /create-user
router.post('/create-user', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const { firstName, lastName } = req.body
    if (!firstName || !lastName) return res.status(400).json({ success: false, message: 'First and last name required' })

    const { email, password } = generateCredentials()

    const user = new User({
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      email: email.toLowerCase(),
      password: password,
      isEmailConfirmed: true,
      isActive: true
    })

    await user.save()

    return res.json({
      success: true,
      message: 'User created',
      user: {
        id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        password // plain password returned once
      }
    })
  } catch (err) {
    console.error('create-user error:', err)
    if (err.code === 11000) return res.status(400).json({ success: false, message: 'Email already exists' })
    return res.status(500).json({ success: false, message: err.message })
  }
})

// GET /users
router.get('/users', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    // include notepadEnabled and authorizedIps for admin IP control
    const users = await User.find({ isDeleted: false })
      .select('firstName lastName email isActive createdAt adminConfig.notepadEnabled authorizedIps')
      .sort({ createdAt: -1 })
    return res.json({ success: true, users })
  } catch (err) {
    console.error('fetch users error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// GET /users/:id/authorized-ips
router.get('/users/:id/authorized-ips', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('authorizedIps')
    if (!user || user.isDeleted) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }
    return res.json({ success: true, authorizedIps: user.authorizedIps || [] })
  } catch (err) {
    console.error('get user authorized ips error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

const isValidIp = (ip) => {
  if (!ip || typeof ip !== 'string') return false
  const normalized = ip.trim().replace('::ffff:', '')
  const ipv4Regex = /^(25[0-5]|2[0-4]\d|[01]?\d\d?)(\.(25[0-5]|2[0-4]\d|[01]?\d\d?)){3}$/
  const ipv6Regex = /^[0-9a-fA-F:]+$/
  return ipv4Regex.test(normalized) || ipv6Regex.test(normalized)
}

// TEMPORARY: Auto-add current request IP to user (for testing IP detection)
// POST /users/:id/auto-add-current-ip
router.post('/users/:id/auto-add-current-ip', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
    if (!user || user.isDeleted) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    // Get current request IP
    const currentIp = getHeaderIP(req)

    if (!currentIp) {
      return res.status(400).json({ success: false, message: 'Could not determine current IP' })
    }

    // Check if IP already exists
    const normalizedIp = currentIp.trim().replace('::ffff:', '')
    if (user.authorizedIps.some(item => item.ip === normalizedIp)) {
      return res.status(400).json({ success: false, message: 'IP already authorized' })
    }

    // Add the IP
    user.authorizedIps.push({ ip: normalizedIp, addedBy: req.globalAdmin?.email || 'global-admin', addedAt: new Date() })
    await user.save()

    return res.json({
      success: true,
      message: `Auto-added current IP: ${normalizedIp}`,
      authorizedIps: user.authorizedIps
    })
  } catch (err) {
    console.error('auto-add current ip error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// POST /users/:id/authorized-ips
router.post('/users/:id/authorized-ips', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const { ip } = req.body
    if (!ip || !isValidIp(ip)) {
      return res.status(400).json({ success: false, message: 'Valid IP address is required' })
    }

    const user = await User.findById(req.params.id)
    if (!user || user.isDeleted) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    const normalizedIp = ip.trim().replace('::ffff:', '')

    if (user.authorizedIps.some(item => item.ip === normalizedIp)) {
      return res.status(400).json({ success: false, message: 'IP already authorized' })
    }

    user.authorizedIps.push({ ip: normalizedIp, addedBy: req.globalAdmin?.email || 'global-admin', addedAt: new Date() })
    await user.save()

    return res.json({ success: true, message: 'IP authorized', authorizedIps: user.authorizedIps })
  } catch (err) {
    console.error('add authorized ip error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// DELETE /users/:id/authorized-ips/:ip
router.delete('/users/:id/authorized-ips/:ip', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
    if (!user || user.isDeleted) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    const targetIp = req.params.ip.trim().replace('::ffff:', '')
    const initialLen = user.authorizedIps.length
    user.authorizedIps = user.authorizedIps.filter((item) => item.ip !== targetIp)

    if (user.authorizedIps.length === initialLen) {
      return res.status(404).json({ success: false, message: 'IP not found' })
    }

    await user.save()
    return res.json({ success: true, message: 'IP removed', authorizedIps: user.authorizedIps })
  } catch (err) {
    console.error('remove authorized ip error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// ========================
// DYNAMIC IP MANAGEMENT
// ========================

// GET /users/:id/ip-history - View IP change history
router.get('/users/:id/ip-history', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('ipHistory authorizedIps')
    if (!user || user.isDeleted) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    const history = (user.ipHistory || []).sort((a, b) => new Date(b.changedAt) - new Date(a.changedAt))
    
    return res.json({
      success: true,
      ipHistory: history,
      totalChanges: history.length,
      currentAuthorizedIps: user.authorizedIps || []
    })
  } catch (err) {
    console.error('get ip history error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// GET /users/:id/ip-config - View IP auto-update configuration
router.get('/users/:id/ip-config', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('ipAutoUpdateConfig authorizedIps')
    if (!user || user.isDeleted) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    const autoAddedIPs = (user.authorizedIps || []).filter(item => item.autoAdded)

    return res.json({
      success: true,
      ipConfig: user.ipAutoUpdateConfig || {},
      autoAddedCount: autoAddedIPs.length,
      autoAddedIPs: autoAddedIPs
    })
  } catch (err) {
    console.error('get ip config error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// PUT /users/:id/ip-config - Update IP auto-update configuration
router.put('/users/:id/ip-config', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const { autoAddNewIPs, maxAutoAddedIPs, notifyOnAutoAdd } = req.body

    const user = await User.findById(req.params.id)
    if (!user || user.isDeleted) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    // Initialize if not exists
    if (!user.ipAutoUpdateConfig) {
      user.ipAutoUpdateConfig = {}
    }

    // Update fields
    if (typeof autoAddNewIPs === 'boolean') {
      user.ipAutoUpdateConfig.autoAddNewIPs = autoAddNewIPs
    }
    if (typeof maxAutoAddedIPs === 'number' && maxAutoAddedIPs > 0) {
      user.ipAutoUpdateConfig.maxAutoAddedIPs = maxAutoAddedIPs
    }
    if (typeof notifyOnAutoAdd === 'boolean') {
      user.ipAutoUpdateConfig.notifyOnAutoAdd = notifyOnAutoAdd
    }

    await user.save()

    return res.json({
      success: true,
      message: 'IP configuration updated',
      ipConfig: user.ipAutoUpdateConfig
    })
  } catch (err) {
    console.error('update ip config error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// POST /users/:id/approve-pending-ip/:ip - Approve an auto-added IP
router.post('/users/:id/approve-pending-ip/:ip', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
    if (!user || user.isDeleted) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    const targetIp = req.params.ip.trim().replace('::ffff:', '')
    const ipEntry = (user.authorizedIps || []).find(item => item.ip === targetIp)

    if (!ipEntry) {
      return res.status(404).json({ success: false, message: 'IP not found in authorized list' })
    }

    if (ipEntry.status === 'approved') {
      return res.json({ success: true, message: 'IP already approved', authorizedIps: user.authorizedIps })
    }

    // Mark as approved
    ipEntry.status = 'approved'

    // Record in history
    if (!user.ipHistory) {
      user.ipHistory = []
    }
    user.ipHistory.push({
      oldIp: null,
      newIp: targetIp,
      changeType: 'approved',
      changedBy: req.globalAdmin?.email || 'global-admin',
      reason: 'Admin approved auto-added IP',
      changedAt: new Date()
    })

    await user.save()

    return res.json({
      success: true,
      message: 'IP approved',
      authorizedIps: user.authorizedIps
    })
  } catch (err) {
    console.error('approve pending ip error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// POST /users/:id/reject-pending-ip/:ip - Reject and remove an auto-added IP
router.post('/users/:id/reject-pending-ip/:ip', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
    if (!user || user.isDeleted) {
      return res.status(404).json({ success: false, message: 'User not found' })
    }

    const targetIp = req.params.ip.trim().replace('::ffff:', '')
    const initialLen = user.authorizedIps.length

    // Remove the IP
    user.authorizedIps = user.authorizedIps.filter(item => item.ip !== targetIp)

    if (user.authorizedIps.length === initialLen) {
      return res.status(404).json({ success: false, message: 'IP not found' })
    }

    // Record in history
    if (!user.ipHistory) {
      user.ipHistory = []
    }
    user.ipHistory.push({
      oldIp: targetIp,
      newIp: null,
      changeType: 'rejected',
      changedBy: req.globalAdmin?.email || 'global-admin',
      reason: 'Admin rejected auto-added IP',
      changedAt: new Date()
    })

    await user.save()

    return res.json({
      success: true,
      message: 'IP rejected and removed',
      authorizedIps: user.authorizedIps
    })
  } catch (err) {
    console.error('reject pending ip error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// PUT /users/:id/disable
router.put('/users/:id/disable', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
    if (!user || user.isDeleted) return res.status(404).json({ success: false, message: 'User not found' })
    user.isActive = false
    await user.save()
    await cancelUserSenderJobs(user._id)
    return res.json({ success: true, message: 'User disabled', user: { id: user._id, isActive: user.isActive } })
  } catch (err) {
    console.error('disable user error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// PUT /users/:id/enable
router.put('/users/:id/enable', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
    if (!user || user.isDeleted) return res.status(404).json({ success: false, message: 'User not found' })
    user.isActive = true
    await user.save()
    return res.json({ success: true, message: 'User enabled', user: { id: user._id, isActive: user.isActive } })
  } catch (err) {
    console.error('enable user error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// PUT /users/:id/notepad - toggle or set notepad feature
router.put('/users/:id/notepad', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const { enabled } = req.body
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ success: false, message: 'Enabled flag required and must be boolean' })
    }
    const user = await User.findById(req.params.id)
    if (!user || user.isDeleted) return res.status(404).json({ success: false, message: 'User not found' })
    user.adminConfig.notepadEnabled = enabled
    await user.save()
    return res.json({
      success: true,
      message: `Notepad feature ${enabled ? 'enabled' : 'disabled'} for user`,
      user: { id: user._id, notepadEnabled: user.adminConfig.notepadEnabled }
    })
  } catch (err) {
    console.error('toggle notepad error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// PUT /users/:id/toggle
router.put('/users/:id/toggle', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
    if (!user || user.isDeleted) return res.status(404).json({ success: false, message: 'User not found' })
    user.isActive = !user.isActive
    await user.save()
    if (!user.isActive) await cancelUserSenderJobs(user._id)
    return res.json({ success: true, message: `User ${user.isActive ? 'enabled' : 'disabled'}`, user: { id: user._id, isActive: user.isActive } })
  } catch (err) {
    console.error('toggle user error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// DELETE /users/:id - Permanently remove a user and associated data
router.delete('/users/:id', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const userId = req.params.id
    const user = await User.findById(userId)
    if (!user) return res.status(404).json({ success: false, message: 'User not found' })

    // Remove user-related collections that still exist after recent cleanup
    const deletions = []
    deletions.push(Note.deleteMany({ userId }))
    deletions.push(EmailLog.deleteMany({ userId }))
    deletions.push(SmsLog.deleteMany({ userId }))
    deletions.push(SorterResult.deleteMany({ userId }))
    deletions.push(SorterJob.deleteMany({ userId }))
    deletions.push(SorterCache.deleteMany({ userId }))
    deletions.push(EmailVerificationJob.deleteMany({ userId }))
    deletions.push(EmailVerificationResult.deleteMany({ userId }))
    deletions.push(SorterLicense.updateMany(
      { product: { $in: LICENSE_PRODUCTS }, $or: [{ redeemedBy: userId }, { assignedTo: userId }] },
      {
        $set: { status: 'Revoked', entitlementActive: false },
        $push: { history: { action: 'Revoked because associated user account was deleted', actor: req.globalAdmin?.email || 'global-admin' } },
      },
    ))
    deletions.push(GlobalLicense.updateMany(
      { $or: [{ redeemedBy: userId }, { assignedTo: userId }], status: { $ne: 'Deleted' } },
      {
        $set: { status: 'Revoked', entitlementActive: false, revokedAt: new Date() },
        $push: { history: { action: 'Revoked because associated user account was deleted', actor: req.globalAdmin?.email || 'global-admin' } },
      },
    ))

    await Promise.all(deletions)
    await cancelUserSenderJobs(userId)

    // Remove any uploaded files for the user (uploads/users/<userId> and uploads/<userId>)
    try {
      const uploadsRoot = getUploadsDirectory()
      const uploadsDir1 = path.join(uploadsRoot, 'users', String(userId))
      const uploadsDir2 = path.join(uploadsRoot, String(userId))
      if (fs.existsSync(uploadsDir1)) {
        await fs.promises.rm(uploadsDir1, { recursive: true, force: true })
      }
      if (fs.existsSync(uploadsDir2)) {
        await fs.promises.rm(uploadsDir2, { recursive: true, force: true })
      }
    } catch (fsErr) {
      console.warn('Error removing user uploads:', fsErr.message)
    }

    // Finally delete the user record
    await User.deleteOne({ _id: userId })

    return res.json({ success: true, message: 'User permanently deleted' })
  } catch (err) {
    console.error('permanent delete user error:', err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

// GET /profile - global admin profile
router.get('/profile', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    return res.json({
      success: true,
      admin: {
        id: req.globalAdmin._id || null,
        email: req.globalAdmin.email,
        isOriginal: req.globalAdmin.isOriginal,
        appPremiumMode: req.globalAdmin.appPremiumMode || false
      }
    })
  } catch (err) {
    console.error('Global admin profile error:', err)
    return res.status(500).json({ success: false, message: 'Unable to fetch profile' })
  }
})

router.get('/sorter-licenses', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const term = normalizeSearch(req.query.q)
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1)
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 100))
    const docs = await SorterLicense.find({ product: { $in: LICENSE_PRODUCTS }, status: { $ne: 'Deleted' } })
      .select('+keyHash')
      .populate('redeemedBy', 'firstName lastName email')
      .populate('assignedTo', 'firstName lastName email')
      .sort({ createdAt: -1 })
      .limit(5000)
      .lean()
    let filtered = docs
    if (term) {
      const productHash = hashLicenseKey(normalizedSearchTerm(term))
      filtered = docs.filter((license) => (
        licenseSearchText(license).includes(term)
        || (productHash && String(license.keyHash || '') === productHash)
      ))
    }
    const total = filtered.length
    const licenses = filtered
      .slice((page - 1) * limit, page * limit)
      .map(({ keyHash, ...license }) => license)
    return res.json({
      success: true,
      licenses,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    })
  } catch (error) {
    console.error('list sorter licenses error:', error)
    return res.status(500).json({ success: false, message: 'Unable to load sorter licenses' })
  }
})

router.post('/sorter-licenses', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const requestedProduct = req.body?.product
    if (requestedProduct && !LICENSE_PRODUCTS.includes(requestedProduct)) {
      return res.status(400).json({ success: false, message: 'Unsupported license product' })
    }
    const product = requestedProduct || PRODUCT_ID
    if (req.body?.expiresAt) {
      return res.status(400).json({ success: false, message: 'Product licenses are lifetime licenses and do not accept an expiry date' })
    }

    if (!mongoose.Types.ObjectId.isValid(req.body?.assignedTo)) {
      return res.status(400).json({ success: false, message: 'Select a registered user for this license' })
    }
    const customer = await User.findOne({
      _id: req.body.assignedTo,
      isDeleted: false,
      isActive: true,
    }).select('_id')
    if (!customer) return res.status(404).json({ success: false, message: 'Assigned customer not found or inactive' })

    const rawKey = generateProductLicenseKey(product)
    const license = await SorterLicense.create({
      product,
      keyHash: hashLicenseKey(rawKey),
      keyId: crypto.randomUUID(),
      maskedKey: maskLicenseKey(rawKey),
      status: 'Generated',
      createdBy: req.globalAdmin?.email || 'global-admin',
      assignedTo: customer._id,
      expiresAt: null,
      history: [
        { action: 'Generated', actor: req.globalAdmin?.email || 'global-admin' },
        { action: 'Assigned', actor: req.globalAdmin?.email || 'global-admin' },
      ],
    })
    return res.status(201).json({
      success: true,
      key: rawKey,
      license: {
        _id: license._id,
        keyId: license.keyId,
        maskedKey: license.maskedKey,
        product: license.product,
        status: license.status,
        createdAt: license.createdAt,
        createdBy: license.createdBy,
        assignedTo: license.assignedTo,
        expiresAt: license.expiresAt,
      },
    })
  } catch (error) {
    console.error('generate sorter license error:', error)
    return res.status(500).json({ success: false, message: 'Unable to generate sorter license key' })
  }
})

router.put('/sorter-licenses/:id/assign', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.body?.assignedTo)) {
      return res.status(400).json({ success: false, message: 'Select a registered user for this license' })
    }
    const customer = await User.findOne({
      _id: req.body.assignedTo,
      isDeleted: false,
      isActive: true,
    }).select('_id')
    if (!customer) return res.status(404).json({ success: false, message: 'Assigned customer not found or inactive' })

    const license = await SorterLicense.findOneAndUpdate(
      {
      _id: req.params.id,
      product: { $in: LICENSE_PRODUCTS },
      status: { $in: ['Generated', 'Active', 'Disabled'] },
      redemptionStatus: 'Unredeemed',
      },
      {
        $set: { assignedTo: customer._id },
        $push: { history: { action: 'Assigned', actor: req.globalAdmin?.email || 'global-admin' } },
      },
      { new: true },
    ).populate('assignedTo', 'firstName lastName email')
    if (!license) return res.status(409).json({ success: false, message: 'Only unused licenses can be assigned or reassigned' })
    return res.json({ success: true, license })
  } catch (error) {
    console.error('assign product license error:', error)
    return res.status(500).json({ success: false, message: 'Unable to assign product license' })
  }
})

router.put('/sorter-licenses/:id/activate', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const license = await SorterLicense.findOne({ _id: req.params.id, product: { $in: LICENSE_PRODUCTS } })
    if (!license) return res.status(404).json({ success: false, message: 'Sorter license not found' })
    if (!['Generated', 'Disabled'].includes(license.status) || license.redemptionStatus !== 'Unredeemed') {
      return res.status(409).json({ success: false, message: 'Only unused generated or disabled keys can be activated' })
    }
    if (license.expiresAt && license.expiresAt <= new Date()) {
      license.status = 'Expired'
      license.history.push({ action: 'Expired', actor: req.globalAdmin?.email || 'global-admin' })
      await license.save()
      return res.status(409).json({ success: false, message: 'Expired keys cannot be activated' })
    }
    license.status = 'Active'
    license.entitlementActive = false
    license.history.push({ action: 'Activated', actor: req.globalAdmin?.email || 'global-admin' })
    await license.save()
    return res.json({
      success: true,
      license: {
        _id: license._id,
        keyId: license.keyId,
        maskedKey: license.maskedKey,
        product: license.product,
        status: license.status,
        redemptionStatus: license.redemptionStatus,
        entitlementActive: license.entitlementActive,
        expiresAt: license.expiresAt,
        updatedAt: license.updatedAt,
      },
    })
  } catch (error) {
    console.error('activate sorter license error:', error)
    return res.status(500).json({ success: false, message: 'Unable to activate sorter license' })
  }
})

router.put('/sorter-licenses/:id/disable', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const license = await SorterLicense.findOneAndUpdate(
      { _id: req.params.id, product: { $in: LICENSE_PRODUCTS }, status: { $nin: ['Deleted', 'Revoked', 'Expired'] } },
      {
        $set: { status: 'Disabled', entitlementActive: false },
        $push: { history: { action: 'Disabled', actor: req.globalAdmin?.email || 'global-admin' } },
      },
      { new: true },
    ).select('-keyHash')
    if (!license) return res.status(404).json({ success: false, message: 'Eligible sorter license not found' })
    if (license.product === SENDER_PRODUCT_ID) await cancelSenderJobsIfNoEntitlement(license.redeemedBy)
    return res.json({ success: true, license })
  } catch (error) {
    console.error('disable sorter license error:', error)
    return res.status(500).json({ success: false, message: 'Unable to disable sorter license' })
  }
})

router.put('/sorter-licenses/:id/revoke', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const license = await SorterLicense.findOneAndUpdate(
      { _id: req.params.id, product: { $in: LICENSE_PRODUCTS }, status: { $nin: ['Deleted', 'Revoked', 'Expired'] } },
      {
        $set: { status: 'Revoked', entitlementActive: false },
        $push: { history: { action: 'Revoked', actor: req.globalAdmin?.email || 'global-admin' } },
      },
      { new: true },
    ).select('-keyHash')
    if (!license) return res.status(404).json({ success: false, message: 'Revocable product license not found' })
    if (license.product === SENDER_PRODUCT_ID) await cancelSenderJobsIfNoEntitlement(license.redeemedBy)
    return res.json({ success: true, license })
  } catch (error) {
    console.error('revoke product license error:', error)
    return res.status(500).json({ success: false, message: 'Unable to revoke product license' })
  }
})

router.put('/sorter-licenses/:id/reactivate', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const license = await SorterLicense.findOne({
      _id: req.params.id,
      product: { $in: LICENSE_PRODUCTS },
      status: 'Disabled',
    })
    if (!license) return res.status(404).json({ success: false, message: 'Disabled product license not found' })
    if (license.expiresAt && license.expiresAt <= new Date()) {
      license.status = 'Expired'
      license.history.push({ action: 'Expired', actor: req.globalAdmin?.email || 'global-admin' })
      await license.save()
      return res.status(409).json({ success: false, message: 'Expired licenses cannot be enabled' })
    }
    license.status = license.redemptionStatus === 'Redeemed' ? 'Redeemed' : 'Active'
    license.entitlementActive = license.redemptionStatus === 'Redeemed'
    license.history.push({ action: 'Reactivated', actor: req.globalAdmin?.email || 'global-admin' })
    await license.save()
    return res.json({ success: true, license: license.toObject({ transform: (_doc, value) => { delete value.keyHash; return value } }) })
  } catch (error) {
    console.error('reactivate product license error:', error)
    return res.status(500).json({ success: false, message: 'Unable to reactivate product license' })
  }
})

router.put('/sorter-licenses/:id/regenerate', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const license = await SorterLicense.findOne({
      _id: req.params.id,
      product: { $in: LICENSE_PRODUCTS },
      status: { $nin: ['Deleted', 'Revoked'] },
    })
    if (!license) return res.status(404).json({ success: false, message: 'Eligible product license not found' })

    const previousOwner = license.redeemedBy
    const rawKey = generateProductLicenseKey(license.product)
    license.keyHash = hashLicenseKey(rawKey)
    license.keyId = crypto.randomUUID()
    license.maskedKey = maskLicenseKey(rawKey)
    license.status = 'Active'
    license.redemptionStatus = 'Unredeemed'
    license.entitlementActive = false
    license.redeemedBy = null
    license.redeemedAt = null
    license.deletedAt = null
    license.history.push({ action: 'Key regenerated; previous key invalidated', actor: req.globalAdmin?.email || 'global-admin' })
    await license.save()
    if (previousOwner) await cancelSenderJobsIfNoEntitlement(previousOwner)
    return res.json({
      success: true,
      key: rawKey,
      license: license.toObject({ transform: (_doc, value) => { delete value.keyHash; return value } }),
    })
  } catch (error) {
    console.error('regenerate product license error:', error)
    return res.status(500).json({ success: false, message: 'Unable to regenerate product license key' })
  }
})

router.delete('/sorter-licenses/:id', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const license = await SorterLicense.findOneAndUpdate(
      { _id: req.params.id, product: { $in: LICENSE_PRODUCTS }, status: { $ne: 'Deleted' } },
      {
        $set: { status: 'Deleted', entitlementActive: false, deletedAt: new Date() },
        $push: { history: { action: 'Deleted', actor: req.globalAdmin?.email || 'global-admin' } },
      },
      { new: true },
    ).select('-keyHash')
    if (!license) return res.status(404).json({ success: false, message: 'Sorter license not found' })
    if (license.product === SENDER_PRODUCT_ID) await cancelSenderJobsIfNoEntitlement(license.redeemedBy)
    return res.json({ success: true, license })
  } catch (error) {
    console.error('delete sorter license error:', error)
    return res.status(500).json({ success: false, message: 'Unable to delete sorter license' })
  }
})

router.get('/global-licenses', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const term = normalizeSearch(req.query.q)
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1)
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 100))
    const docs = await GlobalLicense.find({ status: { $ne: 'Deleted' } })
      .select('+keyHash')
      .populate('assignedTo', 'firstName lastName email')
      .populate('redeemedBy', 'firstName lastName email')
      .sort({ createdAt: -1 })
      .limit(5000)
      .lean()
    let filtered = docs
    if (term) {
      const globalHash = hashGlobalLicenseKey(normalizedSearchTerm(term))
      filtered = docs.filter((license) => (
        licenseSearchText(license).includes(term)
        || (globalHash && String(license.keyHash || '') === globalHash)
      ))
    }
    const total = filtered.length
    const licenses = filtered
      .slice((page - 1) * limit, page * limit)
      .map(({ keyHash, ...license }) => license)
    return res.json({
      success: true,
      licenses,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    })
  } catch (error) {
    console.error('list Global Licenses error:', error)
    return res.status(500).json({ success: false, message: 'Unable to load Global Licenses' })
  }
})

router.post('/global-licenses', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.body?.assignedTo)) {
      return res.status(400).json({ success: false, message: 'Select a registered user for this Global License' })
    }
    const customer = await User.findOne({
      _id: req.body.assignedTo,
      isDeleted: false,
      isActive: true,
    }).select('_id')
    if (!customer) return res.status(404).json({ success: false, message: 'Assigned customer not found or inactive' })

    const rawKey = generateGlobalLicenseKey()
    const license = await GlobalLicense.create({
      keyHash: hashGlobalLicenseKey(rawKey),
      keyId: crypto.randomUUID(),
      maskedKey: maskGlobalLicenseKey(rawKey),
      status: 'Generated',
      createdBy: req.globalAdmin?.email || 'global-admin',
      assignedTo: customer._id,
      history: [
        { action: 'Generated', actor: req.globalAdmin?.email || 'global-admin' },
        { action: 'Assigned', actor: req.globalAdmin?.email || 'global-admin' },
      ],
    })
    return res.status(201).json({
      success: true,
      key: rawKey,
      license: {
        _id: license._id,
        keyId: license.keyId,
        maskedKey: license.maskedKey,
        status: license.status,
        redemptionStatus: license.redemptionStatus,
        entitlementActive: license.entitlementActive,
        createdAt: license.createdAt,
        createdBy: license.createdBy,
        assignedTo: license.assignedTo,
      },
    })
  } catch (error) {
    console.error('generate Global License error:', error)
    return res.status(500).json({ success: false, message: 'Unable to generate Global License key' })
  }
})

router.put('/global-licenses/:id/assign', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.body?.assignedTo)) {
      return res.status(400).json({ success: false, message: 'Select a registered user for this Global License' })
    }
    const customer = await User.findOne({
      _id: req.body.assignedTo,
      isDeleted: false,
      isActive: true,
    }).select('_id')
    if (!customer) return res.status(404).json({ success: false, message: 'Assigned customer not found or inactive' })

    const license = await GlobalLicense.findOneAndUpdate(
      {
        _id: req.params.id,
        status: { $in: ['Generated', 'Active', 'Disabled'] },
        redemptionStatus: 'Unredeemed',
      },
      {
        $set: { assignedTo: customer._id },
        $push: { history: { action: 'Assigned', actor: req.globalAdmin?.email || 'global-admin' } },
      },
      { new: true },
    ).select('-keyHash').populate('assignedTo', 'firstName lastName email')
    if (!license) return res.status(409).json({ success: false, message: 'Only unused Global Licenses can be assigned or reassigned' })
    return res.json({ success: true, license })
  } catch (error) {
    console.error('assign Global License error:', error)
    return res.status(500).json({ success: false, message: 'Unable to assign Global License' })
  }
})

router.put('/global-licenses/:id/activate', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const license = await GlobalLicense.findOne({
      _id: req.params.id,
      status: { $in: ['Generated', 'Disabled'] },
      redemptionStatus: 'Unredeemed',
    })
    if (!license) return res.status(409).json({ success: false, message: 'Only unused generated Global License keys can be activated' })
    license.status = 'Active'
    license.statusBeforeDisable = null
    license.entitlementActive = false
    license.history.push({ action: 'Activated', actor: req.globalAdmin?.email || 'global-admin' })
    await license.save()
    return res.json({ success: true, license: license.toObject({ transform: (_doc, value) => { delete value.keyHash; return value } }) })
  } catch (error) {
    console.error('activate Global License error:', error)
    return res.status(500).json({ success: false, message: 'Unable to activate Global License' })
  }
})

router.put('/global-licenses/:id/disable', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const license = await GlobalLicense.findOne({
      _id: req.params.id,
      status: { $nin: ['Deleted', 'Revoked', 'Disabled'] },
    })
    if (!license) return res.status(404).json({ success: false, message: 'Eligible Global License not found' })
    license.statusBeforeDisable = license.status
    license.status = 'Disabled'
    license.entitlementActive = false
    license.history.push({ action: 'Disabled', actor: req.globalAdmin?.email || 'global-admin' })
    await license.save()
    if (license.redeemedBy) await cancelSenderJobsIfNoEntitlement(license.redeemedBy)
    return res.json({ success: true, license: license.toObject({ transform: (_doc, value) => { delete value.keyHash; return value } }) })
  } catch (error) {
    console.error('disable Global License error:', error)
    return res.status(500).json({ success: false, message: 'Unable to disable Global License' })
  }
})

router.put('/global-licenses/:id/reactivate', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const license = await GlobalLicense.findOne({ _id: req.params.id, status: 'Disabled' })
    if (!license) return res.status(404).json({ success: false, message: 'Disabled Global License not found' })
    const restoredStatus = license.statusBeforeDisable || (license.redemptionStatus === 'Redeemed' ? 'Redeemed' : 'Active')
    license.status = restoredStatus
    license.statusBeforeDisable = null
    license.entitlementActive = Boolean(
      restoredStatus === 'Redeemed'
      && license.redemptionStatus === 'Redeemed'
      && String(license.redeemedBy) === String(license.assignedTo),
    )
    license.history.push({ action: 'Reactivated', actor: req.globalAdmin?.email || 'global-admin' })
    await license.save()
    return res.json({ success: true, license: license.toObject({ transform: (_doc, value) => { delete value.keyHash; return value } }) })
  } catch (error) {
    console.error('reactivate Global License error:', error)
    return res.status(500).json({ success: false, message: 'Unable to reactivate Global License' })
  }
})

router.put('/global-licenses/:id/revoke', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const license = await GlobalLicense.findOne({
      _id: req.params.id,
      status: { $nin: ['Deleted', 'Revoked'] },
    })
    if (!license) return res.status(404).json({ success: false, message: 'Revocable Global License not found' })
    license.status = 'Revoked'
    license.statusBeforeDisable = null
    license.entitlementActive = false
    license.revokedAt = new Date()
    license.history.push({ action: 'Revoked', actor: req.globalAdmin?.email || 'global-admin' })
    await license.save()
    if (license.redeemedBy) await cancelSenderJobsIfNoEntitlement(license.redeemedBy)
    return res.json({ success: true, license: license.toObject({ transform: (_doc, value) => { delete value.keyHash; return value } }) })
  } catch (error) {
    console.error('revoke Global License error:', error)
    return res.status(500).json({ success: false, message: 'Unable to revoke Global License' })
  }
})

router.delete('/global-licenses/:id', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const license = await GlobalLicense.findOne({ _id: req.params.id, status: { $ne: 'Deleted' } })
    if (!license) return res.status(404).json({ success: false, message: 'Global License not found' })
    license.status = 'Deleted'
    license.statusBeforeDisable = null
    license.entitlementActive = false
    license.deletedAt = new Date()
    license.history.push({ action: 'Deleted', actor: req.globalAdmin?.email || 'global-admin' })
    await license.save()
    if (license.redeemedBy) await cancelSenderJobsIfNoEntitlement(license.redeemedBy)
    return res.json({ success: true, license: license.toObject({ transform: (_doc, value) => { delete value.keyHash; return value } }) })
  } catch (error) {
    console.error('delete Global License error:', error)
    return res.status(500).json({ success: false, message: 'Unable to delete Global License' })
  }
})

router.put('/global-licenses/:id/regenerate', authenticateToken, requireGlobalAdmin, async (req, res) => {
  try {
    const license = await GlobalLicense.findOne({ _id: req.params.id, status: { $ne: 'Deleted' } })
    if (!license) return res.status(404).json({ success: false, message: 'Global License not found' })

    const previousOwner = license.redeemedBy
    const rawKey = generateGlobalLicenseKey()
    license.keyHash = hashGlobalLicenseKey(rawKey)
    license.keyId = crypto.randomUUID()
    license.maskedKey = maskGlobalLicenseKey(rawKey)
    license.status = 'Active'
    license.statusBeforeDisable = null
    license.redemptionStatus = 'Unredeemed'
    license.entitlementActive = false
    license.redeemedBy = null
    license.redeemedAt = null
    license.revokedAt = null
    license.deletedAt = null
    license.history.push({ action: 'Key regenerated; previous key invalidated', actor: req.globalAdmin?.email || 'global-admin' })
    await license.save()
    if (previousOwner) await cancelSenderJobsIfNoEntitlement(previousOwner)
    return res.json({
      success: true,
      key: rawKey,
      license: license.toObject({ transform: (_doc, value) => { delete value.keyHash; return value } }),
    })
  } catch (error) {
    console.error('regenerate Global License error:', error)
    return res.status(500).json({ success: false, message: 'Unable to regenerate Global License key' })
  }
})

module.exports = router















// import express from 'express'
// import crypto from 'crypto'
// import jwt from 'jsonwebtoken'
// import fs from 'fs'
// import path from 'path'
// import User from '../models/User.js'
// import GlobalAdmin from '../models/GlobalAdmin.js'
// import Note from '../models/Note.js'
// import EmailLog from '../models/EmailLog.js'
// import SmsLog from '../models/SmsLog.js'
// import { authenticateToken, requireGlobalAdmin } from '../middleware/auth.js'

// const router = express.Router()

// // Helper: generate random email/password
// const generateCredentials = () => {
//   const rand = crypto.randomBytes(6).toString('hex')
//   const email = `user-${rand}@inboxguaranteed.com`
//   const password = crypto.randomBytes(8).toString('hex')
//   return { email, password }
// }

// // POST /login - Global admin login
// router.post('/login', async (req, res) => {
//   try {
//     const { email, password, resetCode } = req.body

//     // Validate inputs
//     if (!email || !password) {
//       return res.status(400).json({ success: false, message: 'Email and password are required' })
//     }

//     // Find global admin by email
//     const admin = await GlobalAdmin.findOne({ email: email.toLowerCase() })
//     if (!admin) {
//       return res.status(401).json({ success: false, message: 'Invalid email or password' })
//     }

//     // Check if account is locked
//     if (admin.isLocked()) {
//       return res.status(429).json({ success: false, message: 'Account is locked. Try again later.' })
//     }

//     // Verify password
//     const isPasswordValid = await admin.comparePassword(password)
//     if (!isPasswordValid) {
//       // Increment login attempts
//       await admin.incLoginAttempts()
//       return res.status(401).json({ success: false, message: 'Invalid email or password' })
//     }

//     // Reset login attempts on successful login
//     if (admin.loginAttempts > 0) {
//       await admin.resetLoginAttempts()
//     }

//     // Update last login
//     admin.lastLogin = new Date()
//     await admin.save()

//     // Generate JWT token
//     const token = jwt.sign(
//       { adminId: admin._id, email: admin.email, type: 'global-admin' },
//       process.env.JWT_SECRET,
//       { expiresIn: '7d' }
//     )

//     return res.json({
//       success: true,
//       message: 'Global admin login successful',
//       token,
//       admin: {
//         id: admin._id,
//         email: admin.email,
//         isOriginal: admin.isOriginal,
//         appPremiumMode: admin.appPremiumMode
//       }
//     })
//   } catch (err) {
//     console.error('Global admin login error:', err)
//     return res.status(500).json({ success: false, message: 'Login failed', error: err.message })
//   }
// })

// // POST /create-user
// router.post('/create-user', authenticateToken, requireGlobalAdmin, async (req, res) => {
//   try {
//     const { firstName, lastName } = req.body
//     if (!firstName || !lastName) return res.status(400).json({ success: false, message: 'First and last name required' })

//     const { email, password } = generateCredentials()

//     const user = new User({
//       firstName: firstName.trim(),
//       lastName: lastName.trim(),
//       email: email.toLowerCase(),
//       password: password,
//       isEmailConfirmed: true,
//       isActive: true
//     })

//     await user.save()

//     return res.json({
//       success: true,
//       message: 'User created',
//       user: {
//         id: user._id,
//         firstName: user.firstName,
//         lastName: user.lastName,
//         email: user.email,
//         password // plain password returned once
//       }
//     })
//   } catch (err) {
//     console.error('create-user error:', err)
//     if (err.code === 11000) return res.status(400).json({ success: false, message: 'Email already exists' })
//     return res.status(500).json({ success: false, message: err.message })
//   }
// })

// // GET /users
// router.get('/users', authenticateToken, requireGlobalAdmin, async (req, res) => {
//   try {
//     const users = await User.find({ isDeleted: false }).select('firstName lastName email isActive createdAt').sort({ createdAt: -1 })
//     return res.json({ success: true, users })
//   } catch (err) {
//     console.error('fetch users error:', err)
//     return res.status(500).json({ success: false, message: err.message })
//   }
// })

// // PUT /users/:id/disable
// router.put('/users/:id/disable', authenticateToken, requireGlobalAdmin, async (req, res) => {
//   try {
//     const user = await User.findById(req.params.id)
//     if (!user || user.isDeleted) return res.status(404).json({ success: false, message: 'User not found' })
//     user.isActive = false
//     await user.save()
//     return res.json({ success: true, message: 'User disabled', user: { id: user._id, isActive: user.isActive } })
//   } catch (err) {
//     console.error('disable user error:', err)
//     return res.status(500).json({ success: false, message: err.message })
//   }
// })

// // PUT /users/:id/enable
// router.put('/users/:id/enable', authenticateToken, requireGlobalAdmin, async (req, res) => {
//   try {
//     const user = await User.findById(req.params.id)
//     if (!user || user.isDeleted) return res.status(404).json({ success: false, message: 'User not found' })
//     user.isActive = true
//     await user.save()
//     return res.json({ success: true, message: 'User enabled', user: { id: user._id, isActive: user.isActive } })
//   } catch (err) {
//     console.error('enable user error:', err)
//     return res.status(500).json({ success: false, message: err.message })
//   }
// })

// // PUT /users/:id/toggle
// router.put('/users/:id/toggle', authenticateToken, requireGlobalAdmin, async (req, res) => {
//   try {
//     const user = await User.findById(req.params.id)
//     if (!user || user.isDeleted) return res.status(404).json({ success: false, message: 'User not found' })
//     user.isActive = !user.isActive
//     await user.save()
//     return res.json({ success: true, message: `User ${user.isActive ? 'enabled' : 'disabled'}`, user: { id: user._id, isActive: user.isActive } })
//   } catch (err) {
//     console.error('toggle user error:', err)
//     return res.status(500).json({ success: false, message: err.message })
//   }
// })

// // DELETE /users/:id - Permanently remove a user and associated data
// router.delete('/users/:id', authenticateToken, requireGlobalAdmin, async (req, res) => {
//   try {
//     const userId = req.params.id
//     const user = await User.findById(userId)
//     if (!user) return res.status(404).json({ success: false, message: 'User not found' })

//     // Remove user-related collections that still exist after recent cleanup
//     const deletions = []
//     deletions.push(Note.deleteMany({ userId }))
//     deletions.push(EmailLog.deleteMany({ userId }))
//     deletions.push(SmsLog.deleteMany({ userId }))

//     await Promise.all(deletions)

//     // Remove any uploaded files for the user (uploads/users/<userId> and uploads/<userId>)
//     try {
//       const uploadsDir1 = path.join(process.cwd(), 'uploads', 'users', String(userId))
//       const uploadsDir2 = path.join(process.cwd(), 'uploads', String(userId))
//       if (fs.existsSync(uploadsDir1)) {
//         await fs.promises.rm(uploadsDir1, { recursive: true, force: true })
//       }
//       if (fs.existsSync(uploadsDir2)) {
//         await fs.promises.rm(uploadsDir2, { recursive: true, force: true })
//       }
//     } catch (fsErr) {
//       console.warn('Error removing user uploads:', fsErr.message)
//     }

//     // Finally delete the user record
//     await User.deleteOne({ _id: userId })

//     return res.json({ success: true, message: 'User permanently deleted' })
//   } catch (err) {
//     console.error('permanent delete user error:', err)
//     return res.status(500).json({ success: false, message: err.message })
//   }
// })

// export default router
