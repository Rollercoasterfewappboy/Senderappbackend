



const express = require('express');
const multer = require('multer');
const nodemailer = require('nodemailer');

/*
 * CRITICAL EMAIL HTML RENDERING GUIDELINES
 * --------------------------------------------------
 * - HTML MUST be sent raw, unescaped, and un-sanitized.
 *   Avoid any calls to escape(), sanitize(), res.send(html) or
 *   template engine escaping (e.g. handlebars {{html}}).
 * - When using a templating system that auto-escapes, use
 *   triple braces ({{{html}}}) or equivalent to prevent escaping.
 * - NEVER concatenate HTML strings inline.  Use fixed template
 *   functions or build complete documents with template literals.
 * - Ensure <a> tags are not broken (no missing quotes, no
 *   line breaks inside attributes, no escaped characters).
 *   A broken <a> tag will cause CSS styles to render as text.
 * - Always send email as multipart/alternative with separate
 *   text and html parts; do not embed HTML inside the text field.
 * - Log final HTML before sending to detect any corruption early.
 *
 * Failure to follow these rules will result in rendering bugs where
 * CSS appears as visible text and buttons are malformed in inboxes.
 */

const { authenticateToken, requireUser, requireAuthorizedIp } = require('../middleware/auth.js');
const EmailProvider = require('../models/EmailProvider.js');
const EmailLog = require('../models/EmailLog.js');
const SmtpLog = require('../models/SmtpLog.js');
const { sendEmailWithProvider, decodeHtmlEntities, closeSmtpTransports } = require('../utils/emailSenders.js');
const { createOperationController, createOperationRegistry } = require('../utils/operationController.js');
// HTML-to-plain-text conversion is no longer performed by the backend.
// import { htmlToPlainText } from '../utils/htmlSanitizer.js';
const { generateProfessionalEmailTemplate, validateEmailHtml, extractBodyContent } = require('../utils/emailTemplates.js');
const { SUBJECT_MODES, getSubjectModeFromString, generateProfessionalSubject, normalizeSubject } = require('../utils/subjectGenerator.js');
const { normalizeFromEmailMode, normalizeFromNameSelectionMode, selectSenderIdentity, FROM_EMAIL_MODES, FROM_NAME_MODES } = require('../utils/fromEmailSelection.js');
// The following imports were required when we were performing CSS inlining
// and HTML sanitization.  The requirements have changed: we now pass the
// sender-provided HTML through untouched, exactly the same way the standalone
// sender script does.  All processing/inlining logic has been removed, so
// these modules are no longer used.
// validation helper was previously imported but is no longer required
// since we no longer mutate or inspect HTML.  The sender is expected
// to provide valid email-ready HTML.

// NOTE: cssInliner and emailCssProcessor imports were intentionally dropped.
const placeholderService = require('../services/placeholderService.js');
const path = require('path');
const fs = require('fs');
const { getAttachmentsDirectory } = require('../utils/storagePaths.js');
const cloudinary = require('cloudinary');
const crypto = require('crypto');
const SendingJob = require('../models/SendingJob.js');
const { startSendingJob, cancelSendingJob } = require('../services/sendingJobs.js');
const {
  clearPriorActiveEmailFailures,
  createRecipientsForJob,
} = require('../services/sendingRecipients.js');
const { DEFAULT_SMTP_CONFIG, normalizeSmtpConfig } = require('../utils/smtpConfiguration.js');
const {
  SENDER_PRODUCT_ID,
  requireProductEntitlement,
} = require('../services/sorterLicensing.js');

const router = express.Router();
const operationRegistry = createOperationRegistry();
const requireSenderLicense = requireProductEntitlement(SENDER_PRODUCT_ID, 'Sender License', 'SENDER_LICENSE_REQUIRED');

async function getEmailSendingSettingsSnapshot(userId, smtpConfigId) {
  const provider = await EmailProvider.findOne({ userId });
  if (!provider) return null;
  if (provider.provider !== 'smtp') {
    return { provider: provider.provider };
  }
  const configs = Array.isArray(provider.smtp) ? provider.smtp : (provider.smtp ? [provider.smtp] : []);
  if (!smtpConfigId) {
    return {
      provider: 'smtp',
      rotationMode: 'auto',
      smtpConfigs: configs
        .filter(config => config.enabled !== false)
        .map(config => normalizeSmtpConfig(typeof config.toObject === 'function' ? config.toObject() : config)),
    };
  }
  const enabled = smtpConfigId
    ? configs.find(config => String(config._id) === String(smtpConfigId) && config.enabled !== false)
    : configs.find(config => config.enabled !== false);
  if (!enabled) return { provider: 'smtp', smtp: null, smtpConfigId };
  const enabledObject = typeof enabled.toObject === 'function' ? enabled.toObject() : enabled;
  return { provider: 'smtp', smtp: normalizeSmtpConfig(enabledObject), smtpConfigId: String(enabled._id), rotationMode: 'single' };
}

// Configure Cloudinary from env
cloudinary.v2.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// =====================
// PROFESSIONAL PLACEHOLDER SYSTEM (like high-volume senders)
// =====================
// Supports placeholders like {RECIPIENT_NAME}, {RECIPIENT_EMAIL}, etc.
// All placeholders are replaced using simple regex substitution

function capitalize(str) {
  if (str && typeof str === 'string') {
    return str.charAt(0).toUpperCase() + str.slice(1);
  }
  return str;
}

// =====================
// PLACEHOLDER VALUE GENERATORS
// =====================

// Generate random 10-digit number
function generateRandom10DigitNumber() {
  return Math.floor(1000000000 + Math.random() * 9000000000).toString();
}

// Normalize filenames to avoid invalid extensions (Resend rejects ".com" etc)
function normalizeFilename(name, contentType) {
  if (!name) return name;
  let clean = name.replace(/[\/]/g, '_').replace(/\s+/g, '_');
  // remove characters that may cause provider errors
  clean = clean.replace(/@/g, '_');
  // strip problematic trailing tokens from raw curly placeholders
  clean = clean.replace(/\.com$/i, '').replace(/\.net$/i, '');
  const mapping = {
    'application/pdf': 'pdf',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'application/msword': 'doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  };
  const ext = mapping[contentType];
  if (ext) {
    // if the cleaned name doesn’t already end in the correct extension, append it
    if (!clean.toLowerCase().endsWith('.' + ext)) {
      clean = clean + '.' + ext;
    }
  }
  // trim any trailing period left behind
  clean = clean.replace(/\.$/, '');
  return clean;
}

// Generate random string (7-10 chars, alphanumeric)
function generateRandomString() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const len = 7 + Math.floor(Math.random() * 4);
  let result = '';
  for (let i = 0; i < len; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

// Generate random MD5 hash
function generateRandomMD5() {
  return crypto.createHash('md5').update(Math.random().toString()).digest('hex');
}

// Generate random path
function generateRandomPath() {
  const segments = ['user', 'data', 'files', 'documents', 'assets', 'media', 'uploads'];
  const randomSegments = [];
  const length = 2 + Math.floor(Math.random() * 3);
  for (let i = 0; i < length; i++) {
    randomSegments.push(segments[Math.floor(Math.random() * segments.length)] + Math.floor(Math.random() * 1000));
  }
  return '/' + randomSegments.join('/');
}

// Generate random tracking link
function generateRandomLink() {
  const baseUrl = 'https://example.com/track';
  const trackId = Math.random().toString(36).substring(2, 8) + Math.random().toString(36).substring(2, 8);
  return `${baseUrl}/${trackId}`;
}

// Generate fake company name
function generateFakeCompanyName() {
  const prefixes = ['Tech', 'Data', 'Digital', 'Smart', 'Cloud', 'Web', 'Cyber', 'Next', 'Prime', 'Ultra', 'Pro', 'Mega', 'Elite'];
  const suffixes = ['Nova', 'Solutions', 'Systems', 'Labs', 'Hub', 'Works', 'Wave', 'Stream', 'Tech', 'Sync', 'Flow', 'Link', 'Direct'];
  const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
  const suffix = suffixes[Math.floor(Math.random() * suffixes.length)];
  return `${prefix}${suffix}`;
}

// Generate fake company email
function generateFakeCompanyEmail() {
  const companyName = generateFakeCompanyName();
  const domains = ['com', 'net', 'io', 'co', 'org', 'us'];
  const domain = domains[Math.floor(Math.random() * domains.length)];
  return `contact@${companyName.toLowerCase()}.${domain}`;
}

// Generate fake company full info
function generateFakeCompanyEmailAndFullName() {
  const firstNames = ['John', 'Jane', 'Michael', 'Sarah', 'James', 'Emily', 'David', 'Lisa', 'Robert', 'Jennifer'];
  const lastNames = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez'];
  const firstName = firstNames[Math.floor(Math.random() * firstNames.length)];
  const lastName = lastNames[Math.floor(Math.random() * lastNames.length)];
  const email = generateFakeCompanyEmail();
  return `${firstName} ${lastName} <${email}>`;
}

// Encode email in Base64
function encodeBase64(str) {
  return Buffer.from(str).toString('base64');
}

function replaceBracedPlaceholders(content, placeholders) {
  if (!content || typeof content !== 'string') return content;
  let replacedContent = content;
  for (const [placeholder, value] of Object.entries(placeholders)) {
    const regex = new RegExp(`{${placeholder}}`, 'g');
    replacedContent = replacedContent.replace(regex, String(value || ''));
  }
  return replacedContent;
}

function parseAnalysisPayload(rawAnalysis) {
  if (!rawAnalysis) return null;
  if (typeof rawAnalysis === 'object') return rawAnalysis;
  if (typeof rawAnalysis !== 'string') return null;
  try {
    return JSON.parse(rawAnalysis);
  } catch (error) {
    console.warn('[Email Send] Failed to parse analysis payload:', error.message);
    return null;
  }
}

// Multer setup for attachments
const attachmentsDirectory = getAttachmentsDirectory();
const upload = multer({ dest: attachmentsDirectory });


// Helper function to inject image into HTML body
function injectImageIntoHtml(htmlContent, bodyImageData, placeholders = {}) {
  if (!bodyImageData) return htmlContent;

  try {
    const imageObj = typeof bodyImageData === 'string' ? JSON.parse(bodyImageData) : bodyImageData;
    let src = imageObj.url || imageObj.base64 || imageObj.src;
    let link = imageObj.link;

    if (!src) return htmlContent;

    // Replace any braced placeholders in src and link using the provided placeholders map
    try {
      if (typeof src === 'string' && Object.keys(placeholders || {}).length > 0) {
        src = replaceBracedPlaceholders(src, placeholders);
      }
    } catch (e) {
      console.warn('[Email Send] Failed to replace placeholders in image src:', e.message);
    }

    try {
      if (typeof link === 'string' && Object.keys(placeholders || {}).length > 0) {
        link = replaceBracedPlaceholders(link, placeholders);
      }
    } catch (e) {
      console.warn('[Email Send] Failed to replace placeholders in image link:', e.message);
    }

    // Create image HTML with optional link wrapping
    let imageHtml = `<img src="${src}" alt="Email image" style="max-width: 100%; height: auto; display: block; margin: 1em auto;" />`;

    if (link) {
      imageHtml = `<a href="${link}" style="text-decoration: none;"><div>${imageHtml}</div></a>`;
    }

    // Inject image: if htmlContent is empty, just return the image; otherwise append with spacing
    if (!htmlContent || htmlContent.trim().length === 0) {
      return imageHtml;
    }
    return `${htmlContent}\n<br />\n${imageHtml}`;
  } catch (e) {
    console.warn('[Email Send] Failed to parse bodyImage:', e.message);
    return htmlContent;
  }
}

// **HTML HELPER FUNCTIONS REMOVED**
// The previous implementation contained several helper routines that
// manipulated or validated HTML (`extractQuillContent`,
// `validateAndCleanHtmlForEmail`, `ensureHtmlStructure`, `applyBodyStyling`).
// These were used to try to make the HTML safe for email clients, wrap
// partial fragments, strip Quill wrappers, etc.  Per the latest requirement
// the backend no longer touches or inspects HTML; whatever string is sent by
// the client is forwarded directly to the email provider.  To avoid accidental
// invocation we have removed all of that code from this file.

// If you need a reference to the old logic it is available in the git
// history or documentation files; do not reintroduce any HTML processing
// unless there is a compelling new requirement.

// ensureHtmlStructure logic removed – HTML handling is now completely delegated
// to the sender.  Content is forwarded exactly as provided without any
// wrapping, validation, or templating.  The old implementation lived here but
// has been deleted to avoid confusion.

// applyBodyStyling removed: HTML is passed through without any additional spacing or alignment wrappers.
// Save or update email provider settings
// When users supply SMTP configuration we also run a quick connection
// verification to catch typos/blocked ports before they attempt to send.
router.post('/settings', authenticateToken, requireUser, async (req, res) => {
  try {
    const { provider, smtp, aws, resend, fromEmail, subjectMode, fromNameSelectionMode, fromEmailSelectionMode, senderIdentities } = req.body;
    const userId = req.user._id;

    console.log('[emailSettings] POST /settings called, provider=', provider);
    if (provider === 'smtp' && smtp) {
      const sample = Array.isArray(smtp) ? smtp[0] : smtp;
      console.log('[emailSettings] SMTP settings provided (sample):', {
        host: sample?.host,
        port: sample?.port,
        encryption: sample?.encryption,
        requireAuth: sample?.requireAuth,
      });
    }

    // Save settings without blocking on SMTP verification.
    // Users can test connections separately using POST /settings/test endpoint.
    let doc = await EmailProvider.findOne({ userId });
    if (!doc) doc = new EmailProvider({ userId });
    doc.provider = provider;

    // Normalize SMTP config to array (supports legacy object format)
    if (provider === 'smtp') {
      const currentSmtp = Array.isArray(doc.smtp) ? doc.smtp : [];
      const currentById = new Map(currentSmtp.map((config) => [String(config._id), config]));
      const suppliedConfigs = Array.isArray(smtp) ? smtp : smtp && typeof smtp === 'object' ? [smtp] : [];
      try {
        doc.smtp = suppliedConfigs.map((config) => {
          const normalized = normalizeSmtpConfig(config);
          const previous = config._id ? currentById.get(String(config._id)) : null;
          return {
            ...DEFAULT_SMTP_CONFIG,
            ...normalized,
            _id: previous?._id || config._id || undefined,
            ...(previous ? { lastSubmissionAt: previous.lastSubmissionAt } : {}),
          };
        });
      } catch (validationError) {
        return res.status(400).json({ success: false, message: validationError.message });
      }
    } else {
      // For non-SMTP providers, keep any existing SMTP configs intact in case user switches back later
      doc.smtp = doc.smtp || [];
    }

    doc.aws = aws || {};
    doc.resend = resend || {};
    doc.fromEmail = fromEmail || '';
    if (fromNameSelectionMode) {
      const mode = normalizeFromNameSelectionMode(fromNameSelectionMode);
      doc.fromNameSelectionMode = mode;
    } else if (fromEmailSelectionMode) {
      const legacyMode = normalizeFromNameSelectionMode(fromEmailSelectionMode);
      doc.fromNameSelectionMode = legacyMode;
    }
    if (fromEmailSelectionMode) {
      const mode = normalizeFromEmailMode(fromEmailSelectionMode);
      doc.fromEmailSelectionMode = mode;
    }
    if (subjectMode) {
      const mode = getSubjectModeFromString(String(subjectMode).trim());
      doc.subjectMode = mode;
    }
    if (Array.isArray(senderIdentities)) {
      doc.senderIdentities = senderIdentities.map((identity) => ({
        email: String(identity?.email || '').trim(),
        name: String(identity?.name || '').trim(),
        department: String(identity?.department || '').trim(),
        role: String(identity?.role || '').trim(),
        verified: identity?.verified !== false,
        isActive: identity?.isActive !== false,
        default: identity?.default === true,
      })).filter((identity) => identity.email);
    }
    doc.updatedAt = new Date();
    console.log('[emailSettings] Saving EmailProvider for user:', userId);
    await doc.save();
    closeSmtpTransports(String(doc._id));
    console.log('[emailSettings] EmailProvider saved for user:', userId, 'provider:', doc.provider);

    // Return the updated settings so the frontend can update its state
    const toSmtpSettings = (cfg) => ({
      _id: cfg?._id ? String(cfg._id) : undefined,
      name: cfg?.name || '',
      enabled: typeof cfg?.enabled === 'boolean' ? cfg.enabled : true,
      host: cfg?.host || '',
      port: cfg?.port || '',
      username: cfg?.username || '',
      password: cfg?.password || '',
      encryption: cfg?.encryption || 'ssl',
      requireAuth: typeof cfg?.requireAuth === 'boolean' ? cfg.requireAuth : true,
      multithreadingEnabled: cfg?.multithreadingEnabled === true,
      threadCount: cfg?.threadCount ?? DEFAULT_SMTP_CONFIG.threadCount,
      maxConcurrentConnections: cfg?.maxConcurrentConnections ?? DEFAULT_SMTP_CONFIG.maxConcurrentConnections,
      connectionTimeout: cfg?.connectionTimeout ?? DEFAULT_SMTP_CONFIG.connectionTimeout,
      autoAdjustThreads: cfg?.autoAdjustThreads === true,
      sendingDelayEnabled: cfg?.sendingDelayEnabled === true,
      sendingDelay: cfg?.sendingDelay ?? DEFAULT_SMTP_CONFIG.sendingDelay,
      sendingDelayUnit: cfg?.sendingDelayUnit || DEFAULT_SMTP_CONFIG.sendingDelayUnit,
      delayScope: cfg?.delayScope || DEFAULT_SMTP_CONFIG.delayScope,
      randomizedDelayEnabled: cfg?.randomizedDelayEnabled === true,
      minimumDelay: cfg?.minimumDelay ?? DEFAULT_SMTP_CONFIG.minimumDelay,
      maximumDelay: cfg?.maximumDelay ?? DEFAULT_SMTP_CONFIG.maximumDelay,
      retryEnabled: cfg?.retryEnabled === true,
      maxRetryAttempts: cfg?.maxRetryAttempts ?? DEFAULT_SMTP_CONFIG.maxRetryAttempts,
    });

    const smtpConfigs = Array.isArray(doc.smtp)
      ? doc.smtp.map(toSmtpSettings)
      : doc.smtp
      ? [toSmtpSettings(doc.smtp)]
      : [];

    const settings = {
      provider: doc.provider || 'smtp',
      smtp: smtpConfigs,
      aws: {
        username: doc.aws?.username || '',
        password: doc.aws?.password || '',
        region: doc.aws?.region || '',
      },
      resend: { apiKey: doc.resend?.apiKey || '' },
      fromEmail: doc.fromEmail || '',
      fromNameSelectionMode: doc.fromNameSelectionMode || FROM_NAME_MODES.MANUAL,
      subjectMode: doc.subjectMode || SUBJECT_MODES.MANUAL,
    };

    res.json({ success: true, message: 'Settings saved successfully. Use the test connection button to verify SMTP credentials.', settings });
  } catch (error) {
    console.error('[emailSettings] POST /settings error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Get current email provider settings
router.get('/settings', authenticateToken, requireUser, async (req, res) => {
  try {
    const doc = await EmailProvider.findOne({ userId: req.user._id });
    if (!doc) {
      res.json({ settings: null });
      return;
    }
    // Transform nested structure for frontend (supports multiple SMTP configs)
    const toSmtpSettings = (cfg) => ({
      _id: cfg?._id ? String(cfg._id) : undefined,
      name: cfg?.name || '',
      enabled: typeof cfg?.enabled === 'boolean' ? cfg.enabled : true,
      host: cfg?.host || '',
      port: cfg?.port || '',
      username: cfg?.username || '',
      password: cfg?.password || '',
      encryption: cfg?.encryption || 'ssl',
      requireAuth: typeof cfg?.requireAuth === 'boolean' ? cfg.requireAuth : true,
      multithreadingEnabled: cfg?.multithreadingEnabled === true,
      threadCount: cfg?.threadCount ?? DEFAULT_SMTP_CONFIG.threadCount,
      maxConcurrentConnections: cfg?.maxConcurrentConnections ?? DEFAULT_SMTP_CONFIG.maxConcurrentConnections,
      connectionTimeout: cfg?.connectionTimeout ?? DEFAULT_SMTP_CONFIG.connectionTimeout,
      autoAdjustThreads: cfg?.autoAdjustThreads === true,
      sendingDelayEnabled: cfg?.sendingDelayEnabled === true,
      sendingDelay: cfg?.sendingDelay ?? DEFAULT_SMTP_CONFIG.sendingDelay,
      sendingDelayUnit: cfg?.sendingDelayUnit || DEFAULT_SMTP_CONFIG.sendingDelayUnit,
      delayScope: cfg?.delayScope || DEFAULT_SMTP_CONFIG.delayScope,
      randomizedDelayEnabled: cfg?.randomizedDelayEnabled === true,
      minimumDelay: cfg?.minimumDelay ?? DEFAULT_SMTP_CONFIG.minimumDelay,
      maximumDelay: cfg?.maximumDelay ?? DEFAULT_SMTP_CONFIG.maximumDelay,
      retryEnabled: cfg?.retryEnabled === true,
      maxRetryAttempts: cfg?.maxRetryAttempts ?? DEFAULT_SMTP_CONFIG.maxRetryAttempts,
    });

    const smtpConfigs = Array.isArray(doc.smtp)
      ? doc.smtp.map(toSmtpSettings)
      : doc.smtp
      ? [toSmtpSettings(doc.smtp)]
      : [];

    const settings = {
      provider: doc.provider || 'smtp',
      smtp: smtpConfigs,
      aws: {
        username: doc.aws?.username || '',
        password: doc.aws?.password || '',
        region: doc.aws?.region || '',
      },
      resend: { apiKey: doc.resend?.apiKey || '' },
      fromEmail: doc.fromEmail || '',
      fromEmailSelectionMode: doc.fromEmailSelectionMode || FROM_EMAIL_MODES.MANUAL,
      fromNameSelectionMode: doc.fromNameSelectionMode || FROM_NAME_MODES.MANUAL,
      subjectMode: doc.subjectMode || SUBJECT_MODES.MANUAL,
      senderIdentities: Array.isArray(doc.senderIdentities) ? doc.senderIdentities : [],
    };

    res.json({ settings });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

router.post('/preview-from-email', authenticateToken, requireUser, async (req, res) => {
  try {
    const userId = req.user._id;
    const { subject, body, bodyPlainText, attachments, recipientEmail, fromEmail, fromNameSelectionMode, analysis } = req.body;
    const providerDoc = await EmailProvider.findOne({ userId });
    const parsedAnalysis = parseAnalysisPayload(analysis);
    if (!providerDoc) {
      return res.status(400).json({ success: false, error: 'No email provider configured.' });
    }

    const normalizedAttachments = Array.isArray(attachments)
      ? attachments.map((att) => ({
          filename: String(att.filename || att.name || '').trim(),
          contentType: String(att.contentType || att.type || '').trim(),
        }))
      : [];

    const selection = selectSenderIdentity({
      subject,
      body,
      bodyPlainText,
      attachments: normalizedAttachments,
      user: req.user,
      providerDoc,
      recipient: { email: recipientEmail || fromEmail || req.user?.email || '' },
      analysis: parsedAnalysis,
    });

    res.json({ success: true, selection });
  } catch (error) {
    console.error('[Email Send] Preview sender error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/subject-preview', authenticateToken, requireUser, async (req, res) => {
  try {
    const userId = req.user._id;
    const { body, bodyPlainText, ctaText, ctaLink, fromName, fromEmail, attachments, analysis } = req.body;
    const providerDoc = await EmailProvider.findOne({ userId });
    const parsedAnalysis = parseAnalysisPayload(analysis);
    if (!providerDoc) {
      return res.status(400).json({ success: false, error: 'No email provider configured.' });
    }

    const normalizedAttachments = Array.isArray(attachments)
      ? attachments.map((att) => ({
          name: String(att.name || att.filename || '').trim(),
          type: String(att.type || att.contentType || '').trim(),
        }))
      : [];

    const subject = normalizeSubject(
      generateProfessionalSubject({
        body,
        bodyPlainText,
        attachments: normalizedAttachments,
        ctaText,
        ctaLink,
        fromName,
        fromEmail,
        businessInfo: req.user?.businessInfo,
        analysis: parsedAnalysis,
      }) || ''
    );

    res.json({
      success: true,
      subject,
      subjectMode: getSubjectModeFromString(providerDoc.subjectMode || SUBJECT_MODES.MANUAL),
    });
  } catch (error) {
    console.error('[Email Send] Subject preview error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /settings/test will perform connection verification without
// persisting any data.  Useful for checking SMTP credentials and network
// reachability before attempting to send email.
router.post('/settings/test', authenticateToken, requireUser, requireSenderLicense, async (req, res) => {
  try {
    const { provider, smtp } = req.body;

    console.log('[emailSettings] POST /settings/test called, provider=', provider);
    if (provider === 'smtp') {
      const smtpConfigs = Array.isArray(smtp) ? smtp : smtp ? [smtp] : [];
      const active = smtpConfigs.find((cfg) => cfg?.enabled !== false) || smtpConfigs[0];

      if (!active || !active.host) {
        return res.json({ success: false, message: 'SMTP host is required' });
      }

      console.log('[emailSettings] Testing SMTP connection to', active.host, 'port', active.port, 'encryption', active.encryption);

      try {
        const transportConfig = {
          host: active.host,
          port: Number(active.port || 587),
          logger: false,
          connectionTimeout: Math.min(Number(active.connectionTimeout) || 15000, 15000),
          greetingTimeout: Math.min(Number(active.connectionTimeout) || 15000, 15000),
          socketTimeout: Math.min(Number(active.connectionTimeout) || 15000, 15000),
        };
        const encryption = active.encryption || 'ssl';
        const port = Number(active.port || 587);
        if (encryption === 'ssl' || port === 465) {
          transportConfig.secure = true;
        } else if (encryption === 'tls' || port === 587) {
          transportConfig.secure = false;
          transportConfig.requireTLS = true;
          transportConfig.tls = { rejectUnauthorized: false };
        } else if (encryption === 'none') {
          transportConfig.secure = false;
        }
        // Determine whether SMTP requires authentication. Accept boolean/string/number
        const requireAuth = !(active.requireAuth === false || active.requireAuth === 'false' || active.requireAuth === '0' || active.requireAuth === 0);
        if (requireAuth) {
          const username = (active.username || '').trim();
          const password = (active.password || '').trim();
          if (!username || !password) {
            return res.json({ success: false, message: 'SMTP username and password are required when authentication is enabled.' });
          }
          transportConfig.auth = {
            user: username,
            pass: password,
          };
          // For authenticated SMTP, always set requireTLS unless using SSL/465
          if (!transportConfig.secure) {
            transportConfig.requireTLS = true;
            if (!transportConfig.tls) transportConfig.tls = {};
            transportConfig.tls.rejectUnauthorized = false;
          }
        }
        // If requireAuth is false, do NOT set transportConfig.auth (Nodemailer will connect without AUTH)
        const transporter = nodemailer.createTransport(transportConfig);
        await transporter.verify();
        console.log('[emailSettings] SMTP test successful');
        return res.json({ success: true, message: 'SMTP connection successful' });
      } catch (verifyErr) {
        console.warn('[emailSettings] SMTP test failed:', verifyErr.message);
        let msg = `Connection failed: ${verifyErr.message}`;
        
        if (/timeout/i.test(verifyErr.message) || verifyErr.code === 'ETIMEDOUT' || verifyErr.code === 'ECONNREFUSED') {
          msg = 'Connection timeout. Verify SMTP host and port are correct and network allows outbound connections.';
        } else if (/auth/i.test(verifyErr.message) || verifyErr.code === 'EAUTH') {
          msg = 'Authentication failed. Check your SMTP username and password.';
        }
        
        return res.json({ success: false, message: msg });
      }
    }

    // non-SMTP providers don't require verification
    return res.json({ success: true });
  } catch (error) {
    console.error('[emailSettings] SMTP test error:', error);
    res.json({ success: false, message: error.message });
  }
});

router.post('/cancel', authenticateToken, requireUser, async (req, res) => {
  try {
    const userId = req.user._id;
    const jobId = req.body?.jobId;
    if (jobId) {
      const job = await SendingJob.findOne({ _id: jobId, userId });
      if (!job) return res.status(404).json({ success: false, error: 'Sending job not found' });
      const updatedJob = await cancelSendingJob(job._id);
      return res.json({ success: true, cancellationRequested: true, job: updatedJob });
    }
    const controller = operationRegistry.get(String(userId));
    if (!controller) {
      return res.json({ success: true, cancelled: false, message: 'No active send operation found.' });
    }
    controller.cancel('cancelled by user');
    res.json({ success: true, cancelled: true, message: 'Send operation cancelled.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =====================
// SEND EMAIL - PROFESSIONAL PLACEHOLDER SYSTEM
// =====================
// Uses braced placeholders like {RECIPIENT_NAME}, {RECIPIENT_EMAIL}, etc.
// Works exactly like professional mass email senders
router.post('/send', authenticateToken, requireUser, requireSenderLicense, requireAuthorizedIp, upload.array('attachments'), async (req, res) => {
  try {
    const userId = req.user._id;
    {
    const toValue = req.body.to;
    const bccValue = req.body.bcc;
    const recipients = [
      ...(typeof toValue === 'string' ? toValue.split(/,|\n/) : Array.isArray(toValue) ? toValue : []),
      ...(typeof bccValue === 'string' ? bccValue.split(/,|\n/) : Array.isArray(bccValue) ? bccValue : []),
    ].map(value => String(value).trim()).filter(value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value));
    if (recipients.length === 0) return res.status(400).json({ success: false, error: 'At least one valid recipient email is required' });
    if (req.body.idempotencyKey) {
      const existing = await SendingJob.findOne({ userId, channel: 'email', idempotencyKey: req.body.idempotencyKey })
        .select('_id status operationState totalRecipients recipientStorageState');
      if (existing && existing.recipientStorageState !== 'Ready') {
        return res.status(409).json({ success: false, error: 'This send request is still being prepared or could not be completed. Start a new send request to retry.' });
      }
      if (existing) return res.json({
        success: true,
        queued: true,
        jobId: existing._id,
        status: existing.status,
        operationState: existing.operationState,
        total: existing.totalRecipients,
      });
    }
    const jobAttachments = (req.files || []).map(file => ({
      filename: file.originalname,
      path: file.path,
      contentType: file.mimetype,
    }));
    const smtpSettingsSnapshot = await getEmailSendingSettingsSnapshot(userId, req.body.smtpConfigId);
    const job = await SendingJob.create({
      userId,
      channel: 'email',
      status: 'Queued',
      smtpSettingsSnapshot,
      smtpSelectionMode: req.body.smtpConfigId ? 'single' : 'auto',
      smtpConfigId: req.body.smtpConfigId ? String(req.body.smtpConfigId) : null,
      idempotencyKey: req.body.idempotencyKey || null,
      recipientStorageVersion: 2,
      recipientStorageState: 'Importing',
      totalRecipients: 0,
      pendingCount: 0,
      payload: {
        subject: req.body.subject || '',
        body: req.body.body || '',
        bodyPlainText: req.body.bodyPlainText || '',
        ctaText: req.body.ctaText || null,
        ctaLink: req.body.ctaLink || null,
        replyTo: req.body.replyTo || null,
        fromName: req.body.fromName || null,
        fromEmail: req.body.fromEmail || null,
        attachments: jobAttachments,
      },
    });
    let totalRecipients;
    try {
      const importResult = await createRecipientsForJob(job, recipients, { status: 'Queued' });
      totalRecipients = importResult.totalRecipients;
      if (totalRecipients === 0) throw new Error('Recipient storage verification failed: no recipients were persisted.');
      const ready = await SendingJob.updateOne(
        { _id: job._id, recipientStorageState: 'Importing' },
        { $set: { recipientStorageState: 'Ready', totalRecipients, pendingCount: totalRecipients } },
      );
      if (ready.modifiedCount !== 1) throw new Error('Unable to finalize recipient storage for this campaign.');
    } catch (error) {
      await SendingJob.updateOne(
        { _id: job._id, recipientStorageState: 'Importing' },
        { $set: { status: 'Failed', operationState: 'Failed', error: error.message, completedAt: new Date() } },
      );
      throw error;
    }
    await clearPriorActiveEmailFailures(userId, job._id);
    await startSendingJob(job._id);
    return res.status(202).json({ success: true, queued: true, jobId: job._id, status: job.status, operationState: job.operationState, total: totalRecipients });
    }
    const { to, bcc, subject, body, bodyPlainText, replyTo, fromName, fromEmail, bodyImage, ctaText, ctaLink, htmlAlignment, htmlMarginTop, htmlMarginBottom, subjectMode, fromNameSelectionMode, fromEmailSelectionMode, analysis } = req.body;
    const timezone = req.body.timezone || 'UTC';
    const parsedAnalysis = parseAnalysisPayload(analysis);
    const files = req.files || [];
    
    console.log('\n\n⚠️⚠️⚠️ [Email Send] CRITICAL EXTRACTION CHECK ⚠️⚠️⚠️');
    console.log('bodyPlainText extracted:', bodyPlainText);
    console.log('bodyPlainText type:', typeof bodyPlainText);
    console.log('bodyPlainText length:', bodyPlainText?.length || 0);
    console.log('Direct req.body.bodyPlainText:', req.body.bodyPlainText);
    console.log('All request body keys:', Object.keys(req.body));
    console.log('⚠️⚠️⚠️ END CRITICAL CHECK ⚠️⚠️⚠️\n');
    
    // Validate required fields
    const providerDoc = await EmailProvider.findOne({ userId });
    if (!providerDoc) {
      return res.status(400).json({ success: false, error: 'No email provider configured.' });
    }

    const requestedSubjectMode = getSubjectModeFromString(subjectMode || providerDoc.subjectMode || SUBJECT_MODES.MANUAL);
    const requestedFromNameSelectionMode = normalizeFromNameSelectionMode(fromNameSelectionMode || providerDoc.fromNameSelectionMode || providerDoc.fromEmailSelectionMode || FROM_NAME_MODES.MANUAL);
    const requestedFromEmailSelectionMode = normalizeFromEmailMode(fromEmailSelectionMode || providerDoc.fromEmailSelectionMode || providerDoc.subjectMode || FROM_EMAIL_MODES.MANUAL);
    const manualSubject = subject && String(subject).trim().length > 0;
    console.log('[Email Send] Required fields check:', { subjectMode: requestedSubjectMode, hasSubject: manualSubject });
    if (!manualSubject && requestedSubjectMode === SUBJECT_MODES.MANUAL) {
      console.error('[Email Send] Validation failed: Subject missing in Manual mode');
      return res.status(400).json({ success: false, error: 'Subject is required in Manual mode' });
    }

    const normalizeManualSubject = (value) => {
      if (!value || typeof value !== 'string') return '';
      return String(value).trim().replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ');
    };

    const hasBody = body && body.trim().length > 0 && body.trim() !== '<p><br></p>';
    const hasPlainText = bodyPlainText && bodyPlainText.trim().length > 0;
    const hasCtaLink = ctaLink && ctaLink.trim().length > 0;
    let hasImage = false;
    let bodyImageObj = null;
    
    // Parse bodyImage if provided (may contain base64 or a direct URL/link)
    if (bodyImage) {
      try {
        bodyImageObj = typeof bodyImage === 'string' ? JSON.parse(bodyImage) : bodyImage;
        // treat either a base64 blob or a url as "image present" for
        // validation purposes.  the front-end may send only a link when the
        // user chooses an external image rather than uploading one.
        hasImage = !!(bodyImageObj && (bodyImageObj.base64 || bodyImageObj.url));
      } catch (e) {
        console.warn('[Email Send] Failed to parse bodyImage:', e.message);
      }
    }
    
    console.log('[Email Send] Content validation:', { hasBody, hasPlainText, hasImage, hasCtaLink });
    
    if (!hasBody && !hasPlainText && !hasImage && !hasCtaLink) {
      console.error('[Email Send] Validation failed: No content provided', { hasBody, hasPlainText, hasImage, hasCtaLink });
      return res.status(400).json({ success: false, error: 'Please provide at least one of: email body, plain text, image, or CTA link' });
    }
    
    // Upload image to Cloudinary if provided
    if (bodyImageObj && bodyImageObj.base64 && process.env.CLOUDINARY_CLOUD_NAME) {
      try {
        const uploadResult = await cloudinary.v2.uploader.upload(bodyImageObj.base64, {
          folder: 'email_images',
          resource_type: 'image',
        });
        if (uploadResult && uploadResult.secure_url) {
          bodyImageObj.url = uploadResult.secure_url;
          delete bodyImageObj.base64;
          console.log('[Email Send] Image uploaded to Cloudinary:', bodyImageObj.url);
        }
      } catch (e) {
        console.warn('[Email Send] Cloudinary upload failed:', e.message);
      }
    }
    // log final bodyImageObj for diagnostics (may include url/link)
    if (bodyImageObj) {
      console.log('[Email Send] Final bodyImage object:', bodyImageObj);
    }
    
    // Parse recipients
    const toArray = to ? (Array.isArray(to) ? to : to.split(/,|\n/).map(e => e.trim()).filter(Boolean)) : [];
    const bccArray = bcc ? (Array.isArray(bcc) ? bcc : bcc.split(/,|\n/).map(e => e.trim()).filter(Boolean)) : [];
    
    console.log('[Email Send] Recipients parsed:', { toCount: toArray.length, bccCount: bccArray.length, toArray, bccArray });
    
    if (toArray.length === 0 && bccArray.length === 0) {
      console.error('[Email Send] Validation failed: No recipients', { toArray, bccArray });
      return res.status(400).json({ success: false, error: 'At least one recipient is required' });
    }
    
    // Prepare attachments (from multer `files`)
    // Safety check: ensure files is an array
    console.log('[Email Send] 📎 ATTACHMENT PROCESSING - Incoming files:', {
      filesType: typeof files,
      filesIsArray: Array.isArray(files),
      filesLength: files?.length || 0,
      filesValue: files,
    });
    
    let filesArray = [];
    try {
      filesArray = Array.isArray(files) ? files : (files ? [files] : []);
      console.log('[Email Send] 📎 Files converted to array successfully:', filesArray.length, 'file(s)');
    } catch (fileError) {
      console.error('[Email Send] 📎 ERROR converting files to array:', {
        message: fileError.message,
        filesType: typeof files,
      });
      filesArray = [];
    }
    
    let attachments = [];
    try {
      attachments = filesArray.map(file => ({
        filename: file.originalname,
        path: file.path,
        contentType: file.mimetype,
      }));
      console.log('[Email Send] 📎 Attachments mapped successfully:', attachments.map(a => ({ filename: a.filename, path: a.path, contentType: a.contentType })));
    } catch (mapError) {
      console.error('[Email Send] 📎 ERROR mapping attachment files:', {
        message: mapError.message,
        filesArrayLength: filesArray.length,
        filesArraySample: filesArray.slice(0, 1),
      });
      attachments = [];
    }
    
    console.log('[Email Send] 📎 FINAL ATTACHMENT RESULT:', {
      totalAttachments: attachments.length,
      attachmentDetails: attachments.map(a => ({ filename: a.filename, path: a.path, contentType: a.contentType })),
    });

    let generatedSubject = '';
    if (!manualSubject) {
      generatedSubject = normalizeSubject(generateProfessionalSubject({
        body,
        bodyPlainText,
        attachments,
        ctaText,
        ctaLink,
        fromName,
        fromEmail,
        businessInfo: req.user?.businessInfo,
        analysis: parsedAnalysis,
      }) || buildFallbackSubject(req.user?.businessInfo?.businessName || fromName || fromEmail));
      console.log('[Email Send] Auto-generated subject:', generatedSubject, 'mode:', requestedSubjectMode);
    }

    // Build a unique ordered list of recipients (to + bcc) to prevent
    // duplicate deliveries.  If the same address appears in both lists it
    // will only be processed once.  Each recipient will be sent an
    // individual message so that placeholder replacement is accurate and
    // we never inadvertently mail someone more than once.
    const uniqueRecipients = [];
    const seenEmails = new Set();
    toArray.forEach(email => {
      if (email && !seenEmails.has(email)) {
        seenEmails.add(email);
        uniqueRecipients.push({ email, type: 'to' });
      }
    });
    bccArray.forEach(email => {
      if (email && !seenEmails.has(email)) {
        seenEmails.add(email);
        uniqueRecipients.push({ email, type: 'bcc' });
      }
    });

    // diagnostic: show final recipient roster after dedup
    console.log('[Email Send] Unique recipient list after deduplication:', uniqueRecipients);

    // Emit initial start progress for single send
    try {
      const io = req.app.get('io');
      const totalRecipients = uniqueRecipients.length;
      if (io) {
        io.to(String(userId)).emit('email-send-start', {
          total: totalRecipients,
          successful: 0,
          failed: 0,
          remaining: totalRecipients,
        });
      }
    } catch (emitErr) {
      console.warn('[Email Send] Failed to emit start event:', emitErr.message);
    }

    const operationController = createOperationController();
    operationRegistry.set(String(userId), operationController);

    // Counters and result collection
    let successCount = 0;
    let failureCount = 0;
    const results = [];
    const concurrency = Math.min(4, Math.max(2, uniqueRecipients.length || 1));

    for (let startIndex = 0; startIndex < uniqueRecipients.length; startIndex += concurrency) {
      operationController.throwIfCancelled();
      const chunk = uniqueRecipients.slice(startIndex, startIndex + concurrency);
      const chunkResults = await Promise.all(chunk.map(async (recipientData) => {
        operationController.throwIfCancelled();
        try {
          const recipientEmail = recipientData.email;
          const isTo = recipientData.type === 'to';

          // Extract recipient info from email
          const emailLocalPart = recipientEmail.split('@')[0];
          const recipientName = capitalize(emailLocalPart.split('.')[0] || emailLocalPart);
          const recipientDomain = recipientEmail.split('@')[1];
          
          // Determine mailing fields for this recipient.  We send an individual
          // message to each address so that placeholders remain accurate and to
          // avoid duplicates.  BCC recipients should never see other BCC addresses
          // but should see the To list if one exists.  To recipients only see
          // themselves.
          const toField = [recipientEmail];
          const bccField = [];
          const recipientDomainName = capitalize(recipientDomain.split('.')[0]);
          
          const currentDate = new Date().toLocaleDateString();
          const currentTime = new Date().toLocaleTimeString();
          
          const placeholderMap = {
            'RECIPIENT_NAME': recipientName,
            'RECIPIENT_EMAIL': recipientEmail,
            'RECIPIENT_DOMAIN': recipientDomain,
            'RECIPIENT_DOMAIN_NAME': recipientDomainName,
            'RECIPIENT_BASE64_EMAIL': encodeBase64(recipientEmail),
            'CURRENT_DATE': currentDate,
            'CURRENT_TIME': currentTime,
            'RANDOM_NUMBER10': generateRandom10DigitNumber(),
            'RANDOM_STRING': generateRandomString(),
            'RANDOM_MD5': generateRandomMD5(),
            'RANDOM_PATH': generateRandomPath(),
            'RANDLINK': generateRandomLink(),
            'FAKE_COMPANY': generateFakeCompanyName(),
            'FAKE_COMPANY_EMAIL': generateFakeCompanyEmail(),
            'FAKE_COMPANY_EMAIL_AND_FULLNAME': generateFakeCompanyEmailAndFullName(),
          };
          
          let renderedSubject = subject ? normalizeManualSubject(replaceBracedPlaceholders(subject, placeholderMap)) : '';
          if (!renderedSubject) {
            renderedSubject = generatedSubject;
          }
          let renderedBody = replaceBracedPlaceholders(body || '', placeholderMap);
          if (typeof renderedBody === 'string') {
            const beforeDecode = renderedBody;
            renderedBody = decodeHtmlEntities(renderedBody);
            if (beforeDecode !== renderedBody) {
              console.log('[Email Send] 🔧 decoded placeholders in HTML body (escaped entities removed)');
            }
          }
          if (bodyImageObj) {
            renderedBody = injectImageIntoHtml(renderedBody, bodyImageObj, placeholderMap);
            console.log('[Email Send] Body image injected into HTML for recipient', recipientEmail);
          }

          let renderedPlainText = bodyPlainText ? replaceBracedPlaceholders(bodyPlainText, placeholderMap) : null;
          if (!renderedPlainText && bodyImageObj) {
            const textParts = [];
            if (bodyImageObj.url) textParts.push(`Image: ${bodyImageObj.url}`);
            if (bodyImageObj.link) textParts.push(`Link: ${bodyImageObj.link}`);
            renderedPlainText = textParts.join(' ');
          }
          let renderedCtaText = ctaText ? replaceBracedPlaceholders(ctaText, placeholderMap) : null;
          let renderedCtaLink = ctaLink ? replaceBracedPlaceholders(ctaLink, placeholderMap) : null;
          let renderedFromName = fromName ? replaceBracedPlaceholders(fromName, placeholderMap) : null;
          let renderedFromEmail = fromEmail ? replaceBracedPlaceholders(fromEmail, placeholderMap) : null;
          let renderedReplyTo = replyTo ? replaceBracedPlaceholders(replyTo, placeholderMap) : null;

          const selection = selectSenderIdentity({
            subject: renderedSubject,
            body: renderedBody,
            bodyPlainText: renderedPlainText,
            attachments: attachments.map(att => ({ filename: att.filename, contentType: att.contentType })),
            user: req.user,
            providerDoc,
            recipient: { email: recipientEmail },
            fromNameSelectionMode: requestedFromNameSelectionMode,
            analysis: parsedAnalysis,
          });

          const shouldAutoSelectFromEmail = requestedFromEmailSelectionMode === FROM_EMAIL_MODES.PREVIEW;
          const shouldAutoSelectFromName = requestedFromNameSelectionMode === FROM_NAME_MODES.PREVIEW || requestedFromNameSelectionMode === FROM_NAME_MODES.HIDDEN;
          const senderSelectionMethod = requestedFromEmailSelectionMode === FROM_EMAIL_MODES.PREVIEW
            ? 'Preview'
            : 'Manual';

          if (shouldAutoSelectFromEmail) {
            renderedFromEmail = selection.fromEmail;
          }
          if (shouldAutoSelectFromName) {
            renderedFromName = selection.fromName;
          }
          
          const decodedBefore = decodeHtmlEntities(renderedBody || '');
          const isCompleteDocument = decodedBefore.includes('<!DOCTYPE') && decodedBefore.includes('<html') && decodedBefore.includes('<body');
          
          if (isCompleteDocument) {
            renderedBody = decodedBefore;
          } else {
            let contentToWrap = renderedBody;
            if (/<!DOCTYPE/i.test(renderedBody) || /<html/i.test(renderedBody)) {
              contentToWrap = extractBodyContent(renderedBody);
            }
            const templateWrappedHtml = generateProfessionalEmailTemplate(contentToWrap);
            renderedBody = decodeHtmlEntities(templateWrappedHtml);
          }
          
          renderedPlainText = renderedPlainText
            .replace(/\n\n\n+/g, '\n\n')
            .replace(/[ \t]+$/gm, '')
            .trim();
          
          if (requestedFromEmailSelectionMode === FROM_EMAIL_MODES.PREVIEW) {
            return {
              email: recipientEmail,
              success: true,
              preview: true,
              selectedFromEmail: renderedFromEmail,
              selectedFromName: renderedFromName,
              selectionReason: selection.selectionReason,
            };
          }

          const result = await sendEmailWithProvider({
            providerDoc,
            to: toField,
            bcc: bccField,
            subject: renderedSubject,
            body: renderedBody,
            bodyPlainText: renderedPlainText,
            ctaText: renderedCtaText,
            ctaLink: renderedCtaLink,
            replyTo: renderedReplyTo,
            fromName: renderedFromName,
            fromEmail: renderedFromEmail,
            operationController,
            attachments: attachments.map(att => {
              const normalizeFilename = (name, contentType) => {
                if (!name) return name;
                let clean = name.replace(/[\/]/g, '_').replace(/\s+/g, '_');
                clean = clean.replace(/@/g, '_');
                clean = clean.replace(/\.com$/i, '').replace(/\.net$/i, '');
                const mapping = {
                  'application/pdf': 'pdf',
                  'image/jpeg': 'jpg',
                  'image/png': 'png',
                  'image/gif': 'gif',
                  'application/msword': 'doc',
                  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
                };
                const ext = mapping[contentType];
                if (ext && !clean.toLowerCase().endsWith('.' + ext)) {
                  clean = clean + '.' + ext;
                }
                clean = clean.replace(/\.$/, '');
                return clean;
              };
              let newName = replaceBracedPlaceholders(att.filename || '', placeholderMap);
              newName = normalizeFilename(newName, att.contentType);
              return { ...att, filename: newName };
            }),
          });

          if (result.success) {
            successCount++;
          } else {
            failureCount++;
            console.error('[Email Send] Provider reported failure for', recipientEmail, 'error:', result.error);
          }

          const outcome = {
            email: recipientEmail,
            success: result.success,
            error: result.error || null,
          };

          try {
            const io = req.app.get('io');
            const total = uniqueRecipients.length;
            const successful = results.filter(r => r.success).length + (result.success ? 1 : 0);
            const failed = results.filter(r => !r.success).length + (!result.success ? 1 : 0);
            const remaining = total - (successful + failed);
            if (io) {
              io.to(String(userId)).emit('email-send-progress', {
                total,
                successful,
                failed,
                remaining,
                last: {
                  email: recipientEmail,
                  subject: renderedSubject,
                  smtpUsed: result.smtpUsed || null,
                  success: result.success,
                  error: result.error || null,
                  sentAt: new Date().toISOString(),
                },
              });
            }
          } catch (emitErr) {
            console.warn('[Email Send] Failed to emit progress event:', emitErr.message);
          }

          try {
            await EmailLog.create({
              userId,
              to: toField,
              bcc: bccField,
              subject: renderedSubject,
              body: renderedBody,
              bodyPlainText: renderedPlainText,
              ctaText: renderedCtaText,
              ctaLink: renderedCtaLink,
              attachments: attachments.map(a => a.path),
              replyTo: renderedReplyTo || replyTo,
              fromName: renderedFromName || fromName,
              fromEmail: renderedFromEmail || fromEmail || providerDoc.fromEmail,
              provider: providerDoc.provider,
              smtpUsed: result.smtpUsed || null,
              senderSelectionMethod: requestedFromEmailSelectionMode === FROM_EMAIL_MODES.PREVIEW
                ? 'Preview'
                : 'Manual',
              status: result.success ? 'Success' : 'Failed',
              error: result.error || null,
              subjectGenerationMethod: manualSubject ? SUBJECT_MODES.MANUAL : requestedSubjectMode,
              sentAt: new Date(),
            });
          } catch (logError) {
            console.error('Failed to log email:', logError);
          }

          return outcome;
        } catch (error) {
          if (operationController.isCancelled()) {
            return {
              email: recipientData.email,
              success: false,
              error: operationController.reason || 'cancelled',
              cancelled: true,
            };
          }
          failureCount++;
          console.error(`Error sending to ${recipientData.email}:`, error.message);
          return {
            email: recipientData.email,
            success: false,
            error: error.message,
          };
        }
      }));

      if (operationController.isCancelled()) {
        break;
      }

      results.push(...chunkResults);
    }
    
    const cancelled = operationController.isCancelled();
    if (cancelled) {
      try {
        const io = req.app.get('io');
        if (io) {
          io.to(String(userId)).emit('email-send-cancelled', {
            total: uniqueRecipients.length,
            successful: results.filter(r => r.success).length,
            failed: results.filter(r => !r.success).length,
            cancelled: true,
            reason: operationController.reason || 'cancelled',
          });
        }
      } catch (emitErr) {
        console.warn('[Email Send] Failed to emit cancellation event:', emitErr.message);
      }
    }

    operationRegistry.delete(String(userId));

    // compute and log final counts using the results array to ensure they reflect
    // actual delivery attempts (counters may become stale if exception paths
    // are added later)
    const finalSuccess = results.filter(r => r.success).length;
    const finalFailure = results.filter(r => !r.success).length;
    console.log(`[Email Send] Complete: ${finalSuccess} successful, ${finalFailure} failed`);
    
    // Build response object with counts derived from the results array
    const actualTotal = uniqueRecipients.length;
    // fallback in case counts diverge
    const actualSuccess = results.filter(r => r.success).length;
    const actualFailed = results.filter(r => !r.success).length;

    // overall success if at least one recipient was delivered
    const responseObj = {
      success: cancelled ? false : actualSuccess > 0,
      cancelled,
      summary: {
        total: actualTotal,
        successful: actualSuccess,
        failed: actualFailed,
      },
      results,
    };

    // attach error messages only when appropriate
    if (cancelled) {
      responseObj.error = 'Sending was cancelled.';
    } else if (actualSuccess === 0) {
      responseObj.error = `Failed to send to all ${actualTotal} recipient${actualTotal === 1 ? '' : 's'}`;
    } else if (actualFailed > 0) {
      responseObj.error = `Failed to send to ${actualFailed} recipient${actualFailed === 1 ? '' : 's'}`;
    }
    console.log('[Email Send] Responding with result object:', responseObj);
    // Emit completion event with summary
    try {
      const io = req.app.get('io');
      if (io) {
        io.to(String(userId)).emit(cancelled ? 'email-send-cancelled' : 'email-send-complete', {
          total: responseObj.summary.total,
          successful: responseObj.summary.successful,
          failed: responseObj.summary.failed,
          results: responseObj.results,
          cancelled,
          reason: operationController.reason || 'cancelled',
        });
      }
    } catch (emitErr) {
      console.warn('[Email Send] Failed to emit completion event:', emitErr.message);
    }
    res.json(responseObj);

    // === CLEANUP: remove uploaded attachment files now that email(s) have been sent ===
    attachments.forEach(att => {
      fs.unlink(att.path, (err) => {
        if (err) console.warn('[Email Send] Failed to delete attachment file', att.path, err.message);
      });
    });
  } catch (error) {
    const userId = req.user?._id;
    if (userId) {
      operationRegistry.delete(String(userId));
    }
    console.error('[Email Send] Unhandled error:', {
      message: error.message,
      stack: error.stack,
      statusCode: error.statusCode || 500
    });
    res.status(error.statusCode || 500).json({ success: false, error: error.message });
  }
});

// =====================
// BULK SEND WITH PLACEHOLDERS (Merge Tags)
// =====================
// Endpoint: POST /api/email/send-bulk
// Sends personalized emails with placeholder replacement
// 
// Request body:
// {
//   "subject": "Hello [FirstName]",
//   "body": "<p>Hi [FirstName], your email is [Email]</p>",
//   "recipients": [
//     { "email": "john@example.com", "firstName": "John", "lastName": "Doe" },
//     { "email": "jane@example.com", "firstName": "Jane", "lastName": "Smith" }
//   ],
//   "format": "html",
//   "timezone": "UTC"
// }
router.post('/send-bulk', authenticateToken, requireUser, requireSenderLicense, requireAuthorizedIp, upload.array('attachments'), async (req, res) => {
  try {
    const userId = req.user._id;
    let recipientsPayload = req.body.recipients;
    if (typeof recipientsPayload === 'string') {
      try { recipientsPayload = JSON.parse(recipientsPayload); } catch (_) { recipientsPayload = []; }
    }
    if (Array.isArray(recipientsPayload) && recipientsPayload.length > 0) {
      const recipients = recipientsPayload.map(r => String(r.email || r.recipient || r).trim()).filter(r => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r));
      if (recipients.length > 0) {
        if (req.body.idempotencyKey) {
          const existing = await SendingJob.findOne({ userId, channel: 'email', idempotencyKey: req.body.idempotencyKey })
            .select('_id status operationState totalRecipients recipientStorageState');
          if (existing && existing.recipientStorageState !== 'Ready') {
            return res.status(409).json({ success: false, error: 'This send request is still being prepared or could not be completed. Start a new send request to retry.' });
          }
          if (existing) return res.json({
            success: true,
            queued: true,
            jobId: existing._id,
            status: existing.status,
            operationState: existing.operationState,
            total: existing.totalRecipients,
          });
        }
        const attachments = (req.files || []).map(file => ({
          filename: file.originalname,
          path: file.path,
          contentType: file.mimetype,
        }));
        const smtpSettingsSnapshot = await getEmailSendingSettingsSnapshot(userId, req.body.smtpConfigId);
        const job = await SendingJob.create({
          userId,
          channel: 'email',
          status: 'Queued',
          smtpSettingsSnapshot,
          smtpSelectionMode: req.body.smtpConfigId ? 'single' : 'auto',
          smtpConfigId: req.body.smtpConfigId ? String(req.body.smtpConfigId) : null,
          idempotencyKey: req.body.idempotencyKey || null,
          recipientStorageVersion: 2,
          recipientStorageState: 'Importing',
          totalRecipients: 0,
          pendingCount: 0,
          payload: {
            subject: req.body.subject || '',
            body: req.body.body || '',
            bodyPlainText: req.body.bodyPlainText || '',
            replyTo: req.body.replyTo || null,
            fromName: req.body.fromName || null,
            fromEmail: req.body.fromEmail || null,
            attachments,
          },
        });
        let totalRecipients;
        try {
          const importResult = await createRecipientsForJob(job, recipients, { status: 'Queued' });
          totalRecipients = importResult.totalRecipients;
          if (totalRecipients === 0) throw new Error('Recipient storage verification failed: no recipients were persisted.');
          const ready = await SendingJob.updateOne(
            { _id: job._id, recipientStorageState: 'Importing' },
            { $set: { recipientStorageState: 'Ready', totalRecipients, pendingCount: totalRecipients } },
          );
          if (ready.modifiedCount !== 1) throw new Error('Unable to finalize recipient storage for this campaign.');
        } catch (error) {
          await SendingJob.updateOne(
            { _id: job._id, recipientStorageState: 'Importing' },
            { $set: { status: 'Failed', operationState: 'Failed', error: error.message, completedAt: new Date() } },
          );
          throw error;
        }
        await clearPriorActiveEmailFailures(userId, job._id);
        await startSendingJob(job._id);
        return res.status(202).json({ success: true, queued: true, jobId: job._id, status: job.status, operationState: job.operationState, total: totalRecipients });
      }
    }
    const { subject, body, bodyPlainText, recipients, replyTo, fromName, fromEmail, timezone = 'UTC' } = req.body;
    const files = req.files || [];

    // Validate required fields
    if (!subject || !body) {
      return res.status(400).json({ success: false, error: 'Subject and HTML body are required' });
    }

    if (!Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ success: false, error: 'At least one recipient is required' });
    }

    // Validate recipient data
    const validRecipients = recipients.filter(r => r && r.email);
    if (validRecipients.length === 0) {
      return res.status(400).json({ success: false, error: 'Recipients must have email addresses' });
    }

    console.log(`[Bulk Send] Processing ${validRecipients.length} recipients with placeholders`);

    // Emit initial start progress for bulk send
    try {
      const io = req.app.get('io');
      if (io) {
        io.to(String(userId)).emit('email-send-start', {
          total: validRecipients.length,
          successful: 0,
          failed: 0,
          remaining: validRecipients.length,
        });
      }
    } catch (emitErr) {
      console.warn('[Bulk Send] Failed to emit start event:', emitErr.message);
    }

    // Get email provider
    const providerDoc = await EmailProvider.findOne({ userId });
    if (!providerDoc) {
      return res.status(400).json({ success: false, error: 'No email provider configured.' });
    }

    // Validate provider configuration
    if (providerDoc.provider === 'smtp') {
      const smtpConfigs = Array.isArray(providerDoc.smtp) ? providerDoc.smtp.filter(s => s.enabled) : [];
      if (smtpConfigs.length === 0) {
        return res.status(400).json({ success: false, error: 'No enabled SMTP configurations found' });
      }
      // Check each enabled config
      for (const smtp of smtpConfigs) {
        const requireAuth = !(smtp.requireAuth === false || smtp.requireAuth === 'false' || smtp.requireAuth === '0' || smtp.requireAuth === 0);
        if (!smtp.host || (requireAuth && !smtp.username)) {
          return res.status(400).json({ success: false, error: `SMTP config "${smtp.name}" not fully configured` });
        }
      }
    }
    if (providerDoc.provider === 'aws' && (!providerDoc.aws?.username || !providerDoc.aws?.password)) {
      return res.status(400).json({ success: false, error: 'AWS provider not fully configured' });
    }
    if (providerDoc.provider === 'resend' && !providerDoc.resend?.apiKey) {
      return res.status(400).json({ success: false, error: 'Resend API key not configured' });
    }

    // Prepare attachments (BULK SEND)
    // Safety check: ensure files is an array
    console.log('[Bulk Send] 📎 ATTACHMENT PROCESSING - Incoming files:', {
      filesType: typeof files,
      filesIsArray: Array.isArray(files),
      filesLength: files?.length || 0,
    });
    
    let filesArray = [];
    try {
      filesArray = Array.isArray(files) ? files : (files ? [files] : []);
      console.log('[Bulk Send] 📎 Files converted to array successfully:', filesArray.length, 'file(s)');
    } catch (fileError) {
      console.error('[Bulk Send] 📎 ERROR converting files to array:', fileError.message);
      filesArray = [];
    }
    
    let attachments = [];
    try {
      attachments = filesArray.map(file => ({
        filename: file.originalname,
        path: file.path,
        contentType: file.mimetype,
      }));
      console.log('[Bulk Send] 📎 Attachments mapped successfully:', attachments.length);
    } catch (mapError) {
      console.error('[Bulk Send] 📎 ERROR mapping attachment files:', mapError.message);
      attachments = [];
    }

    // Process each recipient
    let successCount = 0;
    let failureCount = 0;
    const results = [];

    for (const recipient of validRecipients) {
      try {
        // Render subject and body with placeholders
        const renderedSubject = placeholderService.render(subject, recipient, {
          timezone,
          sanitize: true,
          logWarnings: false,
        });

        let renderedBody = placeholderService.render(body, recipient, {
          timezone,
          sanitize: true,
          logWarnings: false,
        });

        // 🔍 DIAGNOSTIC: Before template wrapping in bulk send
        console.log(`[Bulk Email Send] 🔍 HTML BEFORE WRAP for ${recipient.email}:`, {
          length: renderedBody?.length || 0,
          hasDoctype: renderedBody?.includes('<!DOCTYPE') ? 'YES' : 'NO',
          hasEscapedHtml: (renderedBody?.includes('&lt;') || renderedBody?.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
          preview: renderedBody?.substring(0, 150) || 'EMPTY',
        });
        
        // ✅ CRITICAL FIX: If the HTML is already a complete document (has DOCTYPE, html, body tags),
        // send it as-is WITHOUT ANY wrapping. Complete documents should never be wrapped.
        const isCompleteDocBulk = renderedBody?.includes('<!DOCTYPE') && 
                                  renderedBody?.includes('<html') && 
                                  renderedBody?.includes('<body');
        
        if (isCompleteDocBulk) {
          console.log('[Bulk Email Send] ✅ Complete HTML document detected - sending as-is WITHOUT wrapper');
          // Use as-is, no template wrapping
        } else {
          console.log('[Bulk Email Send] HTML fragment detected - wrapping in professional email template');
          // If the fragment accidentally contains a full document, extract only the inner body
          let contentToWrapBulk = renderedBody;
          if (/<!DOCTYPE/i.test(renderedBody) || /<html/i.test(renderedBody)) {
            contentToWrapBulk = extractBodyContent(renderedBody);
            console.log('[Bulk Email Send] 🔧 Extracted inner <body> for wrapping to avoid nested documents');
          }
          const templateWrappedHtml = generateProfessionalEmailTemplate(contentToWrapBulk);
          renderedBody = templateWrappedHtml;
        }
        
        // 🔍 DIAGNOSTIC: After template wrapping (or skipped) in bulk send
        console.log(`[Bulk Email Send] 🔍 HTML FINAL for ${recipient.email}:`, {
          length: renderedBody?.length || 0,
          hasDoctype: renderedBody?.includes('<!DOCTYPE') ? 'YES' : 'NO',
          hasEscapedHtml: (renderedBody?.includes('&lt;') || renderedBody?.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
          preview: renderedBody?.substring(0, 150) || 'EMPTY',
        });

        let renderedPlainText = null;
        if (bodyPlainText) {
          renderedPlainText = placeholderService.render(bodyPlainText, recipient, {
            timezone,
            sanitize: true,
            logWarnings: false,
          });
        }

        // ⚠️ IMPORTANT: Sanitization was removed for email HTML to prevent
        // accidental escaping or alteration of the raw content.  The system
        // now sends HTML exactly as provided after previous processing steps.
        // If this function is called elsewhere the serializer will simply return
        // the original string without modification (see htmlSanitizer.js).
        // renderedBody = sanitizeHtmlForEmail(renderedBody);

        // Auto-generate plain text if not provided (disabled in bulk send)
        // if (!renderedPlainText) {
        //   renderedPlainText = htmlToPlainText(renderedBody);
        // }

        // 🔧 DIAGNOSTIC: Before cleanup in bulk send
        const beforeCleanupBulk = renderedPlainText || '';
        const beforeLinesBulk = beforeCleanupBulk.split('\n');
        const blankLineCountBulk = beforeLinesBulk.filter(line => line.trim().length === 0).length;
        console.log(`[Email Send Bulk] 🔧 PLAIN TEXT BEFORE CLEANUP:`, {
          totalLength: beforeCleanupBulk.length,
          totalLines: beforeLinesBulk.length,
          blankLines: blankLineCountBulk,
          preview: beforeCleanupBulk.substring(0, 80),
        });

        // ✅ CRITICAL: Preserve original formatting while cleaning excess whitespace
        // Only collapse 3+ consecutive newlines to 2, preserve 1-2 blank lines for readability
        renderedPlainText = renderedPlainText
          .replace(/\n\n\n+/g, '\n\n')  // Collapse 3+ newlines to 2 (preserve structure)
          .replace(/[ \t]+$/gm, '')  // Remove trailing spaces from each line
          .trim();  // Remove leading/trailing whitespace

        // 🔧 DIAGNOSTIC: After cleanup
        const afterCleanupBulk = renderedPlainText;
        const afterLinesBulk = afterCleanupBulk.split('\n');
        console.log(`[Email Send Bulk] 🔧 PLAIN TEXT AFTER CLEANUP:`, {
          totalLength: afterCleanupBulk.length,
          totalLines: afterLinesBulk.length,
          blankLines: (afterLinesBulk.filter(line => line.trim().length === 0).length),
          reduction_chars: (beforeCleanupBulk.length - afterCleanupBulk.length),
          preview: afterCleanupBulk.substring(0, 80),
        });

        // ✅ CRITICAL FIX: Render FROM fields and REPLY-TO with placeholders
        const renderedFromName = fromName ? placeholderService.render(fromName, recipient, {
          timezone,
          sanitize: true,
          logWarnings: false,
        }) : null;

        const renderedFromEmail = fromEmail ? placeholderService.render(fromEmail, recipient, {
          timezone,
          sanitize: true,
          logWarnings: false,
        }) : null;

        const renderedReplyTo = replyTo ? placeholderService.render(replyTo, recipient, {
          timezone,
          sanitize: true,
          logWarnings: false,
        }) : null;

        // per-recipient attachments: render placeholders and sanitize names
        let attachmentsForRecipient = [];
        if (attachments && Array.isArray(attachments)) {
          attachmentsForRecipient = attachments.map(att => {
            let filename = placeholderService.render(att.filename || '', recipient, {
              timezone,
              sanitize: true,
              logWarnings: false,
            });
            filename = normalizeFilename(filename, att.contentType);
            return { ...att, filename };
          });
        }

        // Send individual email
        const result = await sendEmailWithProvider({
          providerDoc,
          to: [recipient.email],
          bcc: [],
          subject: renderedSubject,
          body: renderedBody,
          bodyPlainText: renderedPlainText,
          replyTo: renderedReplyTo,
          fromName: renderedFromName,
          fromEmail: renderedFromEmail,
          attachments: attachmentsForRecipient,
        });

        if (result.success) {
          successCount++;
        } else {
          failureCount++;
        }

        results.push({
          email: recipient.email,
          success: result.success,
          error: result.error || null,
        });

        // Emit real-time progress to user's socket room (bulk)
        try {
          const io = req.app.get('io');
          const total = validRecipients.length;
          const successful = results.filter(r => r.success).length;
          const failed = results.filter(r => !r.success).length;
          const remaining = total - (successful + failed);
          if (io) {
            io.to(String(userId)).emit('email-send-progress', {
              total,
              successful,
              failed,
              remaining,
              last: {
                email: recipient.email,
                subject: renderedSubject,
                smtpUsed: result.smtpUsed || null,
                success: result.success,
                error: result.error || null,
                sentAt: new Date().toISOString(),
              },
            });
          }
        } catch (emitErr) {
          console.warn('[Bulk Send] Failed to emit progress event:', emitErr.message);
        }

        // Log each email
        try {
          await EmailLog.create({
            userId,
            to: [recipient.email],
            bcc: [],
            subject: renderedSubject,
            body: renderedBody,
            bodyPlainText: renderedPlainText,
            attachments: attachments.map(a => a.path),
            replyTo,
            fromName,
            provider: providerDoc.provider,
            status: result.success ? 'Success' : 'Failed',
            error: result.error || null,
            sentAt: new Date(),
          });
        } catch (logError) {
          console.error('Failed to log email:', logError);
        }
      } catch (error) {
        failureCount++;
        results.push({
          email: recipient.email,
          success: false,
          error: error.message,
        });
        console.error(`Error sending to ${recipient.email}:`, error.message);
      }
    }

    // log counts using results rather than counters
    const bulkSuccess = results.filter(r => r.success).length;
    const bulkFailed = results.filter(r => !r.success).length;
    console.log(`[Bulk Send] Complete: ${bulkSuccess} successful, ${bulkFailed} failed`);

    // Build response object for bulk send
    const bulkResponse = {
      success: bulkSuccess > 0,
      summary: {
        total: validRecipients.length,
        successful: bulkSuccess,
        failed: bulkFailed,
      },
      results,
    };
    if (bulkSuccess === 0) {
      bulkResponse.error = `Failed to send to all ${validRecipients.length} recipient${validRecipients.length === 1 ? '' : 's'}`;
    } else if (bulkFailed > 0) {
      bulkResponse.error = `Failed to send to ${bulkFailed} recipient${bulkFailed === 1 ? '' : 's'}`;
    }
    console.log('[Bulk Send] Responding with result object:', bulkResponse);
    // Emit completion event for bulk send
    try {
      const io = req.app.get('io');
      if (io) {
        io.to(String(userId)).emit('email-send-complete', {
          total: bulkResponse.summary.total,
          successful: bulkResponse.summary.successful,
          failed: bulkResponse.summary.failed,
          results: bulkResponse.results,
        });
      }
    } catch (emitErr) {
      console.warn('[Bulk Send] Failed to emit completion event:', emitErr.message);
    }
    res.json(bulkResponse);
  } catch (error) {
    console.error('Bulk send error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// =====================
// PLACEHOLDER INFO ENDPOINTS
// =====================

// Get all available placeholders
router.get('/placeholders', authenticateToken, requireUser, (req, res) => {
  try {
    const placeholders = placeholderService.getPlaceholdersByCategory();
    res.json({ success: true, placeholders });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Validate template for placeholders
router.post('/validate-template', authenticateToken, requireUser, (req, res) => {
  try {
    const { subject, body } = req.body;

    const subjectValidation = placeholderService.validateTemplate(subject);
    const bodyValidation = placeholderService.validateTemplate(body);

    res.json({
      success: true,
      subject: subjectValidation,
      body: bodyValidation,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Preview placeholders for a sample recipient
router.post('/preview-template', authenticateToken, requireUser, (req, res) => {
  try {
    const { subject, body, sampleRecipient, timezone = 'UTC', format = 'html' } = req.body;

    // Use provided sample or create a default one
    const recipient = sampleRecipient || {
      name: 'John Doe',
      firstName: 'John',
      lastName: 'Doe',
      email: 'john.doe@example.com',
      company: 'Example Corp',
      phone: '+1-555-0123',
      cellPhone: '+1-555-0123',
      address: '123 Main Street',
      city: 'New York',
      state: 'NY',
      zipCode: '10001',
      country: 'USA',
    };

    const renderedSubject = placeholderService.render(subject, recipient, {
      timezone,
      sanitize: false,
      logWarnings: false,
    });

    let renderedBody = placeholderService.render(body, recipient, {
      timezone,
      sanitize: false,
      logWarnings: false,
    });

    res.json({
      success: true,
      preview: {
        subject: renderedSubject,
        body: renderedBody,
        sampleRecipient: recipient,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get email logs with pagination support
router.get('/logs', authenticateToken, requireUser, async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(10, Number(req.query.limit) || 25));
    const skip = (page - 1) * limit;

    const query = { userId: req.user._id };
    const [logs, total] = await Promise.all([
      EmailLog.find(query).sort({ sentAt: -1 }).skip(skip).limit(limit),
      EmailLog.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limit);
    res.json({ success: true, logs, pagination: { total, page, limit, totalPages } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Get SMTP failover logs with pagination support
router.get('/smtp-logs', authenticateToken, requireUser, async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(10, Number(req.query.limit) || 25));
    const skip = (page - 1) * limit;
    const query = { userId: req.user._id };

    const [logs, total] = await Promise.all([
      SmtpLog.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit),
      SmtpLog.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limit);
    res.json({ success: true, logs, pagination: { total, page, limit, totalPages } });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Clear all email logs for the user
router.delete('/logs', authenticateToken, requireUser, async (req, res) => {
  try {
    await EmailLog.deleteMany({ userId: req.user._id });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Clear all SMTP failover logs for the user
router.delete('/smtp-logs', authenticateToken, requireUser, async (req, res) => {
  try {
    await SmtpLog.deleteMany({ userId: req.user._id });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// =====================
// PLACEHOLDER TESTING ENDPOINT
// =====================
// Test endpoint to preview all professional placeholders
router.post('/test-placeholders', authenticateToken, requireUser, (req, res) => {
  try {
    const testRecipientEmail = 'john.doe@example.com';
    const testSubject = 'Subject: {RECIPIENT_NAME} from {FAKE_COMPANY}';
    const testBody = `
      <p>Hello {RECIPIENT_NAME},</p>
      <p>This is a test email sent on {CURRENT_DATE} at {CURRENT_TIME}.</p>
      <p>Your email: {RECIPIENT_EMAIL}</p>
      <p>Domain: {RECIPIENT_DOMAIN} ({RECIPIENT_DOMAIN_NAME})</p>
      <p>Base64 Email: {RECIPIENT_BASE64_EMAIL}</p>
      <p>Random Number: {RANDOM_NUMBER10}</p>
      <p>Random String: {RANDOM_STRING}</p>
      <p>Random MD5: {RANDOM_MD5}</p>
      <p>Random Path: {RANDOM_PATH}</p>
      <p>Random Link: {RANDLINK}</p>
      <p>Company: {FAKE_COMPANY}</p>
      <p>Company Email: {FAKE_COMPANY_EMAIL}</p>
      <p>Company Full: {FAKE_COMPANY_EMAIL_AND_FULLNAME}</p>
    `;

    // Generate placeholder values
    const emailLocalPart = testRecipientEmail.split('@')[0];
    const recipientName = capitalize(emailLocalPart.split('.')[0] || emailLocalPart);
    const recipientDomain = testRecipientEmail.split('@')[1];
    const recipientDomainName = capitalize(recipientDomain.split('.')[0]);
    const currentDate = new Date().toLocaleDateString();
    const currentTime = new Date().toLocaleTimeString();

    const placeholderMap = {
      'RECIPIENT_NAME': recipientName,
      'RECIPIENT_EMAIL': testRecipientEmail,
      'RECIPIENT_DOMAIN': recipientDomain,
      'RECIPIENT_DOMAIN_NAME': recipientDomainName,
      'RECIPIENT_BASE64_EMAIL': encodeBase64(testRecipientEmail),
      'CURRENT_DATE': currentDate,
      'CURRENT_TIME': currentTime,
      'RANDOM_NUMBER10': generateRandom10DigitNumber(),
      'RANDOM_STRING': generateRandomString(),
      'RANDOM_MD5': generateRandomMD5(),
      'RANDOM_PATH': generateRandomPath(),
      'RANDLINK': generateRandomLink(),
      'FAKE_COMPANY': generateFakeCompanyName(),
      'FAKE_COMPANY_EMAIL': generateFakeCompanyEmail(),
      'FAKE_COMPANY_EMAIL_AND_FULLNAME': generateFakeCompanyEmailAndFullName(),
    };

    // Render placeholders
    const renderedSubject = replaceBracedPlaceholders(testSubject, placeholderMap);
    const renderedBody = replaceBracedPlaceholders(testBody, placeholderMap);

    res.json({
      success: true,
      test: {
        originalSubject: testSubject,
        renderedSubject,
        originalBody: testBody,
        renderedBody,
        placeholderValues: placeholderMap,
      },
    });
  } catch (error) {
    console.error('Placeholder test error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Clear all email logs for the user
router.delete('/logs', authenticateToken, requireUser, async (req, res) => {
  try {
    await EmailLog.deleteMany({ userId: req.user._id });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ===== DIAGNOSTIC ENDPOINT =====
// GET current detected public IP for the authenticated user
// Purpose: verify what IP the system sees, for debugging IP authorization issues
router.get('/debug/check-current-ip', authenticateToken, (req, res) => {
  const { getClientIP, parseProxyIps, isPrivateIP, normalizeIpRaw } = require('../middleware/auth.js');

  const requestIPs = parseProxyIps(req);
  const detectedIp = getClientIP(req);
  const isPrivate = isPrivateIP(detectedIp);
  const userAuthorizedIps = (req.user.authorizedIps || []).map((item) => normalizeIpRaw(item.ip));

  const result = {
    currentDetectedIp: detectedIp,
    isPrivateIP: isPrivate,
    allDetectedIPs: requestIPs,
    userAuthorizedIPs: userAuthorizedIps,
    ipMatch: userAuthorizedIps.includes(detectedIp),
    canSend: !isPrivate && userAuthorizedIps.includes(detectedIp),
    message: !isPrivate && userAuthorizedIps.includes(detectedIp) 
      ? '✅ Sender can send - current IP is authorized'
      : `❌ Sender blocked - ${!isPrivate ? 'current IP not in authorized list' : 'private IP detected, not allowed'}`
  };

  res.json(result);
});

module.exports = router;









// import express from 'express';
// import multer from 'multer';
// import nodemailer from 'nodemailer';

// /*
//  * CRITICAL EMAIL HTML RENDERING GUIDELINES
//  * --------------------------------------------------
//  * - HTML MUST be sent raw, unescaped, and un-sanitized.
//  *   Avoid any calls to escape(), sanitize(), res.send(html) or
//  *   template engine escaping (e.g. handlebars {{html}}).
//  * - When using a templating system that auto-escapes, use
//  *   triple braces ({{{html}}}) or equivalent to prevent escaping.
//  * - NEVER concatenate HTML strings inline.  Use fixed template
//  *   functions or build complete documents with template literals.
//  * - Ensure <a> tags are not broken (no missing quotes, no
//  *   line breaks inside attributes, no escaped characters).
//  *   A broken <a> tag will cause CSS styles to render as text.
//  * - Always send email as multipart/alternative with separate
//  *   text and html parts; do not embed HTML inside the text field.
//  * - Log final HTML before sending to detect any corruption early.
//  *
//  * Failure to follow these rules will result in rendering bugs where
//  * CSS appears as visible text and buttons are malformed in inboxes.
//  */

// import { authenticateToken, requireUser } from '../middleware/auth.js';
// import EmailProvider from '../models/EmailProvider.js';
// import EmailLog from '../models/EmailLog.js';
// import { sendEmailWithProvider, decodeHtmlEntities } from '../utils/emailSenders.js';
// // HTML-to-plain-text conversion is no longer performed by the backend.
// // import { htmlToPlainText } from '../utils/htmlSanitizer.js';
// import { generateProfessionalEmailTemplate, validateEmailHtml, extractBodyContent } from '../utils/emailTemplates.js';
// // The following imports were required when we were performing CSS inlining
// // and HTML sanitization.  The requirements have changed: we now pass the
// // sender-provided HTML through untouched, exactly the same way the standalone
// // sender script does.  All processing/inlining logic has been removed, so
// // these modules are no longer used.
// // validation helper was previously imported but is no longer required
// // since we no longer mutate or inspect HTML.  The sender is expected
// // to provide valid email-ready HTML.

// // NOTE: cssInliner and emailCssProcessor imports were intentionally dropped.
// import placeholderService from '../services/placeholderService.js';
// import path from 'path';
// import fs from 'fs';
// import cloudinary from 'cloudinary';
// import crypto from 'crypto';

// const router = express.Router();

// // Configure Cloudinary from env
// cloudinary.v2.config({
//   cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
//   api_key: process.env.CLOUDINARY_API_KEY,
//   api_secret: process.env.CLOUDINARY_API_SECRET,
// });

// // =====================
// // PROFESSIONAL PLACEHOLDER SYSTEM (like high-volume senders)
// // =====================
// // Supports placeholders like {RECIPIENT_NAME}, {RECIPIENT_EMAIL}, etc.
// // All placeholders are replaced using simple regex substitution

// function capitalize(str) {
//   if (str && typeof str === 'string') {
//     return str.charAt(0).toUpperCase() + str.slice(1);
//   }
//   return str;
// }

// // =====================
// // PLACEHOLDER VALUE GENERATORS
// // =====================

// // Generate random 10-digit number
// function generateRandom10DigitNumber() {
//   return Math.floor(1000000000 + Math.random() * 9000000000).toString();
// }

// // Normalize filenames to avoid invalid extensions (Resend rejects ".com" etc)
// function normalizeFilename(name, contentType) {
//   if (!name) return name;
//   let clean = name.replace(/[\/]/g, '_').replace(/\s+/g, '_');
//   // remove characters that may cause provider errors
//   clean = clean.replace(/@/g, '_');
//   // strip problematic trailing tokens from raw curly placeholders
//   clean = clean.replace(/\.com$/i, '').replace(/\.net$/i, '');
//   const mapping = {
//     'application/pdf': 'pdf',
//     'image/jpeg': 'jpg',
//     'image/png': 'png',
//     'image/gif': 'gif',
//     'application/msword': 'doc',
//     'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
//   };
//   const ext = mapping[contentType];
//   if (ext) {
//     // if the cleaned name doesn’t already end in the correct extension, append it
//     if (!clean.toLowerCase().endsWith('.' + ext)) {
//       clean = clean + '.' + ext;
//     }
//   }
//   // trim any trailing period left behind
//   clean = clean.replace(/\.$/, '');
//   return clean;
// }

// // Generate random string (7-10 chars, alphanumeric)
// function generateRandomString() {
//   const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
//   const len = 7 + Math.floor(Math.random() * 4);
//   let result = '';
//   for (let i = 0; i < len; i++) {
//     result += chars.charAt(Math.floor(Math.random() * chars.length));
//   }
//   return result;
// }

// // Generate random MD5 hash
// function generateRandomMD5() {
//   return crypto.createHash('md5').update(Math.random().toString()).digest('hex');
// }

// // Generate random path
// function generateRandomPath() {
//   const segments = ['user', 'data', 'files', 'documents', 'assets', 'media', 'uploads'];
//   const randomSegments = [];
//   const length = 2 + Math.floor(Math.random() * 3);
//   for (let i = 0; i < length; i++) {
//     randomSegments.push(segments[Math.floor(Math.random() * segments.length)] + Math.floor(Math.random() * 1000));
//   }
//   return '/' + randomSegments.join('/');
// }

// // Generate random tracking link
// function generateRandomLink() {
//   const baseUrl = 'https://example.com/track';
//   const trackId = Math.random().toString(36).substring(2, 8) + Math.random().toString(36).substring(2, 8);
//   return `${baseUrl}/${trackId}`;
// }

// // Generate fake company name
// function generateFakeCompanyName() {
//   const prefixes = ['Tech', 'Data', 'Digital', 'Smart', 'Cloud', 'Web', 'Cyber', 'Next', 'Prime', 'Ultra', 'Pro', 'Mega', 'Elite'];
//   const suffixes = ['Nova', 'Solutions', 'Systems', 'Labs', 'Hub', 'Works', 'Wave', 'Stream', 'Tech', 'Sync', 'Flow', 'Link', 'Direct'];
//   const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
//   const suffix = suffixes[Math.floor(Math.random() * suffixes.length)];
//   return `${prefix}${suffix}`;
// }

// // Generate fake company email
// function generateFakeCompanyEmail() {
//   const companyName = generateFakeCompanyName();
//   const domains = ['com', 'net', 'io', 'co', 'org', 'us'];
//   const domain = domains[Math.floor(Math.random() * domains.length)];
//   return `contact@${companyName.toLowerCase()}.${domain}`;
// }

// // Generate fake company full info
// function generateFakeCompanyEmailAndFullName() {
//   const firstNames = ['John', 'Jane', 'Michael', 'Sarah', 'James', 'Emily', 'David', 'Lisa', 'Robert', 'Jennifer'];
//   const lastNames = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez'];
//   const firstName = firstNames[Math.floor(Math.random() * firstNames.length)];
//   const lastName = lastNames[Math.floor(Math.random() * lastNames.length)];
//   const email = generateFakeCompanyEmail();
//   return `${firstName} ${lastName} <${email}>`;
// }

// // Encode email in Base64
// function encodeBase64(str) {
//   return Buffer.from(str).toString('base64');
// }

// function replaceBracedPlaceholders(content, placeholders) {
//   if (!content || typeof content !== 'string') return content;
//   let replacedContent = content;
//   for (const [placeholder, value] of Object.entries(placeholders)) {
//     const regex = new RegExp(`{${placeholder}}`, 'g');
//     replacedContent = replacedContent.replace(regex, String(value || ''));
//   }
//   return replacedContent;
// }

// // Multer setup for attachments
// const upload = multer({ dest: 'uploads/email_attachments/' });


// // Helper function to inject image into HTML body
// function injectImageIntoHtml(htmlContent, bodyImageData, placeholders = {}) {
//   if (!bodyImageData) return htmlContent;

//   try {
//     const imageObj = typeof bodyImageData === 'string' ? JSON.parse(bodyImageData) : bodyImageData;
//     let src = imageObj.url || imageObj.base64 || imageObj.src;
//     let link = imageObj.link;

//     if (!src) return htmlContent;

//     // Replace any braced placeholders in src and link using the provided placeholders map
//     try {
//       if (typeof src === 'string' && Object.keys(placeholders || {}).length > 0) {
//         src = replaceBracedPlaceholders(src, placeholders);
//       }
//     } catch (e) {
//       console.warn('[Email Send] Failed to replace placeholders in image src:', e.message);
//     }

//     try {
//       if (typeof link === 'string' && Object.keys(placeholders || {}).length > 0) {
//         link = replaceBracedPlaceholders(link, placeholders);
//       }
//     } catch (e) {
//       console.warn('[Email Send] Failed to replace placeholders in image link:', e.message);
//     }

//     // Create image HTML with optional link wrapping
//     let imageHtml = `<img src="${src}" alt="Email image" style="max-width: 100%; height: auto; display: block; margin: 1em auto;" />`;

//     if (link) {
//       imageHtml = `<a href="${link}" style="text-decoration: none;"><div>${imageHtml}</div></a>`;
//     }

//     // Inject image: if htmlContent is empty, just return the image; otherwise append with spacing
//     if (!htmlContent || htmlContent.trim().length === 0) {
//       return imageHtml;
//     }
//     return `${htmlContent}\n<br />\n${imageHtml}`;
//   } catch (e) {
//     console.warn('[Email Send] Failed to parse bodyImage:', e.message);
//     return htmlContent;
//   }
// }

// // **HTML HELPER FUNCTIONS REMOVED**
// // The previous implementation contained several helper routines that
// // manipulated or validated HTML (`extractQuillContent`,
// // `validateAndCleanHtmlForEmail`, `ensureHtmlStructure`, `applyBodyStyling`).
// // These were used to try to make the HTML safe for email clients, wrap
// // partial fragments, strip Quill wrappers, etc.  Per the latest requirement
// // the backend no longer touches or inspects HTML; whatever string is sent by
// // the client is forwarded directly to the email provider.  To avoid accidental
// // invocation we have removed all of that code from this file.

// // If you need a reference to the old logic it is available in the git
// // history or documentation files; do not reintroduce any HTML processing
// // unless there is a compelling new requirement.

// // ensureHtmlStructure logic removed – HTML handling is now completely delegated
// // to the sender.  Content is forwarded exactly as provided without any
// // wrapping, validation, or templating.  The old implementation lived here but
// // has been deleted to avoid confusion.

// // applyBodyStyling removed: HTML is passed through without any additional spacing or alignment wrappers.
// // Save or update email provider settings
// // When users supply SMTP configuration we also run a quick connection
// // verification to catch typos/blocked ports before they attempt to send.
// router.post('/settings', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const { provider, smtp, aws, resend, fromEmail } = req.body;
//     const userId = req.user._id;

//     console.log('[emailSettings] POST /settings called, provider=', provider);
//     if (provider === 'smtp' && smtp) {
//       console.log('[emailSettings] SMTP settings provided:', {
//         host: smtp.host,
//         port: smtp.port,
//         encryption: smtp.encryption,
//         requireAuth: smtp.requireAuth,
//       });
//     }

//     // Save settings without blocking on SMTP verification.
//     // Users can test connections separately using POST /settings/test endpoint.
//     let doc = await EmailProvider.findOne({ userId });
//     if (!doc) doc = new EmailProvider({ userId });
//     doc.provider = provider;
//     doc.smtp = smtp || {};
//     doc.aws = aws || {};
//     doc.resend = resend || {};
//     doc.fromEmail = fromEmail || '';
//     doc.updatedAt = new Date();
//     console.log('[emailSettings] Saving EmailProvider for user:', userId);
//     await doc.save();
//     console.log('[emailSettings] EmailProvider saved for user:', userId, 'provider:', doc.provider);
//     res.json({ success: true, message: 'Settings saved successfully. Use the test connection button to verify SMTP credentials.' });
//   } catch (error) {
//     console.error('[emailSettings] POST /settings error:', error);
//     res.status(500).json({ success: false, message: error.message });
//   }
// });

// // Get current email provider settings
// router.get('/settings', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const doc = await EmailProvider.findOne({ userId: req.user._id });
//     if (!doc) {
//       res.json({ settings: null });
//       return;
//     }
//     // Transform nested structure to flat structure for frontend
//     const settings = {
//       provider: doc.provider || 'smtp',
//       smtpHost: doc.smtp?.host || '',
//       smtpPort: doc.smtp?.port || '',
//       smtpUser: doc.smtp?.username || '',
//       smtpPass: doc.smtp?.password || '',
//       smtpEncryption: doc.smtp?.encryption || 'ssl',
//       awsAccessKeyId: doc.aws?.username || '',
//       awsSecretAccessKey: doc.aws?.password || '',
//       awsRegion: doc.aws?.region || '',
//       resendApiKey: doc.resend?.apiKey || '',
//       fromEmail: doc.fromEmail || '',
//     };
//     res.json({ settings });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// // POST /settings/test will perform connection verification without
// // persisting any data.  Useful for checking SMTP credentials and network
// // reachability before attempting to send email.
// router.post('/settings/test', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const { provider, smtp } = req.body;

//     console.log('[emailSettings] POST /settings/test called, provider=', provider);
//     if (provider === 'smtp') {
//       if (!smtp || !smtp.host) {
//         return res.json({ success: false, message: 'SMTP host is required' });
//       }
//       console.log('[emailSettings] Testing SMTP connection to', smtp.host, 'port', smtp.port, 'encryption', smtp.encryption);

//       try {
//         const transportConfig = {
//           host: smtp.host,
//           port: Number(smtp.port || 587),
//           logger: false,
//           connectionTimeout: 10000,
//           greetingTimeout: 10000,
//           socketTimeout: 10000,
//         };
//         const encryption = smtp.encryption || 'ssl';
//         if (encryption === 'ssl') {
//           transportConfig.secure = true;
//         } else if (encryption === 'tls') {
//           transportConfig.secure = false;
//           transportConfig.requireTLS = true;
//           transportConfig.tls = { rejectUnauthorized: false };
//         } else if (encryption === 'none') {
//           transportConfig.secure = false;
//         }
//         const requireAuth = smtp.requireAuth !== false;
//         if (requireAuth) {
//           transportConfig.auth = {
//             user: smtp.username,
//             pass: smtp.password,
//           };
//         }
//         const transporter = nodemailer.createTransport(transportConfig);
//         await transporter.verify();
//         console.log('[emailSettings] SMTP test successful');
//         return res.json({ success: true, message: 'SMTP connection successful' });
//       } catch (verifyErr) {
//         console.warn('[emailSettings] SMTP test failed:', verifyErr.message);
//         let msg = `Connection failed: ${verifyErr.message}`;
        
//         if (/timeout/i.test(verifyErr.message) || verifyErr.code === 'ETIMEDOUT' || verifyErr.code === 'ECONNREFUSED') {
//           msg = 'Connection timeout. Verify SMTP host and port are correct and network allows outbound connections.';
//         } else if (/auth/i.test(verifyErr.message) || verifyErr.code === 'EAUTH') {
//           msg = 'Authentication failed. Check your SMTP username and password.';
//         }
        
//         return res.json({ success: false, message: msg });
//       }
//     }

//     // non-SMTP providers don't require verification
//     return res.json({ success: true });
//   } catch (error) {
//     console.error('[emailSettings] SMTP test error:', error);
//     res.json({ success: false, message: error.message });
//   }
// });

// // =====================
// // SEND EMAIL - PROFESSIONAL PLACEHOLDER SYSTEM
// // =====================
// // Uses braced placeholders like {RECIPIENT_NAME}, {RECIPIENT_EMAIL}, etc.
// // Works exactly like professional mass email senders
// router.post('/send', authenticateToken, requireUser, upload.array('attachments'), async (req, res) => {
//   try {
//     const userId = req.user._id;
//     const { to, bcc, subject, body, bodyPlainText, replyTo, fromName, fromEmail, bodyImage, ctaText, ctaLink, htmlAlignment, htmlMarginTop, htmlMarginBottom } = req.body;
//     const timezone = req.body.timezone || 'UTC';
//     const files = req.files || [];
    
//     console.log('\n\n⚠️⚠️⚠️ [Email Send] CRITICAL EXTRACTION CHECK ⚠️⚠️⚠️');
//     console.log('bodyPlainText extracted:', bodyPlainText);
//     console.log('bodyPlainText type:', typeof bodyPlainText);
//     console.log('bodyPlainText length:', bodyPlainText?.length || 0);
//     console.log('Direct req.body.bodyPlainText:', req.body.bodyPlainText);
//     console.log('All request body keys:', Object.keys(req.body));
//     console.log('⚠️⚠️⚠️ END CRITICAL CHECK ⚠️⚠️⚠️\n');
    
//     // Validate required fields
//     console.log('[Email Send] Required fields check:', { hasSubject: !!subject });
//     if (!subject) {
//       console.error('[Email Send] Validation failed: Subject missing');
//       return res.status(400).json({ success: false, error: 'Subject is required' });
//     }
    
//     const hasBody = body && body.trim().length > 0 && body.trim() !== '<p><br></p>';
//     const hasPlainText = bodyPlainText && bodyPlainText.trim().length > 0;
//     const hasCtaLink = ctaLink && ctaLink.trim().length > 0;
//     let hasImage = false;
//     let bodyImageObj = null;
    
//     // Parse bodyImage if provided (may contain base64 or a direct URL/link)
//     if (bodyImage) {
//       try {
//         bodyImageObj = typeof bodyImage === 'string' ? JSON.parse(bodyImage) : bodyImage;
//         // treat either a base64 blob or a url as "image present" for
//         // validation purposes.  the front-end may send only a link when the
//         // user chooses an external image rather than uploading one.
//         hasImage = !!(bodyImageObj && (bodyImageObj.base64 || bodyImageObj.url));
//       } catch (e) {
//         console.warn('[Email Send] Failed to parse bodyImage:', e.message);
//       }
//     }
    
//     console.log('[Email Send] Content validation:', { hasBody, hasPlainText, hasImage, hasCtaLink });
    
//     if (!hasBody && !hasPlainText && !hasImage && !hasCtaLink) {
//       console.error('[Email Send] Validation failed: No content provided', { hasBody, hasPlainText, hasImage, hasCtaLink });
//       return res.status(400).json({ success: false, error: 'Please provide at least one of: email body, plain text, image, or CTA link' });
//     }
    
//     // Get email provider
//     const providerDoc = await EmailProvider.findOne({ userId });
//     if (!providerDoc) {
//       return res.status(400).json({ success: false, error: 'No email provider configured.' });
//     }
    
//     // Upload image to Cloudinary if provided
//     if (bodyImageObj && bodyImageObj.base64 && process.env.CLOUDINARY_CLOUD_NAME) {
//       try {
//         const uploadResult = await cloudinary.v2.uploader.upload(bodyImageObj.base64, {
//           folder: 'email_images',
//           resource_type: 'image',
//         });
//         if (uploadResult && uploadResult.secure_url) {
//           bodyImageObj.url = uploadResult.secure_url;
//           delete bodyImageObj.base64;
//           console.log('[Email Send] Image uploaded to Cloudinary:', bodyImageObj.url);
//         }
//       } catch (e) {
//         console.warn('[Email Send] Cloudinary upload failed:', e.message);
//       }
//     }
//     // log final bodyImageObj for diagnostics (may include url/link)
//     if (bodyImageObj) {
//       console.log('[Email Send] Final bodyImage object:', bodyImageObj);
//     }
    
//     // Parse recipients
//     const toArray = to ? (Array.isArray(to) ? to : to.split(/,|\n/).map(e => e.trim()).filter(Boolean)) : [];
//     const bccArray = bcc ? (Array.isArray(bcc) ? bcc : bcc.split(/,|\n/).map(e => e.trim()).filter(Boolean)) : [];
    
//     console.log('[Email Send] Recipients parsed:', { toCount: toArray.length, bccCount: bccArray.length, toArray, bccArray });
    
//     if (toArray.length === 0 && bccArray.length === 0) {
//       console.error('[Email Send] Validation failed: No recipients', { toArray, bccArray });
//       return res.status(400).json({ success: false, error: 'At least one recipient is required' });
//     }
    
//     // Prepare attachments (from multer `files`)
//     // Safety check: ensure files is an array
//     console.log('[Email Send] 📎 ATTACHMENT PROCESSING - Incoming files:', {
//       filesType: typeof files,
//       filesIsArray: Array.isArray(files),
//       filesLength: files?.length || 0,
//       filesValue: files,
//     });
    
//     let filesArray = [];
//     try {
//       filesArray = Array.isArray(files) ? files : (files ? [files] : []);
//       console.log('[Email Send] 📎 Files converted to array successfully:', filesArray.length, 'file(s)');
//     } catch (fileError) {
//       console.error('[Email Send] 📎 ERROR converting files to array:', {
//         message: fileError.message,
//         filesType: typeof files,
//       });
//       filesArray = [];
//     }
    
//     let attachments = [];
//     try {
//       attachments = filesArray.map(file => ({
//         filename: file.originalname,
//         path: file.path,
//         contentType: file.mimetype,
//       }));
//       console.log('[Email Send] 📎 Attachments mapped successfully:', attachments.map(a => ({ filename: a.filename, path: a.path, contentType: a.contentType })));
//     } catch (mapError) {
//       console.error('[Email Send] 📎 ERROR mapping attachment files:', {
//         message: mapError.message,
//         filesArrayLength: filesArray.length,
//         filesArraySample: filesArray.slice(0, 1),
//       });
//       attachments = [];
//     }
    
//     console.log('[Email Send] 📎 FINAL ATTACHMENT RESULT:', {
//       totalAttachments: attachments.length,
//       attachmentDetails: attachments.map(a => ({ filename: a.filename, path: a.path, contentType: a.contentType })),
//     });

//     // Process each recipient with professional placeholder system
//     let successCount = 0;
//     let failureCount = 0;
//     const results = [];
    
//     // Combine all recipients
//     const allRecipients = [
//       ...toArray.map(email => ({ email, isTo: true })),
//       ...bccArray.map(email => ({ email, isTo: false }))
//     ];
    
//     for (const recipientData of allRecipients) {
//       try {
//         const recipientEmail = recipientData.email;
//         const isTo = recipientData.isTo;
        
//         // Extract recipient info from email
//         const emailLocalPart = recipientEmail.split('@')[0];
//         const recipientName = capitalize(emailLocalPart.split('.')[0] || emailLocalPart);
//         const recipientDomain = recipientEmail.split('@')[1];
//         const recipientDomainName = capitalize(recipientDomain.split('.')[0]);
        
//         // Get current date/time
//         const currentDate = new Date().toLocaleDateString();
//         const currentTime = new Date().toLocaleTimeString();
        
//         // Build braced placeholder map (professional sender style)
//         // Includes ALL professional system placeholders
//         const placeholderMap = {
//           'RECIPIENT_NAME': recipientName,
//           'RECIPIENT_EMAIL': recipientEmail,
//           'RECIPIENT_DOMAIN': recipientDomain,
//           'RECIPIENT_DOMAIN_NAME': recipientDomainName,
//           'RECIPIENT_BASE64_EMAIL': encodeBase64(recipientEmail),
//           'CURRENT_DATE': currentDate,
//           'CURRENT_TIME': currentTime,
//           'RANDOM_NUMBER10': generateRandom10DigitNumber(),
//           'RANDOM_STRING': generateRandomString(),
//           'RANDOM_MD5': generateRandomMD5(),
//           'RANDOM_PATH': generateRandomPath(),
//           'RANDLINK': generateRandomLink(),
//           'FAKE_COMPANY': generateFakeCompanyName(),
//           'FAKE_COMPANY_EMAIL': generateFakeCompanyEmail(),
//           'FAKE_COMPANY_EMAIL_AND_FULLNAME': generateFakeCompanyEmailAndFullName(),
//         };
        
//         // Replace braced placeholders in subject and body
//         let renderedSubject = replaceBracedPlaceholders(subject, placeholderMap);
//         let renderedBody = replaceBracedPlaceholders(body || '', placeholderMap);
//         // 🔧 If any placeholders produced escaped HTML (e.g. &lt; &gt;), decode them now
//         if (typeof renderedBody === 'string') {
//           const beforeDecode = renderedBody;
//           renderedBody = decodeHtmlEntities(renderedBody);
//           if (beforeDecode !== renderedBody) {
//             console.log('[Email Send] 🔧 decoded placeholders in HTML body (escaped entities removed)');
//           }
//         }
//         // 📌 INJECT BODY IMAGE IF PRESENT (and after placeholders so link can use them)
//         if (bodyImageObj) {
//           renderedBody = injectImageIntoHtml(renderedBody, bodyImageObj, placeholderMap);
//           console.log('[Email Send] Body image injected into HTML for recipient', recipientEmail);
//         }

//         let renderedPlainText = bodyPlainText ? replaceBracedPlaceholders(bodyPlainText, placeholderMap) : null;
//         // if there is no plain text but we have an image URL or link, provide a simple fallback
//         if (!renderedPlainText && bodyImageObj) {
//           const textParts = [];
//           if (bodyImageObj.url) textParts.push(`Image: ${bodyImageObj.url}`);
//           if (bodyImageObj.link) textParts.push(`Link: ${bodyImageObj.link}`);
//           renderedPlainText = textParts.join(' ');
//         }
//         let renderedCtaText = ctaText ? replaceBracedPlaceholders(ctaText, placeholderMap) : null;
//         let renderedCtaLink = ctaLink ? replaceBracedPlaceholders(ctaLink, placeholderMap) : null;
//         // ✅ CRITICAL Fix: Replace placeholders in FROM fields and REPLY-TO
//         let renderedFromName = fromName ? replaceBracedPlaceholders(fromName, placeholderMap) : null;
//         let renderedFromEmail = fromEmail ? replaceBracedPlaceholders(fromEmail, placeholderMap) : null;
//         let renderedReplyTo = replyTo ? replaceBracedPlaceholders(replyTo, placeholderMap) : null;
        
//         console.log(`[Email Send] Rendering for ${recipientEmail}: subject="${renderedSubject.substring(0, 50)}..."`);
//         console.log(`[Email Send] Rendered CTA for ${recipientEmail}:`, { 
//           ctaText: renderedCtaText || 'none', 
//           ctaLink: renderedCtaLink || 'none' 
//         });
//         console.log(`[Email Send] Rendered Plain Text for ${recipientEmail}:`, {
//           length: renderedPlainText?.length || 0,
//           preview: renderedPlainText?.substring(0, 100) || 'AUTO-GENERATED FROM HTML'
//         });
//         console.log(`[Email Send] Rendered FROM fields for ${recipientEmail}:`, { 
//           fromName: renderedFromName || 'NOT SET', 
//           fromEmail: renderedFromEmail || 'NOT SET',
//           replyTo: renderedReplyTo || 'NOT SET'
//         });
        
//         // Image injection is disabled – we no longer modify the HTML at all.
//         // renderedBody = injectImageIntoHtml(renderedBody, bodyImageObj, placeholderMap);
        
//         // Wrap the sender-provided HTML in a professional email template structure.
//         // This ensures proper DOCTYPE, meta tags, charset, and outer container
//         // for consistent rendering across all email clients (Gmail, Outlook, etc.).
//         // The user's HTML content becomes the inner 'content' of the template.
        
//         // 🔍 DIAGNOSTIC: Before template wrapping (decode entities to check real content)
//         const decodedBefore = decodeHtmlEntities(renderedBody || '');
//         console.log(`[Email Send] 🔍 HTML BEFORE TEMPLATE WRAPPING for ${recipientEmail}:`, {
//           length: decodedBefore.length,
//           hasDoctype: decodedBefore.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasTableTag: decodedBefore.includes('<table') ? 'YES' : 'NO',
//           hasStyleAttr: decodedBefore.includes('style=') ? 'YES' : 'NO',
//           hasEscapedHtml: (decodedBefore.includes('&lt;') || decodedBefore.includes('&gt;')) ? 'YES - STILL ESCAPED' : 'NO',
//           lineCount: decodedBefore.split('\n').length || 0,
//           preview_first200: decodedBefore.substring(0, 200) || 'EMPTY',
//           preview_last200: decodedBefore.substring(Math.max(0, decodedBefore.length - 200)) || 'EMPTY',
//         });
        
//         // ✅ CRITICAL FIX: If the HTML is already a complete document (has DOCTYPE, html, body tags),
//         // send it as-is without ANY wrapping. The wrapper was causing the original HTML
//         // to be corrupted by being wrapped inside paragraphs.
//         const isCompleteDocument = decodedBefore.includes('<!DOCTYPE') && 
//                                     decodedBefore.includes('<html') && 
//                                     decodedBefore.includes('<body');
        
//         if (isCompleteDocument) {
//           console.log('[Email Send] ✅ Complete HTML document detected - sending as-is WITHOUT wrapper');
//           // Use the decoded version directly, no template wrapping
//           renderedBody = decodedBefore;
//         } else {
//           // For fragments, apply the template wrapper
//             console.log('[Email Send] HTML fragment detected - wrapping in professional email template');
//             // If the fragment accidentally contains a full document, extract only the inner body
//             let contentToWrap = renderedBody;
//             if (/<!DOCTYPE/i.test(renderedBody) || /<html/i.test(renderedBody)) {
//               contentToWrap = extractBodyContent(renderedBody);
//               console.log('[Email Send] 🔧 Extracted inner <body> for wrapping to avoid nested documents');
//             }
//             const templateWrappedHtml = generateProfessionalEmailTemplate(contentToWrap);
//             // Decode after wrapping as well in case the user HTML contained escaped segments
//             let decodedWrapped = decodeHtmlEntities(templateWrappedHtml);
//             if (decodedWrapped !== templateWrappedHtml) {
//               console.log('[Email Send] 🔧 decoded escaped entities introduced during wrapping');
//             }
//             renderedBody = decodedWrapped;
//         }
        
//         // 🔍 DIAGNOSTIC: After template processing
//         const decodedAfter = decodeHtmlEntities(renderedBody || '');
//         console.log(`[Email Send] 🔍 HTML FINAL for ${recipientEmail}:`, {
//           length: decodedAfter.length,
//           hasDoctype: decodedAfter.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasNestedTables: (decodedAfter.match(/<table/g) || []).length,
//           hasStyleAttr: decodedAfter.includes('style=') ? 'YES' : 'NO',
//           hasEscapedHtml: (decodedAfter.includes('&lt;') || decodedAfter.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
//           lineCount: decodedAfter.split('\n').length || 0,
//           preview_first200: decodedAfter.substring(0, 200) || 'EMPTY',
//           preview_last200: decodedAfter.substring(Math.max(0, decodedAfter.length - 200)) || 'EMPTY',
//         });

//         // Auto-generate plain text if not provided (disabled)
//         // if (!renderedPlainText) {
//         //   renderedPlainText = htmlToPlainText(renderedBody);
//         // }

//         // 🔧 DIAGNOSTIC: Before plain text cleanup in routes
//         const beforeCleanupRoute = renderedPlainText;
//         const beforeLinesRoute = beforeCleanupRoute.split('\n');
//         const blankLineCountRoute = beforeLinesRoute.filter(line => line.trim().length === 0).length;
//         console.log(`[Email Send] 🔧 PLAIN TEXT BEFORE CLEANUP:`, {
//           totalLength: beforeCleanupRoute.length,
//           totalLines: beforeLinesRoute.length,
//           blankLines: blankLineCountRoute,
//           consec_newlines: (beforeCleanupRoute.match(/\n\n+/g) || []).length,
//           preview: beforeCleanupRoute.substring(0, 80),
//         });
        
//         // ✅ CRITICAL: Preserve original formatting while cleaning excess whitespace
//         // Only collapse 3+ consecutive newlines to 2, preserve 1-2 blank lines for readability
//         renderedPlainText = renderedPlainText
//           .replace(/\n\n\n+/g, '\n\n')  // Collapse 3+ newlines to 2 (preserve structure)
//           .replace(/[ \t]+$/gm, '')  // Remove trailing spaces from each line
//           .trim();  // Remove leading/trailing whitespace
        
//         // 🔧 DIAGNOSTIC: After cleanup
//         const afterCleanupRoute = renderedPlainText;
//         const afterLinesRoute = afterCleanupRoute.split('\n');
//         console.log(`[Email Send] 🔧 PLAIN TEXT AFTER CLEANUP:`, {
//           totalLength: afterCleanupRoute.length,
//           totalLines: afterLinesRoute.length,
//           blankLines: (afterLinesRoute.filter(line => line.trim().length === 0).length),
//           reduction_chars: (beforeCleanupRoute.length - afterCleanupRoute.length),
//           preview: afterCleanupRoute.substring(0, 80),
//         });
        
//         // Send email
//         const recipientList = isTo ? [recipientEmail] : [];
//         const bccList = isTo ? [] : [recipientEmail];
        
//         console.log(`[Email Send] ⚠️  CRITICAL CHECK before sendEmailWithProvider - Recipient: ${recipientEmail}`, {
//           bodyPlainTextOriginal: bodyPlainText?.substring(0, 100) || 'ORIGINAL NOT PROVIDED',
//           renderedPlainTextPreview: renderedPlainText?.substring(0, 100) || 'NOT SET/EMPTY',
//           renderedPlainTextLength: renderedPlainText?.length || 0,
//           bodyHTMLLength: renderedBody?.length || 0,
//           htmlDocHasProperStructure: renderedBody?.includes('<!DOCTYPE') && renderedBody?.includes('</html>') ? 'YES' : 'NO',
//           ctaTextValue: renderedCtaText || 'NOT SET',
//           ctaLinkValue: renderedCtaLink || 'NOT SET',
//         });
        
//         // helper: ensure attachment name has safe/expected extension and no illegal characters
//         const normalizeFilename = (name, contentType) => {
//           if (!name) return name;
//           // strip path characters and collapse spaces
//           let clean = name.replace(/[\/]/g, '_').replace(/\s+/g, '_');
//           // remove characters that may cause provider errors
//           clean = clean.replace(/@/g, '_');
//           // strip trailing .com/.net tokens that might have remained
//           clean = clean.replace(/\.com$/i, '').replace(/\.net$/i, '');
//           const mapping = {
//             'application/pdf': 'pdf',
//             'image/jpeg': 'jpg',
//             'image/png': 'png',
//             'image/gif': 'gif',
//             'application/msword': 'doc',
//             'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
//           };
//           const ext = mapping[contentType];
//           if (ext) {
//             if (!clean.toLowerCase().endsWith('.' + ext)) {
//               clean = clean + '.' + ext;
//             }
//           }
//           // trim trailing dot
//           clean = clean.replace(/\.$/, '');
//           return clean;
//         };

//         // replace placeholders in attachment filenames for this recipient
//         let attachmentsForRecipient = [];
//         if (attachments && Array.isArray(attachments)) {
//           attachmentsForRecipient = attachments.map(att => {
//             let newName = replaceBracedPlaceholders(att.filename || '', placeholderMap);
//             newName = normalizeFilename(newName, att.contentType);
//             return { ...att, filename: newName };
//           });
//         }

//         const result = await sendEmailWithProvider({
//           providerDoc,
//           to: recipientList,
//           bcc: bccList,
//           subject: renderedSubject,
//           body: renderedBody,
//           bodyPlainText: renderedPlainText,
//           ctaText: renderedCtaText,
//           ctaLink: renderedCtaLink,
//           replyTo: renderedReplyTo,
//           fromName: renderedFromName,
//           fromEmail: renderedFromEmail,
//           attachments: attachmentsForRecipient,
//         });
//         if (result.success) {
//           successCount++;
//         } else {
//           failureCount++;
//           console.error('[Email Send] Provider reported failure for', recipientEmail, 'error:', result.error);
//         }
        
//         results.push({
//           email: recipientEmail,
//           success: result.success,
//           error: result.error || null,
//         });
        
//         // Log email
//         try {
//           await EmailLog.create({
//             userId,
//             to: recipientList,
//             bcc: bccList,
//             subject: renderedSubject,
//             body: renderedBody,
//             bodyPlainText: renderedPlainText,
//             ctaText: renderedCtaText,
//             ctaLink: renderedCtaLink,
//             attachments: attachments.map(a => a.path),
//             replyTo,
//             fromName,
//             provider: providerDoc.provider,
//             status: result.success ? 'Success' : 'Failed',
//             error: result.error || null,
//             sentAt: new Date(),
//           });
//         } catch (logError) {
//           console.error('Failed to log email:', logError);
//         }
//       } catch (error) {
//         failureCount++;
//         results.push({
//           email: recipientData.email,
//           success: false,
//           error: error.message,
//         });
//         console.error(`Error sending to ${recipientData.email}:`, error.message);
//       }
//     }
    
//     console.log(`[Email Send] Complete: ${successCount} successful, ${failureCount} failed`);
    
//     // Build response object with error message for partial failures
//     const responseObj = {
//       success: failureCount === 0,
//       summary: {
//         total: allRecipients.length,
//         successful: successCount,
//         failed: failureCount,
//       },
//       results,
//     };
//     if (!responseObj.success) {
//       responseObj.error = `Failed to send to ${failureCount} recipient${failureCount === 1 ? '' : 's'}`;
//     }
//     console.log('[Email Send] Responding with result object:', responseObj);
//     res.json(responseObj);

//     // === CLEANUP: remove uploaded attachment files now that email(s) have been sent ===
//     attachments.forEach(att => {
//       fs.unlink(att.path, (err) => {
//         if (err) console.warn('[Email Send] Failed to delete attachment file', att.path, err.message);
//       });
//     });
//   } catch (error) {
//     console.error('[Email Send] Unhandled error:', {
//       message: error.message,
//       stack: error.stack,
//       statusCode: error.statusCode || 500
//     });
//     res.status(error.statusCode || 500).json({ success: false, error: error.message });
//   }
// });

// // =====================
// // BULK SEND WITH PLACEHOLDERS (Merge Tags)
// // =====================
// // Endpoint: POST /api/email/send-bulk
// // Sends personalized emails with placeholder replacement
// // 
// // Request body:
// // {
// //   "subject": "Hello [FirstName]",
// //   "body": "<p>Hi [FirstName], your email is [Email]</p>",
// //   "recipients": [
// //     { "email": "john@example.com", "firstName": "John", "lastName": "Doe" },
// //     { "email": "jane@example.com", "firstName": "Jane", "lastName": "Smith" }
// //   ],
// //   "format": "html",
// //   "timezone": "UTC"
// // }
// router.post('/send-bulk', authenticateToken, requireUser, upload.array('attachments'), async (req, res) => {
//   try {
//     const userId = req.user._id;
//     const { subject, body, bodyPlainText, recipients, replyTo, fromName, fromEmail, timezone = 'UTC' } = req.body;
//     const files = req.files || [];

//     // Validate required fields
//     if (!subject || !body) {
//       return res.status(400).json({ success: false, error: 'Subject and HTML body are required' });
//     }

//     if (!Array.isArray(recipients) || recipients.length === 0) {
//       return res.status(400).json({ success: false, error: 'At least one recipient is required' });
//     }

//     // Validate recipient data
//     const validRecipients = recipients.filter(r => r && r.email);
//     if (validRecipients.length === 0) {
//       return res.status(400).json({ success: false, error: 'Recipients must have email addresses' });
//     }

//     console.log(`[Bulk Send] Processing ${validRecipients.length} recipients with placeholders`);

//     // Get email provider
//     const providerDoc = await EmailProvider.findOne({ userId });
//     if (!providerDoc) {
//       return res.status(400).json({ success: false, error: 'No email provider configured.' });
//     }

//     // Validate provider configuration
//     if (providerDoc.provider === 'smtp' && (!providerDoc.smtp?.host || !providerDoc.smtp?.username)) {
//       return res.status(400).json({ success: false, error: 'SMTP provider not fully configured' });
//     }
//     if (providerDoc.provider === 'aws' && (!providerDoc.aws?.username || !providerDoc.aws?.password)) {
//       return res.status(400).json({ success: false, error: 'AWS provider not fully configured' });
//     }
//     if (providerDoc.provider === 'resend' && !providerDoc.resend?.apiKey) {
//       return res.status(400).json({ success: false, error: 'Resend API key not configured' });
//     }

//     // Prepare attachments (BULK SEND)
//     // Safety check: ensure files is an array
//     console.log('[Bulk Send] 📎 ATTACHMENT PROCESSING - Incoming files:', {
//       filesType: typeof files,
//       filesIsArray: Array.isArray(files),
//       filesLength: files?.length || 0,
//     });
    
//     let filesArray = [];
//     try {
//       filesArray = Array.isArray(files) ? files : (files ? [files] : []);
//       console.log('[Bulk Send] 📎 Files converted to array successfully:', filesArray.length, 'file(s)');
//     } catch (fileError) {
//       console.error('[Bulk Send] 📎 ERROR converting files to array:', fileError.message);
//       filesArray = [];
//     }
    
//     let attachments = [];
//     try {
//       attachments = filesArray.map(file => ({
//         filename: file.originalname,
//         path: file.path,
//         contentType: file.mimetype,
//       }));
//       console.log('[Bulk Send] 📎 Attachments mapped successfully:', attachments.length);
//     } catch (mapError) {
//       console.error('[Bulk Send] 📎 ERROR mapping attachment files:', mapError.message);
//       attachments = [];
//     }

//     // Process each recipient
//     let successCount = 0;
//     let failureCount = 0;
//     const results = [];

//     for (const recipient of validRecipients) {
//       try {
//         // Render subject and body with placeholders
//         const renderedSubject = placeholderService.render(subject, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         });

//         let renderedBody = placeholderService.render(body, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         });

//         // 🔍 DIAGNOSTIC: Before template wrapping in bulk send
//         console.log(`[Bulk Email Send] 🔍 HTML BEFORE WRAP for ${recipient.email}:`, {
//           length: renderedBody?.length || 0,
//           hasDoctype: renderedBody?.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasEscapedHtml: (renderedBody?.includes('&lt;') || renderedBody?.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
//           preview: renderedBody?.substring(0, 150) || 'EMPTY',
//         });
        
//         // ✅ CRITICAL FIX: If the HTML is already a complete document (has DOCTYPE, html, body tags),
//         // send it as-is WITHOUT ANY wrapping. Complete documents should never be wrapped.
//         const isCompleteDocBulk = renderedBody?.includes('<!DOCTYPE') && 
//                                   renderedBody?.includes('<html') && 
//                                   renderedBody?.includes('<body');
        
//         if (isCompleteDocBulk) {
//           console.log('[Bulk Email Send] ✅ Complete HTML document detected - sending as-is WITHOUT wrapper');
//           // Use as-is, no template wrapping
//         } else {
//           console.log('[Bulk Email Send] HTML fragment detected - wrapping in professional email template');
//           // If the fragment accidentally contains a full document, extract only the inner body
//           let contentToWrapBulk = renderedBody;
//           if (/<!DOCTYPE/i.test(renderedBody) || /<html/i.test(renderedBody)) {
//             contentToWrapBulk = extractBodyContent(renderedBody);
//             console.log('[Bulk Email Send] 🔧 Extracted inner <body> for wrapping to avoid nested documents');
//           }
//           const templateWrappedHtml = generateProfessionalEmailTemplate(contentToWrapBulk);
//           renderedBody = templateWrappedHtml;
//         }
        
//         // 🔍 DIAGNOSTIC: After template wrapping (or skipped) in bulk send
//         console.log(`[Bulk Email Send] 🔍 HTML FINAL for ${recipient.email}:`, {
//           length: renderedBody?.length || 0,
//           hasDoctype: renderedBody?.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasEscapedHtml: (renderedBody?.includes('&lt;') || renderedBody?.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
//           preview: renderedBody?.substring(0, 150) || 'EMPTY',
//         });

//         let renderedPlainText = null;
//         if (bodyPlainText) {
//           renderedPlainText = placeholderService.render(bodyPlainText, recipient, {
//             timezone,
//             sanitize: true,
//             logWarnings: false,
//           });
//         }

//         // ⚠️ IMPORTANT: Sanitization was removed for email HTML to prevent
//         // accidental escaping or alteration of the raw content.  The system
//         // now sends HTML exactly as provided after previous processing steps.
//         // If this function is called elsewhere the serializer will simply return
//         // the original string without modification (see htmlSanitizer.js).
//         // renderedBody = sanitizeHtmlForEmail(renderedBody);

//         // Auto-generate plain text if not provided (disabled in bulk send)
//         // if (!renderedPlainText) {
//         //   renderedPlainText = htmlToPlainText(renderedBody);
//         // }

//         // 🔧 DIAGNOSTIC: Before cleanup in bulk send
//         const beforeCleanupBulk = renderedPlainText;
//         const beforeLinesBulk = beforeCleanupBulk.split('\n');
//         const blankLineCountBulk = beforeLinesBulk.filter(line => line.trim().length === 0).length;
//         console.log(`[Email Send Bulk] 🔧 PLAIN TEXT BEFORE CLEANUP:`, {
//           totalLength: beforeCleanupBulk.length,
//           totalLines: beforeLinesBulk.length,
//           blankLines: blankLineCountBulk,
//           preview: beforeCleanupBulk.substring(0, 80),
//         });

//         // ✅ CRITICAL: Preserve original formatting while cleaning excess whitespace
//         // Only collapse 3+ consecutive newlines to 2, preserve 1-2 blank lines for readability
//         renderedPlainText = renderedPlainText
//           .replace(/\n\n\n+/g, '\n\n')  // Collapse 3+ newlines to 2 (preserve structure)
//           .replace(/[ \t]+$/gm, '')  // Remove trailing spaces from each line
//           .trim();  // Remove leading/trailing whitespace

//         // 🔧 DIAGNOSTIC: After cleanup
//         const afterCleanupBulk = renderedPlainText;
//         const afterLinesBulk = afterCleanupBulk.split('\n');
//         console.log(`[Email Send Bulk] 🔧 PLAIN TEXT AFTER CLEANUP:`, {
//           totalLength: afterCleanupBulk.length,
//           totalLines: afterLinesBulk.length,
//           blankLines: (afterLinesBulk.filter(line => line.trim().length === 0).length),
//           reduction_chars: (beforeCleanupBulk.length - afterCleanupBulk.length),
//           preview: afterCleanupBulk.substring(0, 80),
//         });

//         // ✅ CRITICAL FIX: Render FROM fields and REPLY-TO with placeholders
//         const renderedFromName = fromName ? placeholderService.render(fromName, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         }) : null;

//         const renderedFromEmail = fromEmail ? placeholderService.render(fromEmail, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         }) : null;

//         const renderedReplyTo = replyTo ? placeholderService.render(replyTo, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         }) : null;

//         // per-recipient attachments: render placeholders and sanitize names
//         let attachmentsForRecipient = [];
//         if (attachments && Array.isArray(attachments)) {
//           attachmentsForRecipient = attachments.map(att => {
//             let filename = placeholderService.render(att.filename || '', recipient, {
//               timezone,
//               sanitize: true,
//               logWarnings: false,
//             });
//             filename = normalizeFilename(filename, att.contentType);
//             return { ...att, filename };
//           });
//         }

//         // Send individual email
//         const result = await sendEmailWithProvider({
//           providerDoc,
//           to: [recipient.email],
//           bcc: [],
//           subject: renderedSubject,
//           body: renderedBody,
//           bodyPlainText: renderedPlainText,
//           replyTo: renderedReplyTo,
//           fromName: renderedFromName,
//           fromEmail: renderedFromEmail,
//           attachments: attachmentsForRecipient,
//         });

//         if (result.success) {
//           successCount++;
//         } else {
//           failureCount++;
//         }

//         results.push({
//           email: recipient.email,
//           success: result.success,
//           error: result.error || null,
//         });

//         // Log each email
//         try {
//           await EmailLog.create({
//             userId,
//             to: [recipient.email],
//             bcc: [],
//             subject: renderedSubject,
//             body: renderedBody,
//             bodyPlainText: renderedPlainText,
//             attachments: attachments.map(a => a.path),
//             replyTo,
//             fromName,
//             provider: providerDoc.provider,
//             status: result.success ? 'Success' : 'Failed',
//             error: result.error || null,
//             sentAt: new Date(),
//           });
//         } catch (logError) {
//           console.error('Failed to log email:', logError);
//         }
//       } catch (error) {
//         failureCount++;
//         results.push({
//           email: recipient.email,
//           success: false,
//           error: error.message,
//         });
//         console.error(`Error sending to ${recipient.email}:`, error.message);
//       }
//     }

//     console.log(`[Bulk Send] Complete: ${successCount} successful, ${failureCount} failed`);

//     // Build response object for bulk send
//     const bulkResponse = {
//       success: failureCount === 0,
//       summary: {
//         total: validRecipients.length,
//         successful: successCount,
//         failed: failureCount,
//       },
//       results,
//     };
//     if (!bulkResponse.success) {
//       bulkResponse.error = `Failed to send to ${failureCount} recipient${failureCount === 1 ? '' : 's'}`;
//     }
//     console.log('[Bulk Send] Responding with result object:', bulkResponse);
//     res.json(bulkResponse);
//   } catch (error) {
//     console.error('Bulk send error:', error);
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // =====================
// // PLACEHOLDER INFO ENDPOINTS
// // =====================

// // Get all available placeholders
// router.get('/placeholders', authenticateToken, requireUser, (req, res) => {
//   try {
//     const placeholders = placeholderService.getPlaceholdersByCategory();
//     res.json({ success: true, placeholders });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Validate template for placeholders
// router.post('/validate-template', authenticateToken, requireUser, (req, res) => {
//   try {
//     const { subject, body } = req.body;

//     const subjectValidation = placeholderService.validateTemplate(subject);
//     const bodyValidation = placeholderService.validateTemplate(body);

//     res.json({
//       success: true,
//       subject: subjectValidation,
//       body: bodyValidation,
//     });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Preview placeholders for a sample recipient
// router.post('/preview-template', authenticateToken, requireUser, (req, res) => {
//   try {
//     const { subject, body, sampleRecipient, timezone = 'UTC', format = 'html' } = req.body;

//     // Use provided sample or create a default one
//     const recipient = sampleRecipient || {
//       name: 'John Doe',
//       firstName: 'John',
//       lastName: 'Doe',
//       email: 'john.doe@example.com',
//       company: 'Example Corp',
//       phone: '+1-555-0123',
//       cellPhone: '+1-555-0123',
//       address: '123 Main Street',
//       city: 'New York',
//       state: 'NY',
//       zipCode: '10001',
//       country: 'USA',
//     };

//     const renderedSubject = placeholderService.render(subject, recipient, {
//       timezone,
//       sanitize: false,
//       logWarnings: false,
//     });

//     let renderedBody = placeholderService.render(body, recipient, {
//       timezone,
//       sanitize: false,
//       logWarnings: false,
//     });

//     res.json({
//       success: true,
//       preview: {
//         subject: renderedSubject,
//         body: renderedBody,
//         sampleRecipient: recipient,
//       },
//     });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Get email logs
// router.get('/logs', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const logs = await EmailLog.find({ userId: req.user._id }).sort({ sentAt: -1 }).limit(100);
//     res.json({ logs });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// // =====================
// // PLACEHOLDER TESTING ENDPOINT
// // =====================
// // Test endpoint to preview all professional placeholders
// router.post('/test-placeholders', authenticateToken, requireUser, (req, res) => {
//   try {
//     const testRecipientEmail = 'john.doe@example.com';
//     const testSubject = 'Subject: {RECIPIENT_NAME} from {FAKE_COMPANY}';
//     const testBody = `
//       <p>Hello {RECIPIENT_NAME},</p>
//       <p>This is a test email sent on {CURRENT_DATE} at {CURRENT_TIME}.</p>
//       <p>Your email: {RECIPIENT_EMAIL}</p>
//       <p>Domain: {RECIPIENT_DOMAIN} ({RECIPIENT_DOMAIN_NAME})</p>
//       <p>Base64 Email: {RECIPIENT_BASE64_EMAIL}</p>
//       <p>Random Number: {RANDOM_NUMBER10}</p>
//       <p>Random String: {RANDOM_STRING}</p>
//       <p>Random MD5: {RANDOM_MD5}</p>
//       <p>Random Path: {RANDOM_PATH}</p>
//       <p>Random Link: {RANDLINK}</p>
//       <p>Company: {FAKE_COMPANY}</p>
//       <p>Company Email: {FAKE_COMPANY_EMAIL}</p>
//       <p>Company Full: {FAKE_COMPANY_EMAIL_AND_FULLNAME}</p>
//     `;

//     // Generate placeholder values
//     const emailLocalPart = testRecipientEmail.split('@')[0];
//     const recipientName = capitalize(emailLocalPart.split('.')[0] || emailLocalPart);
//     const recipientDomain = testRecipientEmail.split('@')[1];
//     const recipientDomainName = capitalize(recipientDomain.split('.')[0]);
//     const currentDate = new Date().toLocaleDateString();
//     const currentTime = new Date().toLocaleTimeString();

//     const placeholderMap = {
//       'RECIPIENT_NAME': recipientName,
//       'RECIPIENT_EMAIL': testRecipientEmail,
//       'RECIPIENT_DOMAIN': recipientDomain,
//       'RECIPIENT_DOMAIN_NAME': recipientDomainName,
//       'RECIPIENT_BASE64_EMAIL': encodeBase64(testRecipientEmail),
//       'CURRENT_DATE': currentDate,
//       'CURRENT_TIME': currentTime,
//       'RANDOM_NUMBER10': generateRandom10DigitNumber(),
//       'RANDOM_STRING': generateRandomString(),
//       'RANDOM_MD5': generateRandomMD5(),
//       'RANDOM_PATH': generateRandomPath(),
//       'RANDLINK': generateRandomLink(),
//       'FAKE_COMPANY': generateFakeCompanyName(),
//       'FAKE_COMPANY_EMAIL': generateFakeCompanyEmail(),
//       'FAKE_COMPANY_EMAIL_AND_FULLNAME': generateFakeCompanyEmailAndFullName(),
//     };

//     // Render placeholders
//     const renderedSubject = replaceBracedPlaceholders(testSubject, placeholderMap);
//     const renderedBody = replaceBracedPlaceholders(testBody, placeholderMap);

//     res.json({
//       success: true,
//       test: {
//         originalSubject: testSubject,
//         renderedSubject,
//         originalBody: testBody,
//         renderedBody,
//         placeholderValues: placeholderMap,
//       },
//     });
//   } catch (error) {
//     console.error('Placeholder test error:', error);
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Clear all email logs for the user
// router.delete('/logs', authenticateToken, requireUser, async (req, res) => {
//   try {
//     await EmailLog.deleteMany({ userId: req.user._id });
//     res.json({ success: true });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// export default router;










// import express from 'express';
// import multer from 'multer';
// import nodemailer from 'nodemailer';

// /*
//  * CRITICAL EMAIL HTML RENDERING GUIDELINES
//  * --------------------------------------------------
//  * - HTML MUST be sent raw, unescaped, and un-sanitized.
//  *   Avoid any calls to escape(), sanitize(), res.send(html) or
//  *   template engine escaping (e.g. handlebars {{html}}).
//  * - When using a templating system that auto-escapes, use
//  *   triple braces ({{{html}}}) or equivalent to prevent escaping.
//  * - NEVER concatenate HTML strings inline.  Use fixed template
//  *   functions or build complete documents with template literals.
//  * - Ensure <a> tags are not broken (no missing quotes, no
//  *   line breaks inside attributes, no escaped characters).
//  *   A broken <a> tag will cause CSS styles to render as text.
//  * - Always send email as multipart/alternative with separate
//  *   text and html parts; do not embed HTML inside the text field.
//  * - Log final HTML before sending to detect any corruption early.
//  *
//  * Failure to follow these rules will result in rendering bugs where
//  * CSS appears as visible text and buttons are malformed in inboxes.
//  */

// import { authenticateToken, requireUser } from '../middleware/auth.js';
// import EmailProvider from '../models/EmailProvider.js';
// import EmailLog from '../models/EmailLog.js';
// import { sendEmailWithProvider, decodeHtmlEntities } from '../utils/emailSenders.js';
// // HTML-to-plain-text conversion is no longer performed by the backend.
// // import { htmlToPlainText } from '../utils/htmlSanitizer.js';
// import { generateProfessionalEmailTemplate, validateEmailHtml, extractBodyContent } from '../utils/emailTemplates.js';
// // The following imports were required when we were performing CSS inlining
// // and HTML sanitization.  The requirements have changed: we now pass the
// // sender-provided HTML through untouched, exactly the same way the standalone
// // sender script does.  All processing/inlining logic has been removed, so
// // these modules are no longer used.
// // validation helper was previously imported but is no longer required
// // since we no longer mutate or inspect HTML.  The sender is expected
// // to provide valid email-ready HTML.

// // NOTE: cssInliner and emailCssProcessor imports were intentionally dropped.
// import placeholderService from '../services/placeholderService.js';
// import path from 'path';
// import fs from 'fs';
// import cloudinary from 'cloudinary';
// import crypto from 'crypto';

// const router = express.Router();

// // Configure Cloudinary from env
// cloudinary.v2.config({
//   cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
//   api_key: process.env.CLOUDINARY_API_KEY,
//   api_secret: process.env.CLOUDINARY_API_SECRET,
// });

// // =====================
// // PROFESSIONAL PLACEHOLDER SYSTEM (like high-volume senders)
// // =====================
// // Supports placeholders like {RECIPIENT_NAME}, {RECIPIENT_EMAIL}, etc.
// // All placeholders are replaced using simple regex substitution

// function capitalize(str) {
//   if (str && typeof str === 'string') {
//     return str.charAt(0).toUpperCase() + str.slice(1);
//   }
//   return str;
// }

// // =====================
// // PLACEHOLDER VALUE GENERATORS
// // =====================

// // Generate random 10-digit number
// function generateRandom10DigitNumber() {
//   return Math.floor(1000000000 + Math.random() * 9000000000).toString();
// }

// // Normalize filenames to avoid invalid extensions (Resend rejects ".com" etc)
// function normalizeFilename(name, contentType) {
//   if (!name) return name;
//   let clean = name.replace(/[\/]/g, '_').replace(/\s+/g, '_');
//   // remove characters that may cause provider errors
//   clean = clean.replace(/@/g, '_');
//   // strip problematic trailing tokens from raw curly placeholders
//   clean = clean.replace(/\.com$/i, '').replace(/\.net$/i, '');
//   const mapping = {
//     'application/pdf': 'pdf',
//     'image/jpeg': 'jpg',
//     'image/png': 'png',
//     'image/gif': 'gif',
//     'application/msword': 'doc',
//     'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
//   };
//   const ext = mapping[contentType];
//   if (ext) {
//     // if the cleaned name doesn’t already end in the correct extension, append it
//     if (!clean.toLowerCase().endsWith('.' + ext)) {
//       clean = clean + '.' + ext;
//     }
//   }
//   // trim any trailing period left behind
//   clean = clean.replace(/\.$/, '');
//   return clean;
// }

// // Generate random string (7-10 chars, alphanumeric)
// function generateRandomString() {
//   const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
//   const len = 7 + Math.floor(Math.random() * 4);
//   let result = '';
//   for (let i = 0; i < len; i++) {
//     result += chars.charAt(Math.floor(Math.random() * chars.length));
//   }
//   return result;
// }

// // Generate random MD5 hash
// function generateRandomMD5() {
//   return crypto.createHash('md5').update(Math.random().toString()).digest('hex');
// }

// // Generate random path
// function generateRandomPath() {
//   const segments = ['user', 'data', 'files', 'documents', 'assets', 'media', 'uploads'];
//   const randomSegments = [];
//   const length = 2 + Math.floor(Math.random() * 3);
//   for (let i = 0; i < length; i++) {
//     randomSegments.push(segments[Math.floor(Math.random() * segments.length)] + Math.floor(Math.random() * 1000));
//   }
//   return '/' + randomSegments.join('/');
// }

// // Generate random tracking link
// function generateRandomLink() {
//   const baseUrl = 'https://example.com/track';
//   const trackId = Math.random().toString(36).substring(2, 8) + Math.random().toString(36).substring(2, 8);
//   return `${baseUrl}/${trackId}`;
// }

// // Generate fake company name
// function generateFakeCompanyName() {
//   const prefixes = ['Tech', 'Data', 'Digital', 'Smart', 'Cloud', 'Web', 'Cyber', 'Next', 'Prime', 'Ultra', 'Pro', 'Mega', 'Elite'];
//   const suffixes = ['Nova', 'Solutions', 'Systems', 'Labs', 'Hub', 'Works', 'Wave', 'Stream', 'Tech', 'Sync', 'Flow', 'Link', 'Direct'];
//   const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
//   const suffix = suffixes[Math.floor(Math.random() * suffixes.length)];
//   return `${prefix}${suffix}`;
// }

// // Generate fake company email
// function generateFakeCompanyEmail() {
//   const companyName = generateFakeCompanyName();
//   const domains = ['com', 'net', 'io', 'co', 'org', 'us'];
//   const domain = domains[Math.floor(Math.random() * domains.length)];
//   return `contact@${companyName.toLowerCase()}.${domain}`;
// }

// // Generate fake company full info
// function generateFakeCompanyEmailAndFullName() {
//   const firstNames = ['John', 'Jane', 'Michael', 'Sarah', 'James', 'Emily', 'David', 'Lisa', 'Robert', 'Jennifer'];
//   const lastNames = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez'];
//   const firstName = firstNames[Math.floor(Math.random() * firstNames.length)];
//   const lastName = lastNames[Math.floor(Math.random() * lastNames.length)];
//   const email = generateFakeCompanyEmail();
//   return `${firstName} ${lastName} <${email}>`;
// }

// // Encode email in Base64
// function encodeBase64(str) {
//   return Buffer.from(str).toString('base64');
// }

// function replaceBracedPlaceholders(content, placeholders) {
//   if (!content || typeof content !== 'string') return content;
//   let replacedContent = content;
//   for (const [placeholder, value] of Object.entries(placeholders)) {
//     const regex = new RegExp(`{${placeholder}}`, 'g');
//     replacedContent = replacedContent.replace(regex, String(value || ''));
//   }
//   return replacedContent;
// }

// // Multer setup for attachments
// const upload = multer({ dest: 'uploads/email_attachments/' });


// // Helper function to inject image into HTML body
// function injectImageIntoHtml(htmlContent, bodyImageData, placeholders = {}) {
//   if (!bodyImageData) return htmlContent;

//   try {
//     const imageObj = typeof bodyImageData === 'string' ? JSON.parse(bodyImageData) : bodyImageData;
//     let src = imageObj.url || imageObj.base64 || imageObj.src;
//     let link = imageObj.link;

//     if (!src) return htmlContent;

//     // Replace any braced placeholders in src and link using the provided placeholders map
//     try {
//       if (typeof src === 'string' && Object.keys(placeholders || {}).length > 0) {
//         src = replaceBracedPlaceholders(src, placeholders);
//       }
//     } catch (e) {
//       console.warn('[Email Send] Failed to replace placeholders in image src:', e.message);
//     }

//     try {
//       if (typeof link === 'string' && Object.keys(placeholders || {}).length > 0) {
//         link = replaceBracedPlaceholders(link, placeholders);
//       }
//     } catch (e) {
//       console.warn('[Email Send] Failed to replace placeholders in image link:', e.message);
//     }

//     // Create image HTML with optional link wrapping
//     let imageHtml = `<img src="${src}" alt="Email image" style="max-width: 100%; height: auto; display: block; margin: 1em auto;" />`;

//     if (link) {
//       imageHtml = `<a href="${link}" style="text-decoration: none;"><div>${imageHtml}</div></a>`;
//     }

//     // Inject image: if htmlContent is empty, just return the image; otherwise append with spacing
//     if (!htmlContent || htmlContent.trim().length === 0) {
//       return imageHtml;
//     }
//     return `${htmlContent}\n<br />\n${imageHtml}`;
//   } catch (e) {
//     console.warn('[Email Send] Failed to parse bodyImage:', e.message);
//     return htmlContent;
//   }
// }

// // **HTML HELPER FUNCTIONS REMOVED**
// // The previous implementation contained several helper routines that
// // manipulated or validated HTML (`extractQuillContent`,
// // `validateAndCleanHtmlForEmail`, `ensureHtmlStructure`, `applyBodyStyling`).
// // These were used to try to make the HTML safe for email clients, wrap
// // partial fragments, strip Quill wrappers, etc.  Per the latest requirement
// // the backend no longer touches or inspects HTML; whatever string is sent by
// // the client is forwarded directly to the email provider.  To avoid accidental
// // invocation we have removed all of that code from this file.

// // If you need a reference to the old logic it is available in the git
// // history or documentation files; do not reintroduce any HTML processing
// // unless there is a compelling new requirement.

// // ensureHtmlStructure logic removed – HTML handling is now completely delegated
// // to the sender.  Content is forwarded exactly as provided without any
// // wrapping, validation, or templating.  The old implementation lived here but
// // has been deleted to avoid confusion.

// // applyBodyStyling removed: HTML is passed through without any additional spacing or alignment wrappers.
// // Save or update email provider settings
// // When users supply SMTP configuration we also run a quick connection
// // verification to catch typos/blocked ports before they attempt to send.
// router.post('/settings', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const { provider, smtp, aws, resend, fromEmail } = req.body;
//     const userId = req.user._id;

//     console.log('[emailSettings] POST /settings called, provider=', provider);
//     if (provider === 'smtp' && smtp) {
//       console.log('[emailSettings] SMTP settings provided:', {
//         host: smtp.host,
//         port: smtp.port,
//         encryption: smtp.encryption,
//         requireAuth: smtp.requireAuth,
//       });
//     }

//     // If smtp settings were provided, perform a lightweight verify with
//     // a short timeout so the request returns promptly when network is bad.
//     if (provider === 'smtp' && smtp && smtp.host) {
//       try {
//         // build transport config similar to emailSenders logic
//         const transportConfig = {
//           host: smtp.host,
//           port: Number(smtp.port || 587),
//           logger: false,
//           // give up quickly if host is unreachable
//           connectionTimeout: 15000,      // 15 seconds
//           greetingTimeout: 15000,
//           socketTimeout: 15000,
//         };
//         const encryption = smtp.encryption || 'ssl';
//         if (encryption === 'ssl') {
//           transportConfig.secure = true;
//         } else if (encryption === 'tls') {
//           transportConfig.secure = false;
//           transportConfig.requireTLS = true;
//           transportConfig.tls = { ciphers: 'SSLv3' };
//         } else if (encryption === 'none') {
//           transportConfig.secure = false;
//         }
//         const requireAuth = smtp.requireAuth !== false;
//         if (requireAuth) {
//           transportConfig.auth = {
//             user: smtp.username,
//             pass: smtp.password,
//           };
//         }
//         const transporter = nodemailer.createTransport(transportConfig);
//         await transporter.verify();
//       } catch (verifyErr) {
//         // we deliberately do not bail out; still save settings so user can
//         // correct later, but return warning message explaining failure
//         console.warn('[emailSettings] SMTP verification failed:', verifyErr.message);
//         // respond with 400 so frontend can display the error
//         return res.status(400).json({ success: false, message: `SMTP connection test failed: ${verifyErr.message}` });
//       }
//     }

//     let doc = await EmailProvider.findOne({ userId });
//     if (!doc) doc = new EmailProvider({ userId });
//     doc.provider = provider;
//     doc.smtp = smtp || {};
//     doc.aws = aws || {};
//     doc.resend = resend || {};
//     doc.fromEmail = fromEmail || '';
//     doc.updatedAt = new Date();
//     console.log('[emailSettings] Saving EmailProvider for user:', userId);
//     await doc.save();
//     console.log('[emailSettings] EmailProvider saved for user:', userId, 'provider:', doc.provider);
//     res.json({ success: true });
//   } catch (error) {
//     console.error('[emailSettings] POST /settings error:', error);
//     res.status(500).json({ success: false, message: error.message });
//   }
// });

// // Get current email provider settings
// router.get('/settings', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const doc = await EmailProvider.findOne({ userId: req.user._id });
//     if (!doc) {
//       res.json({ settings: null });
//       return;
//     }
//     // Transform nested structure to flat structure for frontend
//     const settings = {
//       provider: doc.provider || 'smtp',
//       smtpHost: doc.smtp?.host || '',
//       smtpPort: doc.smtp?.port || '',
//       smtpUser: doc.smtp?.username || '',
//       smtpPass: doc.smtp?.password || '',
//       smtpEncryption: doc.smtp?.encryption || 'ssl',
//       awsAccessKeyId: doc.aws?.username || '',
//       awsSecretAccessKey: doc.aws?.password || '',
//       awsRegion: doc.aws?.region || '',
//       resendApiKey: doc.resend?.apiKey || '',
//       fromEmail: doc.fromEmail || '',
//     };
//     res.json({ settings });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// // POST /settings/test will perform connection verification without
// // persisting any data.  Useful for checking SMTP credentials and network
// // reachability before attempting to send email.
// router.post('/settings/test', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const { provider, smtp } = req.body;

//     console.log('[emailSettings] POST /settings/test called, provider=', provider);
//     if (provider === 'smtp') {
//       if (!smtp || !smtp.host) {
//         return res.status(400).json({ success: false, message: 'SMTP host is required' });
//       }
//       console.log('[emailSettings] Testing SMTP connection to', smtp.host, 'port', smtp.port, 'encryption', smtp.encryption);

//       try {
//         const transportConfig = {
//           host: smtp.host,
//           port: Number(smtp.port || 587),
//           logger: false,
//           connectionTimeout: 15000,
//           greetingTimeout: 15000,
//           socketTimeout: 15000,
//         };
//         const encryption = smtp.encryption || 'ssl';
//         if (encryption === 'ssl') {
//           transportConfig.secure = true;
//         } else if (encryption === 'tls') {
//           transportConfig.secure = false;
//           transportConfig.requireTLS = true;
//           transportConfig.tls = { ciphers: 'SSLv3' };
//         } else if (encryption === 'none') {
//           transportConfig.secure = false;
//         }
//         const requireAuth = smtp.requireAuth !== false;
//         if (requireAuth) {
//           transportConfig.auth = {
//             user: smtp.username,
//             pass: smtp.password,
//           };
//         }
//         const transporter = nodemailer.createTransport(transportConfig);
//         await transporter.verify();
//         console.log('[emailSettings] SMTP test successful');
//         return res.json({ success: true });
//       } catch (verifyErr) {
//         console.warn('[emailSettings] SMTP test failed:', verifyErr.message);
//         return res.status(400).json({ success: false, message: `SMTP connection test failed: ${verifyErr.message}` });
//       }
//     }

//     // non-SMTP providers don't require verification
//     return res.json({ success: true });
//   } catch (error) {
//     res.status(500).json({ success: false, message: error.message });
//   }
// });

// // =====================
// // SEND EMAIL - PROFESSIONAL PLACEHOLDER SYSTEM
// // =====================
// // Uses braced placeholders like {RECIPIENT_NAME}, {RECIPIENT_EMAIL}, etc.
// // Works exactly like professional mass email senders
// router.post('/send', authenticateToken, requireUser, upload.array('attachments'), async (req, res) => {
//   try {
//     const userId = req.user._id;
//     const { to, bcc, subject, body, bodyPlainText, replyTo, fromName, fromEmail, bodyImage, ctaText, ctaLink, htmlAlignment, htmlMarginTop, htmlMarginBottom } = req.body;
//     const timezone = req.body.timezone || 'UTC';
//     const files = req.files || [];
    
//     console.log('\n\n⚠️⚠️⚠️ [Email Send] CRITICAL EXTRACTION CHECK ⚠️⚠️⚠️');
//     console.log('bodyPlainText extracted:', bodyPlainText);
//     console.log('bodyPlainText type:', typeof bodyPlainText);
//     console.log('bodyPlainText length:', bodyPlainText?.length || 0);
//     console.log('Direct req.body.bodyPlainText:', req.body.bodyPlainText);
//     console.log('All request body keys:', Object.keys(req.body));
//     console.log('⚠️⚠️⚠️ END CRITICAL CHECK ⚠️⚠️⚠️\n');
    
//     // Validate required fields
//     console.log('[Email Send] Required fields check:', { hasSubject: !!subject });
//     if (!subject) {
//       console.error('[Email Send] Validation failed: Subject missing');
//       return res.status(400).json({ success: false, error: 'Subject is required' });
//     }
    
//     const hasBody = body && body.trim().length > 0 && body.trim() !== '<p><br></p>';
//     const hasPlainText = bodyPlainText && bodyPlainText.trim().length > 0;
//     const hasCtaLink = ctaLink && ctaLink.trim().length > 0;
//     let hasImage = false;
//     let bodyImageObj = null;
    
//     // Parse bodyImage if provided (may contain base64 or a direct URL/link)
//     if (bodyImage) {
//       try {
//         bodyImageObj = typeof bodyImage === 'string' ? JSON.parse(bodyImage) : bodyImage;
//         // treat either a base64 blob or a url as "image present" for
//         // validation purposes.  the front-end may send only a link when the
//         // user chooses an external image rather than uploading one.
//         hasImage = !!(bodyImageObj && (bodyImageObj.base64 || bodyImageObj.url));
//       } catch (e) {
//         console.warn('[Email Send] Failed to parse bodyImage:', e.message);
//       }
//     }
    
//     console.log('[Email Send] Content validation:', { hasBody, hasPlainText, hasImage, hasCtaLink });
    
//     if (!hasBody && !hasPlainText && !hasImage && !hasCtaLink) {
//       console.error('[Email Send] Validation failed: No content provided', { hasBody, hasPlainText, hasImage, hasCtaLink });
//       return res.status(400).json({ success: false, error: 'Please provide at least one of: email body, plain text, image, or CTA link' });
//     }
    
//     // Get email provider
//     const providerDoc = await EmailProvider.findOne({ userId });
//     if (!providerDoc) {
//       return res.status(400).json({ success: false, error: 'No email provider configured.' });
//     }
    
//     // Upload image to Cloudinary if provided
//     if (bodyImageObj && bodyImageObj.base64 && process.env.CLOUDINARY_CLOUD_NAME) {
//       try {
//         const uploadResult = await cloudinary.v2.uploader.upload(bodyImageObj.base64, {
//           folder: 'email_images',
//           resource_type: 'image',
//         });
//         if (uploadResult && uploadResult.secure_url) {
//           bodyImageObj.url = uploadResult.secure_url;
//           delete bodyImageObj.base64;
//           console.log('[Email Send] Image uploaded to Cloudinary:', bodyImageObj.url);
//         }
//       } catch (e) {
//         console.warn('[Email Send] Cloudinary upload failed:', e.message);
//       }
//     }
//     // log final bodyImageObj for diagnostics (may include url/link)
//     if (bodyImageObj) {
//       console.log('[Email Send] Final bodyImage object:', bodyImageObj);
//     }
    
//     // Parse recipients
//     const toArray = to ? (Array.isArray(to) ? to : to.split(/,|\n/).map(e => e.trim()).filter(Boolean)) : [];
//     const bccArray = bcc ? (Array.isArray(bcc) ? bcc : bcc.split(/,|\n/).map(e => e.trim()).filter(Boolean)) : [];
    
//     console.log('[Email Send] Recipients parsed:', { toCount: toArray.length, bccCount: bccArray.length, toArray, bccArray });
    
//     if (toArray.length === 0 && bccArray.length === 0) {
//       console.error('[Email Send] Validation failed: No recipients', { toArray, bccArray });
//       return res.status(400).json({ success: false, error: 'At least one recipient is required' });
//     }
    
//     // Prepare attachments (from multer `files`)
//     // Safety check: ensure files is an array
//     console.log('[Email Send] 📎 ATTACHMENT PROCESSING - Incoming files:', {
//       filesType: typeof files,
//       filesIsArray: Array.isArray(files),
//       filesLength: files?.length || 0,
//       filesValue: files,
//     });
    
//     let filesArray = [];
//     try {
//       filesArray = Array.isArray(files) ? files : (files ? [files] : []);
//       console.log('[Email Send] 📎 Files converted to array successfully:', filesArray.length, 'file(s)');
//     } catch (fileError) {
//       console.error('[Email Send] 📎 ERROR converting files to array:', {
//         message: fileError.message,
//         filesType: typeof files,
//       });
//       filesArray = [];
//     }
    
//     let attachments = [];
//     try {
//       attachments = filesArray.map(file => ({
//         filename: file.originalname,
//         path: file.path,
//         contentType: file.mimetype,
//       }));
//       console.log('[Email Send] 📎 Attachments mapped successfully:', attachments.map(a => ({ filename: a.filename, path: a.path, contentType: a.contentType })));
//     } catch (mapError) {
//       console.error('[Email Send] 📎 ERROR mapping attachment files:', {
//         message: mapError.message,
//         filesArrayLength: filesArray.length,
//         filesArraySample: filesArray.slice(0, 1),
//       });
//       attachments = [];
//     }
    
//     console.log('[Email Send] 📎 FINAL ATTACHMENT RESULT:', {
//       totalAttachments: attachments.length,
//       attachmentDetails: attachments.map(a => ({ filename: a.filename, path: a.path, contentType: a.contentType })),
//     });

//     // Process each recipient with professional placeholder system
//     let successCount = 0;
//     let failureCount = 0;
//     const results = [];
    
//     // Combine all recipients
//     const allRecipients = [
//       ...toArray.map(email => ({ email, isTo: true })),
//       ...bccArray.map(email => ({ email, isTo: false }))
//     ];
    
//     for (const recipientData of allRecipients) {
//       try {
//         const recipientEmail = recipientData.email;
//         const isTo = recipientData.isTo;
        
//         // Extract recipient info from email
//         const emailLocalPart = recipientEmail.split('@')[0];
//         const recipientName = capitalize(emailLocalPart.split('.')[0] || emailLocalPart);
//         const recipientDomain = recipientEmail.split('@')[1];
//         const recipientDomainName = capitalize(recipientDomain.split('.')[0]);
        
//         // Get current date/time
//         const currentDate = new Date().toLocaleDateString();
//         const currentTime = new Date().toLocaleTimeString();
        
//         // Build braced placeholder map (professional sender style)
//         // Includes ALL professional system placeholders
//         const placeholderMap = {
//           'RECIPIENT_NAME': recipientName,
//           'RECIPIENT_EMAIL': recipientEmail,
//           'RECIPIENT_DOMAIN': recipientDomain,
//           'RECIPIENT_DOMAIN_NAME': recipientDomainName,
//           'RECIPIENT_BASE64_EMAIL': encodeBase64(recipientEmail),
//           'CURRENT_DATE': currentDate,
//           'CURRENT_TIME': currentTime,
//           'RANDOM_NUMBER10': generateRandom10DigitNumber(),
//           'RANDOM_STRING': generateRandomString(),
//           'RANDOM_MD5': generateRandomMD5(),
//           'RANDOM_PATH': generateRandomPath(),
//           'RANDLINK': generateRandomLink(),
//           'FAKE_COMPANY': generateFakeCompanyName(),
//           'FAKE_COMPANY_EMAIL': generateFakeCompanyEmail(),
//           'FAKE_COMPANY_EMAIL_AND_FULLNAME': generateFakeCompanyEmailAndFullName(),
//         };
        
//         // Replace braced placeholders in subject and body
//         let renderedSubject = replaceBracedPlaceholders(subject, placeholderMap);
//         let renderedBody = replaceBracedPlaceholders(body || '', placeholderMap);
//         // 🔧 If any placeholders produced escaped HTML (e.g. &lt; &gt;), decode them now
//         if (typeof renderedBody === 'string') {
//           const beforeDecode = renderedBody;
//           renderedBody = decodeHtmlEntities(renderedBody);
//           if (beforeDecode !== renderedBody) {
//             console.log('[Email Send] 🔧 decoded placeholders in HTML body (escaped entities removed)');
//           }
//         }
//         // 📌 INJECT BODY IMAGE IF PRESENT (and after placeholders so link can use them)
//         if (bodyImageObj) {
//           renderedBody = injectImageIntoHtml(renderedBody, bodyImageObj, placeholderMap);
//           console.log('[Email Send] Body image injected into HTML for recipient', recipientEmail);
//         }

//         let renderedPlainText = bodyPlainText ? replaceBracedPlaceholders(bodyPlainText, placeholderMap) : null;
//         // if there is no plain text but we have an image URL or link, provide a simple fallback
//         if (!renderedPlainText && bodyImageObj) {
//           const textParts = [];
//           if (bodyImageObj.url) textParts.push(`Image: ${bodyImageObj.url}`);
//           if (bodyImageObj.link) textParts.push(`Link: ${bodyImageObj.link}`);
//           renderedPlainText = textParts.join(' ');
//         }
//         let renderedCtaText = ctaText ? replaceBracedPlaceholders(ctaText, placeholderMap) : null;
//         let renderedCtaLink = ctaLink ? replaceBracedPlaceholders(ctaLink, placeholderMap) : null;
//         // ✅ CRITICAL Fix: Replace placeholders in FROM fields and REPLY-TO
//         let renderedFromName = fromName ? replaceBracedPlaceholders(fromName, placeholderMap) : null;
//         let renderedFromEmail = fromEmail ? replaceBracedPlaceholders(fromEmail, placeholderMap) : null;
//         let renderedReplyTo = replyTo ? replaceBracedPlaceholders(replyTo, placeholderMap) : null;
        
//         console.log(`[Email Send] Rendering for ${recipientEmail}: subject="${renderedSubject.substring(0, 50)}..."`);
//         console.log(`[Email Send] Rendered CTA for ${recipientEmail}:`, { 
//           ctaText: renderedCtaText || 'none', 
//           ctaLink: renderedCtaLink || 'none' 
//         });
//         console.log(`[Email Send] Rendered Plain Text for ${recipientEmail}:`, {
//           length: renderedPlainText?.length || 0,
//           preview: renderedPlainText?.substring(0, 100) || 'AUTO-GENERATED FROM HTML'
//         });
//         console.log(`[Email Send] Rendered FROM fields for ${recipientEmail}:`, { 
//           fromName: renderedFromName || 'NOT SET', 
//           fromEmail: renderedFromEmail || 'NOT SET',
//           replyTo: renderedReplyTo || 'NOT SET'
//         });
        
//         // Image injection is disabled – we no longer modify the HTML at all.
//         // renderedBody = injectImageIntoHtml(renderedBody, bodyImageObj, placeholderMap);
        
//         // Wrap the sender-provided HTML in a professional email template structure.
//         // This ensures proper DOCTYPE, meta tags, charset, and outer container
//         // for consistent rendering across all email clients (Gmail, Outlook, etc.).
//         // The user's HTML content becomes the inner 'content' of the template.
        
//         // 🔍 DIAGNOSTIC: Before template wrapping (decode entities to check real content)
//         const decodedBefore = decodeHtmlEntities(renderedBody || '');
//         console.log(`[Email Send] 🔍 HTML BEFORE TEMPLATE WRAPPING for ${recipientEmail}:`, {
//           length: decodedBefore.length,
//           hasDoctype: decodedBefore.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasTableTag: decodedBefore.includes('<table') ? 'YES' : 'NO',
//           hasStyleAttr: decodedBefore.includes('style=') ? 'YES' : 'NO',
//           hasEscapedHtml: (decodedBefore.includes('&lt;') || decodedBefore.includes('&gt;')) ? 'YES - STILL ESCAPED' : 'NO',
//           lineCount: decodedBefore.split('\n').length || 0,
//           preview_first200: decodedBefore.substring(0, 200) || 'EMPTY',
//           preview_last200: decodedBefore.substring(Math.max(0, decodedBefore.length - 200)) || 'EMPTY',
//         });
        
//         // ✅ CRITICAL FIX: If the HTML is already a complete document (has DOCTYPE, html, body tags),
//         // send it as-is without ANY wrapping. The wrapper was causing the original HTML
//         // to be corrupted by being wrapped inside paragraphs.
//         const isCompleteDocument = decodedBefore.includes('<!DOCTYPE') && 
//                                     decodedBefore.includes('<html') && 
//                                     decodedBefore.includes('<body');
        
//         if (isCompleteDocument) {
//           console.log('[Email Send] ✅ Complete HTML document detected - sending as-is WITHOUT wrapper');
//           // Use the decoded version directly, no template wrapping
//           renderedBody = decodedBefore;
//         } else {
//           // For fragments, apply the template wrapper
//             console.log('[Email Send] HTML fragment detected - wrapping in professional email template');
//             // If the fragment accidentally contains a full document, extract only the inner body
//             let contentToWrap = renderedBody;
//             if (/<!DOCTYPE/i.test(renderedBody) || /<html/i.test(renderedBody)) {
//               contentToWrap = extractBodyContent(renderedBody);
//               console.log('[Email Send] 🔧 Extracted inner <body> for wrapping to avoid nested documents');
//             }
//             const templateWrappedHtml = generateProfessionalEmailTemplate(contentToWrap);
//             // Decode after wrapping as well in case the user HTML contained escaped segments
//             let decodedWrapped = decodeHtmlEntities(templateWrappedHtml);
//             if (decodedWrapped !== templateWrappedHtml) {
//               console.log('[Email Send] 🔧 decoded escaped entities introduced during wrapping');
//             }
//             renderedBody = decodedWrapped;
//         }
        
//         // 🔍 DIAGNOSTIC: After template processing
//         const decodedAfter = decodeHtmlEntities(renderedBody || '');
//         console.log(`[Email Send] 🔍 HTML FINAL for ${recipientEmail}:`, {
//           length: decodedAfter.length,
//           hasDoctype: decodedAfter.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasNestedTables: (decodedAfter.match(/<table/g) || []).length,
//           hasStyleAttr: decodedAfter.includes('style=') ? 'YES' : 'NO',
//           hasEscapedHtml: (decodedAfter.includes('&lt;') || decodedAfter.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
//           lineCount: decodedAfter.split('\n').length || 0,
//           preview_first200: decodedAfter.substring(0, 200) || 'EMPTY',
//           preview_last200: decodedAfter.substring(Math.max(0, decodedAfter.length - 200)) || 'EMPTY',
//         });

//         // Auto-generate plain text if not provided (disabled)
//         // if (!renderedPlainText) {
//         //   renderedPlainText = htmlToPlainText(renderedBody);
//         // }

//         // 🔧 DIAGNOSTIC: Before plain text cleanup in routes
//         const beforeCleanupRoute = renderedPlainText;
//         const beforeLinesRoute = beforeCleanupRoute.split('\n');
//         const blankLineCountRoute = beforeLinesRoute.filter(line => line.trim().length === 0).length;
//         console.log(`[Email Send] 🔧 PLAIN TEXT BEFORE CLEANUP:`, {
//           totalLength: beforeCleanupRoute.length,
//           totalLines: beforeLinesRoute.length,
//           blankLines: blankLineCountRoute,
//           consec_newlines: (beforeCleanupRoute.match(/\n\n+/g) || []).length,
//           preview: beforeCleanupRoute.substring(0, 80),
//         });
        
//         // ✅ CRITICAL: Preserve original formatting while cleaning excess whitespace
//         // Only collapse 3+ consecutive newlines to 2, preserve 1-2 blank lines for readability
//         renderedPlainText = renderedPlainText
//           .replace(/\n\n\n+/g, '\n\n')  // Collapse 3+ newlines to 2 (preserve structure)
//           .replace(/[ \t]+$/gm, '')  // Remove trailing spaces from each line
//           .trim();  // Remove leading/trailing whitespace
        
//         // 🔧 DIAGNOSTIC: After cleanup
//         const afterCleanupRoute = renderedPlainText;
//         const afterLinesRoute = afterCleanupRoute.split('\n');
//         console.log(`[Email Send] 🔧 PLAIN TEXT AFTER CLEANUP:`, {
//           totalLength: afterCleanupRoute.length,
//           totalLines: afterLinesRoute.length,
//           blankLines: (afterLinesRoute.filter(line => line.trim().length === 0).length),
//           reduction_chars: (beforeCleanupRoute.length - afterCleanupRoute.length),
//           preview: afterCleanupRoute.substring(0, 80),
//         });
        
//         // Send email
//         const recipientList = isTo ? [recipientEmail] : [];
//         const bccList = isTo ? [] : [recipientEmail];
        
//         console.log(`[Email Send] ⚠️  CRITICAL CHECK before sendEmailWithProvider - Recipient: ${recipientEmail}`, {
//           bodyPlainTextOriginal: bodyPlainText?.substring(0, 100) || 'ORIGINAL NOT PROVIDED',
//           renderedPlainTextPreview: renderedPlainText?.substring(0, 100) || 'NOT SET/EMPTY',
//           renderedPlainTextLength: renderedPlainText?.length || 0,
//           bodyHTMLLength: renderedBody?.length || 0,
//           htmlDocHasProperStructure: renderedBody?.includes('<!DOCTYPE') && renderedBody?.includes('</html>') ? 'YES' : 'NO',
//           ctaTextValue: renderedCtaText || 'NOT SET',
//           ctaLinkValue: renderedCtaLink || 'NOT SET',
//         });
        
//         // helper: ensure attachment name has safe/expected extension and no illegal characters
//         const normalizeFilename = (name, contentType) => {
//           if (!name) return name;
//           // strip path characters and collapse spaces
//           let clean = name.replace(/[\/]/g, '_').replace(/\s+/g, '_');
//           // remove characters that may cause provider errors
//           clean = clean.replace(/@/g, '_');
//           // strip trailing .com/.net tokens that might have remained
//           clean = clean.replace(/\.com$/i, '').replace(/\.net$/i, '');
//           const mapping = {
//             'application/pdf': 'pdf',
//             'image/jpeg': 'jpg',
//             'image/png': 'png',
//             'image/gif': 'gif',
//             'application/msword': 'doc',
//             'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
//           };
//           const ext = mapping[contentType];
//           if (ext) {
//             if (!clean.toLowerCase().endsWith('.' + ext)) {
//               clean = clean + '.' + ext;
//             }
//           }
//           // trim trailing dot
//           clean = clean.replace(/\.$/, '');
//           return clean;
//         };

//         // replace placeholders in attachment filenames for this recipient
//         let attachmentsForRecipient = [];
//         if (attachments && Array.isArray(attachments)) {
//           attachmentsForRecipient = attachments.map(att => {
//             let newName = replaceBracedPlaceholders(att.filename || '', placeholderMap);
//             newName = normalizeFilename(newName, att.contentType);
//             return { ...att, filename: newName };
//           });
//         }

//         const result = await sendEmailWithProvider({
//           providerDoc,
//           to: recipientList,
//           bcc: bccList,
//           subject: renderedSubject,
//           body: renderedBody,
//           bodyPlainText: renderedPlainText,
//           ctaText: renderedCtaText,
//           ctaLink: renderedCtaLink,
//           replyTo: renderedReplyTo,
//           fromName: renderedFromName,
//           fromEmail: renderedFromEmail,
//           attachments: attachmentsForRecipient,
//         });
//         if (result.success) {
//           successCount++;
//         } else {
//           failureCount++;
//           console.error('[Email Send] Provider reported failure for', recipientEmail, 'error:', result.error);
//         }
        
//         results.push({
//           email: recipientEmail,
//           success: result.success,
//           error: result.error || null,
//         });
        
//         // Log email
//         try {
//           await EmailLog.create({
//             userId,
//             to: recipientList,
//             bcc: bccList,
//             subject: renderedSubject,
//             body: renderedBody,
//             bodyPlainText: renderedPlainText,
//             ctaText: renderedCtaText,
//             ctaLink: renderedCtaLink,
//             attachments: attachments.map(a => a.path),
//             replyTo,
//             fromName,
//             provider: providerDoc.provider,
//             status: result.success ? 'Success' : 'Failed',
//             error: result.error || null,
//             sentAt: new Date(),
//           });
//         } catch (logError) {
//           console.error('Failed to log email:', logError);
//         }
//       } catch (error) {
//         failureCount++;
//         results.push({
//           email: recipientData.email,
//           success: false,
//           error: error.message,
//         });
//         console.error(`Error sending to ${recipientData.email}:`, error.message);
//       }
//     }
    
//     console.log(`[Email Send] Complete: ${successCount} successful, ${failureCount} failed`);
    
//     // Build response object with error message for partial failures
//     const responseObj = {
//       success: failureCount === 0,
//       summary: {
//         total: allRecipients.length,
//         successful: successCount,
//         failed: failureCount,
//       },
//       results,
//     };
//     if (!responseObj.success) {
//       responseObj.error = `Failed to send to ${failureCount} recipient${failureCount === 1 ? '' : 's'}`;
//     }
//     console.log('[Email Send] Responding with result object:', responseObj);
//     res.json(responseObj);

//     // === CLEANUP: remove uploaded attachment files now that email(s) have been sent ===
//     attachments.forEach(att => {
//       fs.unlink(att.path, (err) => {
//         if (err) console.warn('[Email Send] Failed to delete attachment file', att.path, err.message);
//       });
//     });
//   } catch (error) {
//     console.error('[Email Send] Unhandled error:', {
//       message: error.message,
//       stack: error.stack,
//       statusCode: error.statusCode || 500
//     });
//     res.status(error.statusCode || 500).json({ success: false, error: error.message });
//   }
// });

// // =====================
// // BULK SEND WITH PLACEHOLDERS (Merge Tags)
// // =====================
// // Endpoint: POST /api/email/send-bulk
// // Sends personalized emails with placeholder replacement
// // 
// // Request body:
// // {
// //   "subject": "Hello [FirstName]",
// //   "body": "<p>Hi [FirstName], your email is [Email]</p>",
// //   "recipients": [
// //     { "email": "john@example.com", "firstName": "John", "lastName": "Doe" },
// //     { "email": "jane@example.com", "firstName": "Jane", "lastName": "Smith" }
// //   ],
// //   "format": "html",
// //   "timezone": "UTC"
// // }
// router.post('/send-bulk', authenticateToken, requireUser, upload.array('attachments'), async (req, res) => {
//   try {
//     const userId = req.user._id;
//     const { subject, body, bodyPlainText, recipients, replyTo, fromName, fromEmail, timezone = 'UTC' } = req.body;
//     const files = req.files || [];

//     // Validate required fields
//     if (!subject || !body) {
//       return res.status(400).json({ success: false, error: 'Subject and HTML body are required' });
//     }

//     if (!Array.isArray(recipients) || recipients.length === 0) {
//       return res.status(400).json({ success: false, error: 'At least one recipient is required' });
//     }

//     // Validate recipient data
//     const validRecipients = recipients.filter(r => r && r.email);
//     if (validRecipients.length === 0) {
//       return res.status(400).json({ success: false, error: 'Recipients must have email addresses' });
//     }

//     console.log(`[Bulk Send] Processing ${validRecipients.length} recipients with placeholders`);

//     // Get email provider
//     const providerDoc = await EmailProvider.findOne({ userId });
//     if (!providerDoc) {
//       return res.status(400).json({ success: false, error: 'No email provider configured.' });
//     }

//     // Validate provider configuration
//     if (providerDoc.provider === 'smtp' && (!providerDoc.smtp?.host || !providerDoc.smtp?.username)) {
//       return res.status(400).json({ success: false, error: 'SMTP provider not fully configured' });
//     }
//     if (providerDoc.provider === 'aws' && (!providerDoc.aws?.username || !providerDoc.aws?.password)) {
//       return res.status(400).json({ success: false, error: 'AWS provider not fully configured' });
//     }
//     if (providerDoc.provider === 'resend' && !providerDoc.resend?.apiKey) {
//       return res.status(400).json({ success: false, error: 'Resend API key not configured' });
//     }

//     // Prepare attachments (BULK SEND)
//     // Safety check: ensure files is an array
//     console.log('[Bulk Send] 📎 ATTACHMENT PROCESSING - Incoming files:', {
//       filesType: typeof files,
//       filesIsArray: Array.isArray(files),
//       filesLength: files?.length || 0,
//     });
    
//     let filesArray = [];
//     try {
//       filesArray = Array.isArray(files) ? files : (files ? [files] : []);
//       console.log('[Bulk Send] 📎 Files converted to array successfully:', filesArray.length, 'file(s)');
//     } catch (fileError) {
//       console.error('[Bulk Send] 📎 ERROR converting files to array:', fileError.message);
//       filesArray = [];
//     }
    
//     let attachments = [];
//     try {
//       attachments = filesArray.map(file => ({
//         filename: file.originalname,
//         path: file.path,
//         contentType: file.mimetype,
//       }));
//       console.log('[Bulk Send] 📎 Attachments mapped successfully:', attachments.length);
//     } catch (mapError) {
//       console.error('[Bulk Send] 📎 ERROR mapping attachment files:', mapError.message);
//       attachments = [];
//     }

//     // Process each recipient
//     let successCount = 0;
//     let failureCount = 0;
//     const results = [];

//     for (const recipient of validRecipients) {
//       try {
//         // Render subject and body with placeholders
//         const renderedSubject = placeholderService.render(subject, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         });

//         let renderedBody = placeholderService.render(body, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         });

//         // 🔍 DIAGNOSTIC: Before template wrapping in bulk send
//         console.log(`[Bulk Email Send] 🔍 HTML BEFORE WRAP for ${recipient.email}:`, {
//           length: renderedBody?.length || 0,
//           hasDoctype: renderedBody?.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasEscapedHtml: (renderedBody?.includes('&lt;') || renderedBody?.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
//           preview: renderedBody?.substring(0, 150) || 'EMPTY',
//         });
        
//         // ✅ CRITICAL FIX: If the HTML is already a complete document (has DOCTYPE, html, body tags),
//         // send it as-is WITHOUT ANY wrapping. Complete documents should never be wrapped.
//         const isCompleteDocBulk = renderedBody?.includes('<!DOCTYPE') && 
//                                   renderedBody?.includes('<html') && 
//                                   renderedBody?.includes('<body');
        
//         if (isCompleteDocBulk) {
//           console.log('[Bulk Email Send] ✅ Complete HTML document detected - sending as-is WITHOUT wrapper');
//           // Use as-is, no template wrapping
//         } else {
//           console.log('[Bulk Email Send] HTML fragment detected - wrapping in professional email template');
//           // If the fragment accidentally contains a full document, extract only the inner body
//           let contentToWrapBulk = renderedBody;
//           if (/<!DOCTYPE/i.test(renderedBody) || /<html/i.test(renderedBody)) {
//             contentToWrapBulk = extractBodyContent(renderedBody);
//             console.log('[Bulk Email Send] 🔧 Extracted inner <body> for wrapping to avoid nested documents');
//           }
//           const templateWrappedHtml = generateProfessionalEmailTemplate(contentToWrapBulk);
//           renderedBody = templateWrappedHtml;
//         }
        
//         // 🔍 DIAGNOSTIC: After template wrapping (or skipped) in bulk send
//         console.log(`[Bulk Email Send] 🔍 HTML FINAL for ${recipient.email}:`, {
//           length: renderedBody?.length || 0,
//           hasDoctype: renderedBody?.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasEscapedHtml: (renderedBody?.includes('&lt;') || renderedBody?.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
//           preview: renderedBody?.substring(0, 150) || 'EMPTY',
//         });

//         let renderedPlainText = null;
//         if (bodyPlainText) {
//           renderedPlainText = placeholderService.render(bodyPlainText, recipient, {
//             timezone,
//             sanitize: true,
//             logWarnings: false,
//           });
//         }

//         // ⚠️ IMPORTANT: Sanitization was removed for email HTML to prevent
//         // accidental escaping or alteration of the raw content.  The system
//         // now sends HTML exactly as provided after previous processing steps.
//         // If this function is called elsewhere the serializer will simply return
//         // the original string without modification (see htmlSanitizer.js).
//         // renderedBody = sanitizeHtmlForEmail(renderedBody);

//         // Auto-generate plain text if not provided (disabled in bulk send)
//         // if (!renderedPlainText) {
//         //   renderedPlainText = htmlToPlainText(renderedBody);
//         // }

//         // 🔧 DIAGNOSTIC: Before cleanup in bulk send
//         const beforeCleanupBulk = renderedPlainText;
//         const beforeLinesBulk = beforeCleanupBulk.split('\n');
//         const blankLineCountBulk = beforeLinesBulk.filter(line => line.trim().length === 0).length;
//         console.log(`[Email Send Bulk] 🔧 PLAIN TEXT BEFORE CLEANUP:`, {
//           totalLength: beforeCleanupBulk.length,
//           totalLines: beforeLinesBulk.length,
//           blankLines: blankLineCountBulk,
//           preview: beforeCleanupBulk.substring(0, 80),
//         });

//         // ✅ CRITICAL: Preserve original formatting while cleaning excess whitespace
//         // Only collapse 3+ consecutive newlines to 2, preserve 1-2 blank lines for readability
//         renderedPlainText = renderedPlainText
//           .replace(/\n\n\n+/g, '\n\n')  // Collapse 3+ newlines to 2 (preserve structure)
//           .replace(/[ \t]+$/gm, '')  // Remove trailing spaces from each line
//           .trim();  // Remove leading/trailing whitespace

//         // 🔧 DIAGNOSTIC: After cleanup
//         const afterCleanupBulk = renderedPlainText;
//         const afterLinesBulk = afterCleanupBulk.split('\n');
//         console.log(`[Email Send Bulk] 🔧 PLAIN TEXT AFTER CLEANUP:`, {
//           totalLength: afterCleanupBulk.length,
//           totalLines: afterLinesBulk.length,
//           blankLines: (afterLinesBulk.filter(line => line.trim().length === 0).length),
//           reduction_chars: (beforeCleanupBulk.length - afterCleanupBulk.length),
//           preview: afterCleanupBulk.substring(0, 80),
//         });

//         // ✅ CRITICAL FIX: Render FROM fields and REPLY-TO with placeholders
//         const renderedFromName = fromName ? placeholderService.render(fromName, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         }) : null;

//         const renderedFromEmail = fromEmail ? placeholderService.render(fromEmail, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         }) : null;

//         const renderedReplyTo = replyTo ? placeholderService.render(replyTo, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         }) : null;

//         // per-recipient attachments: render placeholders and sanitize names
//         let attachmentsForRecipient = [];
//         if (attachments && Array.isArray(attachments)) {
//           attachmentsForRecipient = attachments.map(att => {
//             let filename = placeholderService.render(att.filename || '', recipient, {
//               timezone,
//               sanitize: true,
//               logWarnings: false,
//             });
//             filename = normalizeFilename(filename, att.contentType);
//             return { ...att, filename };
//           });
//         }

//         // Send individual email
//         const result = await sendEmailWithProvider({
//           providerDoc,
//           to: [recipient.email],
//           bcc: [],
//           subject: renderedSubject,
//           body: renderedBody,
//           bodyPlainText: renderedPlainText,
//           replyTo: renderedReplyTo,
//           fromName: renderedFromName,
//           fromEmail: renderedFromEmail,
//           attachments: attachmentsForRecipient,
//         });

//         if (result.success) {
//           successCount++;
//         } else {
//           failureCount++;
//         }

//         results.push({
//           email: recipient.email,
//           success: result.success,
//           error: result.error || null,
//         });

//         // Log each email
//         try {
//           await EmailLog.create({
//             userId,
//             to: [recipient.email],
//             bcc: [],
//             subject: renderedSubject,
//             body: renderedBody,
//             bodyPlainText: renderedPlainText,
//             attachments: attachments.map(a => a.path),
//             replyTo,
//             fromName,
//             provider: providerDoc.provider,
//             status: result.success ? 'Success' : 'Failed',
//             error: result.error || null,
//             sentAt: new Date(),
//           });
//         } catch (logError) {
//           console.error('Failed to log email:', logError);
//         }
//       } catch (error) {
//         failureCount++;
//         results.push({
//           email: recipient.email,
//           success: false,
//           error: error.message,
//         });
//         console.error(`Error sending to ${recipient.email}:`, error.message);
//       }
//     }

//     console.log(`[Bulk Send] Complete: ${successCount} successful, ${failureCount} failed`);

//     // Build response object for bulk send
//     const bulkResponse = {
//       success: failureCount === 0,
//       summary: {
//         total: validRecipients.length,
//         successful: successCount,
//         failed: failureCount,
//       },
//       results,
//     };
//     if (!bulkResponse.success) {
//       bulkResponse.error = `Failed to send to ${failureCount} recipient${failureCount === 1 ? '' : 's'}`;
//     }
//     console.log('[Bulk Send] Responding with result object:', bulkResponse);
//     res.json(bulkResponse);
//   } catch (error) {
//     console.error('Bulk send error:', error);
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // =====================
// // PLACEHOLDER INFO ENDPOINTS
// // =====================

// // Get all available placeholders
// router.get('/placeholders', authenticateToken, requireUser, (req, res) => {
//   try {
//     const placeholders = placeholderService.getPlaceholdersByCategory();
//     res.json({ success: true, placeholders });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Validate template for placeholders
// router.post('/validate-template', authenticateToken, requireUser, (req, res) => {
//   try {
//     const { subject, body } = req.body;

//     const subjectValidation = placeholderService.validateTemplate(subject);
//     const bodyValidation = placeholderService.validateTemplate(body);

//     res.json({
//       success: true,
//       subject: subjectValidation,
//       body: bodyValidation,
//     });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Preview placeholders for a sample recipient
// router.post('/preview-template', authenticateToken, requireUser, (req, res) => {
//   try {
//     const { subject, body, sampleRecipient, timezone = 'UTC', format = 'html' } = req.body;

//     // Use provided sample or create a default one
//     const recipient = sampleRecipient || {
//       name: 'John Doe',
//       firstName: 'John',
//       lastName: 'Doe',
//       email: 'john.doe@example.com',
//       company: 'Example Corp',
//       phone: '+1-555-0123',
//       cellPhone: '+1-555-0123',
//       address: '123 Main Street',
//       city: 'New York',
//       state: 'NY',
//       zipCode: '10001',
//       country: 'USA',
//     };

//     const renderedSubject = placeholderService.render(subject, recipient, {
//       timezone,
//       sanitize: false,
//       logWarnings: false,
//     });

//     let renderedBody = placeholderService.render(body, recipient, {
//       timezone,
//       sanitize: false,
//       logWarnings: false,
//     });

//     res.json({
//       success: true,
//       preview: {
//         subject: renderedSubject,
//         body: renderedBody,
//         sampleRecipient: recipient,
//       },
//     });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Get email logs
// router.get('/logs', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const logs = await EmailLog.find({ userId: req.user._id }).sort({ sentAt: -1 }).limit(100);
//     res.json({ logs });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// // =====================
// // PLACEHOLDER TESTING ENDPOINT
// // =====================
// // Test endpoint to preview all professional placeholders
// router.post('/test-placeholders', authenticateToken, requireUser, (req, res) => {
//   try {
//     const testRecipientEmail = 'john.doe@example.com';
//     const testSubject = 'Subject: {RECIPIENT_NAME} from {FAKE_COMPANY}';
//     const testBody = `
//       <p>Hello {RECIPIENT_NAME},</p>
//       <p>This is a test email sent on {CURRENT_DATE} at {CURRENT_TIME}.</p>
//       <p>Your email: {RECIPIENT_EMAIL}</p>
//       <p>Domain: {RECIPIENT_DOMAIN} ({RECIPIENT_DOMAIN_NAME})</p>
//       <p>Base64 Email: {RECIPIENT_BASE64_EMAIL}</p>
//       <p>Random Number: {RANDOM_NUMBER10}</p>
//       <p>Random String: {RANDOM_STRING}</p>
//       <p>Random MD5: {RANDOM_MD5}</p>
//       <p>Random Path: {RANDOM_PATH}</p>
//       <p>Random Link: {RANDLINK}</p>
//       <p>Company: {FAKE_COMPANY}</p>
//       <p>Company Email: {FAKE_COMPANY_EMAIL}</p>
//       <p>Company Full: {FAKE_COMPANY_EMAIL_AND_FULLNAME}</p>
//     `;

//     // Generate placeholder values
//     const emailLocalPart = testRecipientEmail.split('@')[0];
//     const recipientName = capitalize(emailLocalPart.split('.')[0] || emailLocalPart);
//     const recipientDomain = testRecipientEmail.split('@')[1];
//     const recipientDomainName = capitalize(recipientDomain.split('.')[0]);
//     const currentDate = new Date().toLocaleDateString();
//     const currentTime = new Date().toLocaleTimeString();

//     const placeholderMap = {
//       'RECIPIENT_NAME': recipientName,
//       'RECIPIENT_EMAIL': testRecipientEmail,
//       'RECIPIENT_DOMAIN': recipientDomain,
//       'RECIPIENT_DOMAIN_NAME': recipientDomainName,
//       'RECIPIENT_BASE64_EMAIL': encodeBase64(testRecipientEmail),
//       'CURRENT_DATE': currentDate,
//       'CURRENT_TIME': currentTime,
//       'RANDOM_NUMBER10': generateRandom10DigitNumber(),
//       'RANDOM_STRING': generateRandomString(),
//       'RANDOM_MD5': generateRandomMD5(),
//       'RANDOM_PATH': generateRandomPath(),
//       'RANDLINK': generateRandomLink(),
//       'FAKE_COMPANY': generateFakeCompanyName(),
//       'FAKE_COMPANY_EMAIL': generateFakeCompanyEmail(),
//       'FAKE_COMPANY_EMAIL_AND_FULLNAME': generateFakeCompanyEmailAndFullName(),
//     };

//     // Render placeholders
//     const renderedSubject = replaceBracedPlaceholders(testSubject, placeholderMap);
//     const renderedBody = replaceBracedPlaceholders(testBody, placeholderMap);

//     res.json({
//       success: true,
//       test: {
//         originalSubject: testSubject,
//         renderedSubject,
//         originalBody: testBody,
//         renderedBody,
//         placeholderValues: placeholderMap,
//       },
//     });
//   } catch (error) {
//     console.error('Placeholder test error:', error);
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Clear all email logs for the user
// router.delete('/logs', authenticateToken, requireUser, async (req, res) => {
//   try {
//     await EmailLog.deleteMany({ userId: req.user._id });
//     res.json({ success: true });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// export default router;
















// import express from 'express';
// import multer from 'multer';
// import nodemailer from 'nodemailer';

// /*
//  * CRITICAL EMAIL HTML RENDERING GUIDELINES
//  * --------------------------------------------------
//  * - HTML MUST be sent raw, unescaped, and un-sanitized.
//  *   Avoid any calls to escape(), sanitize(), res.send(html) or
//  *   template engine escaping (e.g. handlebars {{html}}).
//  * - When using a templating system that auto-escapes, use
//  *   triple braces ({{{html}}}) or equivalent to prevent escaping.
//  * - NEVER concatenate HTML strings inline.  Use fixed template
//  *   functions or build complete documents with template literals.
//  * - Ensure <a> tags are not broken (no missing quotes, no
//  *   line breaks inside attributes, no escaped characters).
//  *   A broken <a> tag will cause CSS styles to render as text.
//  * - Always send email as multipart/alternative with separate
//  *   text and html parts; do not embed HTML inside the text field.
//  * - Log final HTML before sending to detect any corruption early.
//  *
//  * Failure to follow these rules will result in rendering bugs where
//  * CSS appears as visible text and buttons are malformed in inboxes.
//  */

// import { authenticateToken, requireUser } from '../middleware/auth.js';
// import EmailProvider from '../models/EmailProvider.js';
// import EmailLog from '../models/EmailLog.js';
// import { sendEmailWithProvider, decodeHtmlEntities } from '../utils/emailSenders.js';
// // HTML-to-plain-text conversion is no longer performed by the backend.
// // import { htmlToPlainText } from '../utils/htmlSanitizer.js';
// import { generateProfessionalEmailTemplate, validateEmailHtml, extractBodyContent } from '../utils/emailTemplates.js';
// // The following imports were required when we were performing CSS inlining
// // and HTML sanitization.  The requirements have changed: we now pass the
// // sender-provided HTML through untouched, exactly the same way the standalone
// // sender script does.  All processing/inlining logic has been removed, so
// // these modules are no longer used.
// // validation helper was previously imported but is no longer required
// // since we no longer mutate or inspect HTML.  The sender is expected
// // to provide valid email-ready HTML.

// // NOTE: cssInliner and emailCssProcessor imports were intentionally dropped.
// import placeholderService from '../services/placeholderService.js';
// import path from 'path';
// import fs from 'fs';
// import cloudinary from 'cloudinary';
// import crypto from 'crypto';

// const router = express.Router();

// // Configure Cloudinary from env
// cloudinary.v2.config({
//   cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
//   api_key: process.env.CLOUDINARY_API_KEY,
//   api_secret: process.env.CLOUDINARY_API_SECRET,
// });

// // =====================
// // PROFESSIONAL PLACEHOLDER SYSTEM (like high-volume senders)
// // =====================
// // Supports placeholders like {RECIPIENT_NAME}, {RECIPIENT_EMAIL}, etc.
// // All placeholders are replaced using simple regex substitution

// function capitalize(str) {
//   if (str && typeof str === 'string') {
//     return str.charAt(0).toUpperCase() + str.slice(1);
//   }
//   return str;
// }

// // =====================
// // PLACEHOLDER VALUE GENERATORS
// // =====================

// // Generate random 10-digit number
// function generateRandom10DigitNumber() {
//   return Math.floor(1000000000 + Math.random() * 9000000000).toString();
// }

// // Normalize filenames to avoid invalid extensions (Resend rejects ".com" etc)
// function normalizeFilename(name, contentType) {
//   if (!name) return name;
//   let clean = name.replace(/[\/]/g, '_').replace(/\s+/g, '_');
//   // remove characters that may cause provider errors
//   clean = clean.replace(/@/g, '_');
//   // strip problematic trailing tokens from raw curly placeholders
//   clean = clean.replace(/\.com$/i, '').replace(/\.net$/i, '');
//   const mapping = {
//     'application/pdf': 'pdf',
//     'image/jpeg': 'jpg',
//     'image/png': 'png',
//     'image/gif': 'gif',
//     'application/msword': 'doc',
//     'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
//   };
//   const ext = mapping[contentType];
//   if (ext) {
//     // if the cleaned name doesn’t already end in the correct extension, append it
//     if (!clean.toLowerCase().endsWith('.' + ext)) {
//       clean = clean + '.' + ext;
//     }
//   }
//   // trim any trailing period left behind
//   clean = clean.replace(/\.$/, '');
//   return clean;
// }

// // Generate random string (7-10 chars, alphanumeric)
// function generateRandomString() {
//   const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
//   const len = 7 + Math.floor(Math.random() * 4);
//   let result = '';
//   for (let i = 0; i < len; i++) {
//     result += chars.charAt(Math.floor(Math.random() * chars.length));
//   }
//   return result;
// }

// // Generate random MD5 hash
// function generateRandomMD5() {
//   return crypto.createHash('md5').update(Math.random().toString()).digest('hex');
// }

// // Generate random path
// function generateRandomPath() {
//   const segments = ['user', 'data', 'files', 'documents', 'assets', 'media', 'uploads'];
//   const randomSegments = [];
//   const length = 2 + Math.floor(Math.random() * 3);
//   for (let i = 0; i < length; i++) {
//     randomSegments.push(segments[Math.floor(Math.random() * segments.length)] + Math.floor(Math.random() * 1000));
//   }
//   return '/' + randomSegments.join('/');
// }

// // Generate random tracking link
// function generateRandomLink() {
//   const baseUrl = 'https://example.com/track';
//   const trackId = Math.random().toString(36).substring(2, 8) + Math.random().toString(36).substring(2, 8);
//   return `${baseUrl}/${trackId}`;
// }

// // Generate fake company name
// function generateFakeCompanyName() {
//   const prefixes = ['Tech', 'Data', 'Digital', 'Smart', 'Cloud', 'Web', 'Cyber', 'Next', 'Prime', 'Ultra', 'Pro', 'Mega', 'Elite'];
//   const suffixes = ['Nova', 'Solutions', 'Systems', 'Labs', 'Hub', 'Works', 'Wave', 'Stream', 'Tech', 'Sync', 'Flow', 'Link', 'Direct'];
//   const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
//   const suffix = suffixes[Math.floor(Math.random() * suffixes.length)];
//   return `${prefix}${suffix}`;
// }

// // Generate fake company email
// function generateFakeCompanyEmail() {
//   const companyName = generateFakeCompanyName();
//   const domains = ['com', 'net', 'io', 'co', 'org', 'us'];
//   const domain = domains[Math.floor(Math.random() * domains.length)];
//   return `contact@${companyName.toLowerCase()}.${domain}`;
// }

// // Generate fake company full info
// function generateFakeCompanyEmailAndFullName() {
//   const firstNames = ['John', 'Jane', 'Michael', 'Sarah', 'James', 'Emily', 'David', 'Lisa', 'Robert', 'Jennifer'];
//   const lastNames = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez'];
//   const firstName = firstNames[Math.floor(Math.random() * firstNames.length)];
//   const lastName = lastNames[Math.floor(Math.random() * lastNames.length)];
//   const email = generateFakeCompanyEmail();
//   return `${firstName} ${lastName} <${email}>`;
// }

// // Encode email in Base64
// function encodeBase64(str) {
//   return Buffer.from(str).toString('base64');
// }

// function replaceBracedPlaceholders(content, placeholders) {
//   if (!content || typeof content !== 'string') return content;
//   let replacedContent = content;
//   for (const [placeholder, value] of Object.entries(placeholders)) {
//     const regex = new RegExp(`{${placeholder}}`, 'g');
//     replacedContent = replacedContent.replace(regex, String(value || ''));
//   }
//   return replacedContent;
// }

// // Multer setup for attachments
// const upload = multer({ dest: 'uploads/email_attachments/' });


// // Helper function to inject image into HTML body
// function injectImageIntoHtml(htmlContent, bodyImageData, placeholders = {}) {
//   if (!bodyImageData) return htmlContent;

//   try {
//     const imageObj = typeof bodyImageData === 'string' ? JSON.parse(bodyImageData) : bodyImageData;
//     let src = imageObj.url || imageObj.base64 || imageObj.src;
//     let link = imageObj.link;

//     if (!src) return htmlContent;

//     // Replace any braced placeholders in src and link using the provided placeholders map
//     try {
//       if (typeof src === 'string' && Object.keys(placeholders || {}).length > 0) {
//         src = replaceBracedPlaceholders(src, placeholders);
//       }
//     } catch (e) {
//       console.warn('[Email Send] Failed to replace placeholders in image src:', e.message);
//     }

//     try {
//       if (typeof link === 'string' && Object.keys(placeholders || {}).length > 0) {
//         link = replaceBracedPlaceholders(link, placeholders);
//       }
//     } catch (e) {
//       console.warn('[Email Send] Failed to replace placeholders in image link:', e.message);
//     }

//     // Create image HTML with optional link wrapping
//     let imageHtml = `<img src="${src}" alt="Email image" style="max-width: 100%; height: auto; display: block; margin: 1em auto;" />`;

//     if (link) {
//       imageHtml = `<a href="${link}" style="text-decoration: none;"><div>${imageHtml}</div></a>`;
//     }

//     // Inject image: if htmlContent is empty, just return the image; otherwise append with spacing
//     if (!htmlContent || htmlContent.trim().length === 0) {
//       return imageHtml;
//     }
//     return `${htmlContent}\n<br />\n${imageHtml}`;
//   } catch (e) {
//     console.warn('[Email Send] Failed to parse bodyImage:', e.message);
//     return htmlContent;
//   }
// }

// // **HTML HELPER FUNCTIONS REMOVED**
// // The previous implementation contained several helper routines that
// // manipulated or validated HTML (`extractQuillContent`,
// // `validateAndCleanHtmlForEmail`, `ensureHtmlStructure`, `applyBodyStyling`).
// // These were used to try to make the HTML safe for email clients, wrap
// // partial fragments, strip Quill wrappers, etc.  Per the latest requirement
// // the backend no longer touches or inspects HTML; whatever string is sent by
// // the client is forwarded directly to the email provider.  To avoid accidental
// // invocation we have removed all of that code from this file.

// // If you need a reference to the old logic it is available in the git
// // history or documentation files; do not reintroduce any HTML processing
// // unless there is a compelling new requirement.

// // ensureHtmlStructure logic removed – HTML handling is now completely delegated
// // to the sender.  Content is forwarded exactly as provided without any
// // wrapping, validation, or templating.  The old implementation lived here but
// // has been deleted to avoid confusion.

// // applyBodyStyling removed: HTML is passed through without any additional spacing or alignment wrappers.
// // Save or update email provider settings
// // When users supply SMTP configuration we also run a quick connection
// // verification to catch typos/blocked ports before they attempt to send.
// router.post('/settings', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const { provider, smtp, aws, resend, fromEmail } = req.body;
//     const userId = req.user._id;

//     // If smtp settings were provided, perform a lightweight verify.
//     if (provider === 'smtp' && smtp && smtp.host) {
//       try {
//         // build transport config similar to emailSenders logic
//         const transportConfig = {
//           host: smtp.host,
//           port: Number(smtp.port || 587),
//           logger: false,
//         };
//         const encryption = smtp.encryption || 'ssl';
//         if (encryption === 'ssl') {
//           transportConfig.secure = true;
//         } else if (encryption === 'tls') {
//           transportConfig.secure = false;
//           transportConfig.requireTLS = true;
//           transportConfig.tls = { ciphers: 'SSLv3' };
//         } else if (encryption === 'none') {
//           transportConfig.secure = false;
//         }
//         const requireAuth = smtp.requireAuth !== false;
//         if (requireAuth) {
//           transportConfig.auth = {
//             user: smtp.username,
//             pass: smtp.password,
//           };
//         }
//         const transporter = nodemailer.createTransport(transportConfig);
//         await transporter.verify();
//       } catch (verifyErr) {
//         // we deliberately do not bail out; still save settings so user can
//         // correct later, but return warning message explaining failure
//         console.warn('[emailSettings] SMTP verification failed:', verifyErr.message);
//         // respond with 400 so frontend can display the error
//         return res.status(400).json({ success: false, message: `SMTP connection test failed: ${verifyErr.message}` });
//       }
//     }

//     let doc = await EmailProvider.findOne({ userId });
//     if (!doc) doc = new EmailProvider({ userId });
//     doc.provider = provider;
//     doc.smtp = smtp || {};
//     doc.aws = aws || {};
//     doc.resend = resend || {};
//     doc.fromEmail = fromEmail || '';
//     doc.updatedAt = new Date();
//     await doc.save();
//     res.json({ success: true });
//   } catch (error) {
//     res.status(500).json({ success: false, message: error.message });
//   }
// });

// // Get current email provider settings
// router.get('/settings', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const doc = await EmailProvider.findOne({ userId: req.user._id });
//     if (!doc) {
//       res.json({ settings: null });
//       return;
//     }
//     // Transform nested structure to flat structure for frontend
//     const settings = {
//       provider: doc.provider || 'smtp',
//       smtpHost: doc.smtp?.host || '',
//       smtpPort: doc.smtp?.port || '',
//       smtpUser: doc.smtp?.username || '',
//       smtpPass: doc.smtp?.password || '',
//       smtpEncryption: doc.smtp?.encryption || 'ssl',
//       awsAccessKeyId: doc.aws?.username || '',
//       awsSecretAccessKey: doc.aws?.password || '',
//       awsRegion: doc.aws?.region || '',
//       resendApiKey: doc.resend?.apiKey || '',
//       fromEmail: doc.fromEmail || '',
//     };
//     res.json({ settings });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// // POST /settings/test will perform connection verification without
// // persisting any data.  Useful for checking SMTP credentials and network
// // reachability before attempting to send email.
// router.post('/settings/test', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const { provider, smtp } = req.body;

//     if (provider === 'smtp') {
//       if (!smtp || !smtp.host) {
//         return res.status(400).json({ success: false, message: 'SMTP host is required' });
//       }

//       try {
//         const transportConfig = {
//           host: smtp.host,
//           port: Number(smtp.port || 587),
//           logger: false,
//         };
//         const encryption = smtp.encryption || 'ssl';
//         if (encryption === 'ssl') {
//           transportConfig.secure = true;
//         } else if (encryption === 'tls') {
//           transportConfig.secure = false;
//           transportConfig.requireTLS = true;
//           transportConfig.tls = { ciphers: 'SSLv3' };
//         } else if (encryption === 'none') {
//           transportConfig.secure = false;
//         }
//         const requireAuth = smtp.requireAuth !== false;
//         if (requireAuth) {
//           transportConfig.auth = {
//             user: smtp.username,
//             pass: smtp.password,
//           };
//         }
//         const transporter = nodemailer.createTransport(transportConfig);
//         await transporter.verify();
//         return res.json({ success: true });
//       } catch (verifyErr) {
//         console.warn('[emailSettings] SMTP test failed:', verifyErr.message);
//         return res.status(400).json({ success: false, message: `SMTP connection test failed: ${verifyErr.message}` });
//       }
//     }

//     // non-SMTP providers don't require verification
//     return res.json({ success: true });
//   } catch (error) {
//     res.status(500).json({ success: false, message: error.message });
//   }
// });

// // =====================
// // SEND EMAIL - PROFESSIONAL PLACEHOLDER SYSTEM
// // =====================
// // Uses braced placeholders like {RECIPIENT_NAME}, {RECIPIENT_EMAIL}, etc.
// // Works exactly like professional mass email senders
// router.post('/send', authenticateToken, requireUser, upload.array('attachments'), async (req, res) => {
//   try {
//     const userId = req.user._id;
//     const { to, bcc, subject, body, bodyPlainText, replyTo, fromName, fromEmail, bodyImage, ctaText, ctaLink, htmlAlignment, htmlMarginTop, htmlMarginBottom } = req.body;
//     const timezone = req.body.timezone || 'UTC';
//     const files = req.files || [];
    
//     console.log('\n\n⚠️⚠️⚠️ [Email Send] CRITICAL EXTRACTION CHECK ⚠️⚠️⚠️');
//     console.log('bodyPlainText extracted:', bodyPlainText);
//     console.log('bodyPlainText type:', typeof bodyPlainText);
//     console.log('bodyPlainText length:', bodyPlainText?.length || 0);
//     console.log('Direct req.body.bodyPlainText:', req.body.bodyPlainText);
//     console.log('All request body keys:', Object.keys(req.body));
//     console.log('⚠️⚠️⚠️ END CRITICAL CHECK ⚠️⚠️⚠️\n');
    
//     // Validate required fields
//     console.log('[Email Send] Required fields check:', { hasSubject: !!subject });
//     if (!subject) {
//       console.error('[Email Send] Validation failed: Subject missing');
//       return res.status(400).json({ success: false, error: 'Subject is required' });
//     }
    
//     const hasBody = body && body.trim().length > 0 && body.trim() !== '<p><br></p>';
//     const hasPlainText = bodyPlainText && bodyPlainText.trim().length > 0;
//     const hasCtaLink = ctaLink && ctaLink.trim().length > 0;
//     let hasImage = false;
//     let bodyImageObj = null;
    
//     // Parse bodyImage if provided (may contain base64 or a direct URL/link)
//     if (bodyImage) {
//       try {
//         bodyImageObj = typeof bodyImage === 'string' ? JSON.parse(bodyImage) : bodyImage;
//         // treat either a base64 blob or a url as "image present" for
//         // validation purposes.  the front-end may send only a link when the
//         // user chooses an external image rather than uploading one.
//         hasImage = !!(bodyImageObj && (bodyImageObj.base64 || bodyImageObj.url));
//       } catch (e) {
//         console.warn('[Email Send] Failed to parse bodyImage:', e.message);
//       }
//     }
    
//     console.log('[Email Send] Content validation:', { hasBody, hasPlainText, hasImage, hasCtaLink });
    
//     if (!hasBody && !hasPlainText && !hasImage && !hasCtaLink) {
//       console.error('[Email Send] Validation failed: No content provided', { hasBody, hasPlainText, hasImage, hasCtaLink });
//       return res.status(400).json({ success: false, error: 'Please provide at least one of: email body, plain text, image, or CTA link' });
//     }
    
//     // Get email provider
//     const providerDoc = await EmailProvider.findOne({ userId });
//     if (!providerDoc) {
//       return res.status(400).json({ success: false, error: 'No email provider configured.' });
//     }
    
//     // Upload image to Cloudinary if provided
//     if (bodyImageObj && bodyImageObj.base64 && process.env.CLOUDINARY_CLOUD_NAME) {
//       try {
//         const uploadResult = await cloudinary.v2.uploader.upload(bodyImageObj.base64, {
//           folder: 'email_images',
//           resource_type: 'image',
//         });
//         if (uploadResult && uploadResult.secure_url) {
//           bodyImageObj.url = uploadResult.secure_url;
//           delete bodyImageObj.base64;
//           console.log('[Email Send] Image uploaded to Cloudinary:', bodyImageObj.url);
//         }
//       } catch (e) {
//         console.warn('[Email Send] Cloudinary upload failed:', e.message);
//       }
//     }
//     // log final bodyImageObj for diagnostics (may include url/link)
//     if (bodyImageObj) {
//       console.log('[Email Send] Final bodyImage object:', bodyImageObj);
//     }
    
//     // Parse recipients
//     const toArray = to ? (Array.isArray(to) ? to : to.split(/,|\n/).map(e => e.trim()).filter(Boolean)) : [];
//     const bccArray = bcc ? (Array.isArray(bcc) ? bcc : bcc.split(/,|\n/).map(e => e.trim()).filter(Boolean)) : [];
    
//     console.log('[Email Send] Recipients parsed:', { toCount: toArray.length, bccCount: bccArray.length, toArray, bccArray });
    
//     if (toArray.length === 0 && bccArray.length === 0) {
//       console.error('[Email Send] Validation failed: No recipients', { toArray, bccArray });
//       return res.status(400).json({ success: false, error: 'At least one recipient is required' });
//     }
    
//     // Prepare attachments (from multer `files`)
//     // Safety check: ensure files is an array
//     console.log('[Email Send] 📎 ATTACHMENT PROCESSING - Incoming files:', {
//       filesType: typeof files,
//       filesIsArray: Array.isArray(files),
//       filesLength: files?.length || 0,
//       filesValue: files,
//     });
    
//     let filesArray = [];
//     try {
//       filesArray = Array.isArray(files) ? files : (files ? [files] : []);
//       console.log('[Email Send] 📎 Files converted to array successfully:', filesArray.length, 'file(s)');
//     } catch (fileError) {
//       console.error('[Email Send] 📎 ERROR converting files to array:', {
//         message: fileError.message,
//         filesType: typeof files,
//       });
//       filesArray = [];
//     }
    
//     let attachments = [];
//     try {
//       attachments = filesArray.map(file => ({
//         filename: file.originalname,
//         path: file.path,
//         contentType: file.mimetype,
//       }));
//       console.log('[Email Send] 📎 Attachments mapped successfully:', attachments.map(a => ({ filename: a.filename, path: a.path, contentType: a.contentType })));
//     } catch (mapError) {
//       console.error('[Email Send] 📎 ERROR mapping attachment files:', {
//         message: mapError.message,
//         filesArrayLength: filesArray.length,
//         filesArraySample: filesArray.slice(0, 1),
//       });
//       attachments = [];
//     }
    
//     console.log('[Email Send] 📎 FINAL ATTACHMENT RESULT:', {
//       totalAttachments: attachments.length,
//       attachmentDetails: attachments.map(a => ({ filename: a.filename, path: a.path, contentType: a.contentType })),
//     });

//     // Process each recipient with professional placeholder system
//     let successCount = 0;
//     let failureCount = 0;
//     const results = [];
    
//     // Combine all recipients
//     const allRecipients = [
//       ...toArray.map(email => ({ email, isTo: true })),
//       ...bccArray.map(email => ({ email, isTo: false }))
//     ];
    
//     for (const recipientData of allRecipients) {
//       try {
//         const recipientEmail = recipientData.email;
//         const isTo = recipientData.isTo;
        
//         // Extract recipient info from email
//         const emailLocalPart = recipientEmail.split('@')[0];
//         const recipientName = capitalize(emailLocalPart.split('.')[0] || emailLocalPart);
//         const recipientDomain = recipientEmail.split('@')[1];
//         const recipientDomainName = capitalize(recipientDomain.split('.')[0]);
        
//         // Get current date/time
//         const currentDate = new Date().toLocaleDateString();
//         const currentTime = new Date().toLocaleTimeString();
        
//         // Build braced placeholder map (professional sender style)
//         // Includes ALL professional system placeholders
//         const placeholderMap = {
//           'RECIPIENT_NAME': recipientName,
//           'RECIPIENT_EMAIL': recipientEmail,
//           'RECIPIENT_DOMAIN': recipientDomain,
//           'RECIPIENT_DOMAIN_NAME': recipientDomainName,
//           'RECIPIENT_BASE64_EMAIL': encodeBase64(recipientEmail),
//           'CURRENT_DATE': currentDate,
//           'CURRENT_TIME': currentTime,
//           'RANDOM_NUMBER10': generateRandom10DigitNumber(),
//           'RANDOM_STRING': generateRandomString(),
//           'RANDOM_MD5': generateRandomMD5(),
//           'RANDOM_PATH': generateRandomPath(),
//           'RANDLINK': generateRandomLink(),
//           'FAKE_COMPANY': generateFakeCompanyName(),
//           'FAKE_COMPANY_EMAIL': generateFakeCompanyEmail(),
//           'FAKE_COMPANY_EMAIL_AND_FULLNAME': generateFakeCompanyEmailAndFullName(),
//         };
        
//         // Replace braced placeholders in subject and body
//         let renderedSubject = replaceBracedPlaceholders(subject, placeholderMap);
//         let renderedBody = replaceBracedPlaceholders(body || '', placeholderMap);
//         // 🔧 If any placeholders produced escaped HTML (e.g. &lt; &gt;), decode them now
//         if (typeof renderedBody === 'string') {
//           const beforeDecode = renderedBody;
//           renderedBody = decodeHtmlEntities(renderedBody);
//           if (beforeDecode !== renderedBody) {
//             console.log('[Email Send] 🔧 decoded placeholders in HTML body (escaped entities removed)');
//           }
//         }
//         // 📌 INJECT BODY IMAGE IF PRESENT (and after placeholders so link can use them)
//         if (bodyImageObj) {
//           renderedBody = injectImageIntoHtml(renderedBody, bodyImageObj, placeholderMap);
//           console.log('[Email Send] Body image injected into HTML for recipient', recipientEmail);
//         }

//         let renderedPlainText = bodyPlainText ? replaceBracedPlaceholders(bodyPlainText, placeholderMap) : null;
//         // if there is no plain text but we have an image URL or link, provide a simple fallback
//         if (!renderedPlainText && bodyImageObj) {
//           const textParts = [];
//           if (bodyImageObj.url) textParts.push(`Image: ${bodyImageObj.url}`);
//           if (bodyImageObj.link) textParts.push(`Link: ${bodyImageObj.link}`);
//           renderedPlainText = textParts.join(' ');
//         }
//         let renderedCtaText = ctaText ? replaceBracedPlaceholders(ctaText, placeholderMap) : null;
//         let renderedCtaLink = ctaLink ? replaceBracedPlaceholders(ctaLink, placeholderMap) : null;
//         // ✅ CRITICAL Fix: Replace placeholders in FROM fields and REPLY-TO
//         let renderedFromName = fromName ? replaceBracedPlaceholders(fromName, placeholderMap) : null;
//         let renderedFromEmail = fromEmail ? replaceBracedPlaceholders(fromEmail, placeholderMap) : null;
//         let renderedReplyTo = replyTo ? replaceBracedPlaceholders(replyTo, placeholderMap) : null;
        
//         console.log(`[Email Send] Rendering for ${recipientEmail}: subject="${renderedSubject.substring(0, 50)}..."`);
//         console.log(`[Email Send] Rendered CTA for ${recipientEmail}:`, { 
//           ctaText: renderedCtaText || 'none', 
//           ctaLink: renderedCtaLink || 'none' 
//         });
//         console.log(`[Email Send] Rendered Plain Text for ${recipientEmail}:`, {
//           length: renderedPlainText?.length || 0,
//           preview: renderedPlainText?.substring(0, 100) || 'AUTO-GENERATED FROM HTML'
//         });
//         console.log(`[Email Send] Rendered FROM fields for ${recipientEmail}:`, { 
//           fromName: renderedFromName || 'NOT SET', 
//           fromEmail: renderedFromEmail || 'NOT SET',
//           replyTo: renderedReplyTo || 'NOT SET'
//         });
        
//         // Image injection is disabled – we no longer modify the HTML at all.
//         // renderedBody = injectImageIntoHtml(renderedBody, bodyImageObj, placeholderMap);
        
//         // Wrap the sender-provided HTML in a professional email template structure.
//         // This ensures proper DOCTYPE, meta tags, charset, and outer container
//         // for consistent rendering across all email clients (Gmail, Outlook, etc.).
//         // The user's HTML content becomes the inner 'content' of the template.
        
//         // 🔍 DIAGNOSTIC: Before template wrapping (decode entities to check real content)
//         const decodedBefore = decodeHtmlEntities(renderedBody || '');
//         console.log(`[Email Send] 🔍 HTML BEFORE TEMPLATE WRAPPING for ${recipientEmail}:`, {
//           length: decodedBefore.length,
//           hasDoctype: decodedBefore.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasTableTag: decodedBefore.includes('<table') ? 'YES' : 'NO',
//           hasStyleAttr: decodedBefore.includes('style=') ? 'YES' : 'NO',
//           hasEscapedHtml: (decodedBefore.includes('&lt;') || decodedBefore.includes('&gt;')) ? 'YES - STILL ESCAPED' : 'NO',
//           lineCount: decodedBefore.split('\n').length || 0,
//           preview_first200: decodedBefore.substring(0, 200) || 'EMPTY',
//           preview_last200: decodedBefore.substring(Math.max(0, decodedBefore.length - 200)) || 'EMPTY',
//         });
        
//         // ✅ CRITICAL FIX: If the HTML is already a complete document (has DOCTYPE, html, body tags),
//         // send it as-is without ANY wrapping. The wrapper was causing the original HTML
//         // to be corrupted by being wrapped inside paragraphs.
//         const isCompleteDocument = decodedBefore.includes('<!DOCTYPE') && 
//                                     decodedBefore.includes('<html') && 
//                                     decodedBefore.includes('<body');
        
//         if (isCompleteDocument) {
//           console.log('[Email Send] ✅ Complete HTML document detected - sending as-is WITHOUT wrapper');
//           // Use the decoded version directly, no template wrapping
//           renderedBody = decodedBefore;
//         } else {
//           // For fragments, apply the template wrapper
//             console.log('[Email Send] HTML fragment detected - wrapping in professional email template');
//             // If the fragment accidentally contains a full document, extract only the inner body
//             let contentToWrap = renderedBody;
//             if (/<!DOCTYPE/i.test(renderedBody) || /<html/i.test(renderedBody)) {
//               contentToWrap = extractBodyContent(renderedBody);
//               console.log('[Email Send] 🔧 Extracted inner <body> for wrapping to avoid nested documents');
//             }
//             const templateWrappedHtml = generateProfessionalEmailTemplate(contentToWrap);
//             // Decode after wrapping as well in case the user HTML contained escaped segments
//             let decodedWrapped = decodeHtmlEntities(templateWrappedHtml);
//             if (decodedWrapped !== templateWrappedHtml) {
//               console.log('[Email Send] 🔧 decoded escaped entities introduced during wrapping');
//             }
//             renderedBody = decodedWrapped;
//         }
        
//         // 🔍 DIAGNOSTIC: After template processing
//         const decodedAfter = decodeHtmlEntities(renderedBody || '');
//         console.log(`[Email Send] 🔍 HTML FINAL for ${recipientEmail}:`, {
//           length: decodedAfter.length,
//           hasDoctype: decodedAfter.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasNestedTables: (decodedAfter.match(/<table/g) || []).length,
//           hasStyleAttr: decodedAfter.includes('style=') ? 'YES' : 'NO',
//           hasEscapedHtml: (decodedAfter.includes('&lt;') || decodedAfter.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
//           lineCount: decodedAfter.split('\n').length || 0,
//           preview_first200: decodedAfter.substring(0, 200) || 'EMPTY',
//           preview_last200: decodedAfter.substring(Math.max(0, decodedAfter.length - 200)) || 'EMPTY',
//         });

//         // Auto-generate plain text if not provided (disabled)
//         // if (!renderedPlainText) {
//         //   renderedPlainText = htmlToPlainText(renderedBody);
//         // }

//         // 🔧 DIAGNOSTIC: Before plain text cleanup in routes
//         const beforeCleanupRoute = renderedPlainText;
//         const beforeLinesRoute = beforeCleanupRoute.split('\n');
//         const blankLineCountRoute = beforeLinesRoute.filter(line => line.trim().length === 0).length;
//         console.log(`[Email Send] 🔧 PLAIN TEXT BEFORE CLEANUP:`, {
//           totalLength: beforeCleanupRoute.length,
//           totalLines: beforeLinesRoute.length,
//           blankLines: blankLineCountRoute,
//           consec_newlines: (beforeCleanupRoute.match(/\n\n+/g) || []).length,
//           preview: beforeCleanupRoute.substring(0, 80),
//         });
        
//         // ✅ CRITICAL: Preserve original formatting while cleaning excess whitespace
//         // Only collapse 3+ consecutive newlines to 2, preserve 1-2 blank lines for readability
//         renderedPlainText = renderedPlainText
//           .replace(/\n\n\n+/g, '\n\n')  // Collapse 3+ newlines to 2 (preserve structure)
//           .replace(/[ \t]+$/gm, '')  // Remove trailing spaces from each line
//           .trim();  // Remove leading/trailing whitespace
        
//         // 🔧 DIAGNOSTIC: After cleanup
//         const afterCleanupRoute = renderedPlainText;
//         const afterLinesRoute = afterCleanupRoute.split('\n');
//         console.log(`[Email Send] 🔧 PLAIN TEXT AFTER CLEANUP:`, {
//           totalLength: afterCleanupRoute.length,
//           totalLines: afterLinesRoute.length,
//           blankLines: (afterLinesRoute.filter(line => line.trim().length === 0).length),
//           reduction_chars: (beforeCleanupRoute.length - afterCleanupRoute.length),
//           preview: afterCleanupRoute.substring(0, 80),
//         });
        
//         // Send email
//         const recipientList = isTo ? [recipientEmail] : [];
//         const bccList = isTo ? [] : [recipientEmail];
        
//         console.log(`[Email Send] ⚠️  CRITICAL CHECK before sendEmailWithProvider - Recipient: ${recipientEmail}`, {
//           bodyPlainTextOriginal: bodyPlainText?.substring(0, 100) || 'ORIGINAL NOT PROVIDED',
//           renderedPlainTextPreview: renderedPlainText?.substring(0, 100) || 'NOT SET/EMPTY',
//           renderedPlainTextLength: renderedPlainText?.length || 0,
//           bodyHTMLLength: renderedBody?.length || 0,
//           htmlDocHasProperStructure: renderedBody?.includes('<!DOCTYPE') && renderedBody?.includes('</html>') ? 'YES' : 'NO',
//           ctaTextValue: renderedCtaText || 'NOT SET',
//           ctaLinkValue: renderedCtaLink || 'NOT SET',
//         });
        
//         // helper: ensure attachment name has safe/expected extension and no illegal characters
//         const normalizeFilename = (name, contentType) => {
//           if (!name) return name;
//           // strip path characters and collapse spaces
//           let clean = name.replace(/[\/]/g, '_').replace(/\s+/g, '_');
//           // remove characters that may cause provider errors
//           clean = clean.replace(/@/g, '_');
//           // strip trailing .com/.net tokens that might have remained
//           clean = clean.replace(/\.com$/i, '').replace(/\.net$/i, '');
//           const mapping = {
//             'application/pdf': 'pdf',
//             'image/jpeg': 'jpg',
//             'image/png': 'png',
//             'image/gif': 'gif',
//             'application/msword': 'doc',
//             'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
//           };
//           const ext = mapping[contentType];
//           if (ext) {
//             if (!clean.toLowerCase().endsWith('.' + ext)) {
//               clean = clean + '.' + ext;
//             }
//           }
//           // trim trailing dot
//           clean = clean.replace(/\.$/, '');
//           return clean;
//         };

//         // replace placeholders in attachment filenames for this recipient
//         let attachmentsForRecipient = [];
//         if (attachments && Array.isArray(attachments)) {
//           attachmentsForRecipient = attachments.map(att => {
//             let newName = replaceBracedPlaceholders(att.filename || '', placeholderMap);
//             newName = normalizeFilename(newName, att.contentType);
//             return { ...att, filename: newName };
//           });
//         }

//         const result = await sendEmailWithProvider({
//           providerDoc,
//           to: recipientList,
//           bcc: bccList,
//           subject: renderedSubject,
//           body: renderedBody,
//           bodyPlainText: renderedPlainText,
//           ctaText: renderedCtaText,
//           ctaLink: renderedCtaLink,
//           replyTo: renderedReplyTo,
//           fromName: renderedFromName,
//           fromEmail: renderedFromEmail,
//           attachments: attachmentsForRecipient,
//         });
//         if (result.success) {
//           successCount++;
//         } else {
//           failureCount++;
//           console.error('[Email Send] Provider reported failure for', recipientEmail, 'error:', result.error);
//         }
        
//         results.push({
//           email: recipientEmail,
//           success: result.success,
//           error: result.error || null,
//         });
        
//         // Log email
//         try {
//           await EmailLog.create({
//             userId,
//             to: recipientList,
//             bcc: bccList,
//             subject: renderedSubject,
//             body: renderedBody,
//             bodyPlainText: renderedPlainText,
//             ctaText: renderedCtaText,
//             ctaLink: renderedCtaLink,
//             attachments: attachments.map(a => a.path),
//             replyTo,
//             fromName,
//             provider: providerDoc.provider,
//             status: result.success ? 'Success' : 'Failed',
//             error: result.error || null,
//             sentAt: new Date(),
//           });
//         } catch (logError) {
//           console.error('Failed to log email:', logError);
//         }
//       } catch (error) {
//         failureCount++;
//         results.push({
//           email: recipientData.email,
//           success: false,
//           error: error.message,
//         });
//         console.error(`Error sending to ${recipientData.email}:`, error.message);
//       }
//     }
    
//     console.log(`[Email Send] Complete: ${successCount} successful, ${failureCount} failed`);
    
//     // Build response object with error message for partial failures
//     const responseObj = {
//       success: failureCount === 0,
//       summary: {
//         total: allRecipients.length,
//         successful: successCount,
//         failed: failureCount,
//       },
//       results,
//     };
//     if (!responseObj.success) {
//       responseObj.error = `Failed to send to ${failureCount} recipient${failureCount === 1 ? '' : 's'}`;
//     }
//     console.log('[Email Send] Responding with result object:', responseObj);
//     res.json(responseObj);

//     // === CLEANUP: remove uploaded attachment files now that email(s) have been sent ===
//     attachments.forEach(att => {
//       fs.unlink(att.path, (err) => {
//         if (err) console.warn('[Email Send] Failed to delete attachment file', att.path, err.message);
//       });
//     });
//   } catch (error) {
//     console.error('[Email Send] Unhandled error:', {
//       message: error.message,
//       stack: error.stack,
//       statusCode: error.statusCode || 500
//     });
//     res.status(error.statusCode || 500).json({ success: false, error: error.message });
//   }
// });

// // =====================
// // BULK SEND WITH PLACEHOLDERS (Merge Tags)
// // =====================
// // Endpoint: POST /api/email/send-bulk
// // Sends personalized emails with placeholder replacement
// // 
// // Request body:
// // {
// //   "subject": "Hello [FirstName]",
// //   "body": "<p>Hi [FirstName], your email is [Email]</p>",
// //   "recipients": [
// //     { "email": "john@example.com", "firstName": "John", "lastName": "Doe" },
// //     { "email": "jane@example.com", "firstName": "Jane", "lastName": "Smith" }
// //   ],
// //   "format": "html",
// //   "timezone": "UTC"
// // }
// router.post('/send-bulk', authenticateToken, requireUser, upload.array('attachments'), async (req, res) => {
//   try {
//     const userId = req.user._id;
//     const { subject, body, bodyPlainText, recipients, replyTo, fromName, fromEmail, timezone = 'UTC' } = req.body;
//     const files = req.files || [];

//     // Validate required fields
//     if (!subject || !body) {
//       return res.status(400).json({ success: false, error: 'Subject and HTML body are required' });
//     }

//     if (!Array.isArray(recipients) || recipients.length === 0) {
//       return res.status(400).json({ success: false, error: 'At least one recipient is required' });
//     }

//     // Validate recipient data
//     const validRecipients = recipients.filter(r => r && r.email);
//     if (validRecipients.length === 0) {
//       return res.status(400).json({ success: false, error: 'Recipients must have email addresses' });
//     }

//     console.log(`[Bulk Send] Processing ${validRecipients.length} recipients with placeholders`);

//     // Get email provider
//     const providerDoc = await EmailProvider.findOne({ userId });
//     if (!providerDoc) {
//       return res.status(400).json({ success: false, error: 'No email provider configured.' });
//     }

//     // Validate provider configuration
//     if (providerDoc.provider === 'smtp' && (!providerDoc.smtp?.host || !providerDoc.smtp?.username)) {
//       return res.status(400).json({ success: false, error: 'SMTP provider not fully configured' });
//     }
//     if (providerDoc.provider === 'aws' && (!providerDoc.aws?.username || !providerDoc.aws?.password)) {
//       return res.status(400).json({ success: false, error: 'AWS provider not fully configured' });
//     }
//     if (providerDoc.provider === 'resend' && !providerDoc.resend?.apiKey) {
//       return res.status(400).json({ success: false, error: 'Resend API key not configured' });
//     }

//     // Prepare attachments (BULK SEND)
//     // Safety check: ensure files is an array
//     console.log('[Bulk Send] 📎 ATTACHMENT PROCESSING - Incoming files:', {
//       filesType: typeof files,
//       filesIsArray: Array.isArray(files),
//       filesLength: files?.length || 0,
//     });
    
//     let filesArray = [];
//     try {
//       filesArray = Array.isArray(files) ? files : (files ? [files] : []);
//       console.log('[Bulk Send] 📎 Files converted to array successfully:', filesArray.length, 'file(s)');
//     } catch (fileError) {
//       console.error('[Bulk Send] 📎 ERROR converting files to array:', fileError.message);
//       filesArray = [];
//     }
    
//     let attachments = [];
//     try {
//       attachments = filesArray.map(file => ({
//         filename: file.originalname,
//         path: file.path,
//         contentType: file.mimetype,
//       }));
//       console.log('[Bulk Send] 📎 Attachments mapped successfully:', attachments.length);
//     } catch (mapError) {
//       console.error('[Bulk Send] 📎 ERROR mapping attachment files:', mapError.message);
//       attachments = [];
//     }

//     // Process each recipient
//     let successCount = 0;
//     let failureCount = 0;
//     const results = [];

//     for (const recipient of validRecipients) {
//       try {
//         // Render subject and body with placeholders
//         const renderedSubject = placeholderService.render(subject, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         });

//         let renderedBody = placeholderService.render(body, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         });

//         // 🔍 DIAGNOSTIC: Before template wrapping in bulk send
//         console.log(`[Bulk Email Send] 🔍 HTML BEFORE WRAP for ${recipient.email}:`, {
//           length: renderedBody?.length || 0,
//           hasDoctype: renderedBody?.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasEscapedHtml: (renderedBody?.includes('&lt;') || renderedBody?.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
//           preview: renderedBody?.substring(0, 150) || 'EMPTY',
//         });
        
//         // ✅ CRITICAL FIX: If the HTML is already a complete document (has DOCTYPE, html, body tags),
//         // send it as-is WITHOUT ANY wrapping. Complete documents should never be wrapped.
//         const isCompleteDocBulk = renderedBody?.includes('<!DOCTYPE') && 
//                                   renderedBody?.includes('<html') && 
//                                   renderedBody?.includes('<body');
        
//         if (isCompleteDocBulk) {
//           console.log('[Bulk Email Send] ✅ Complete HTML document detected - sending as-is WITHOUT wrapper');
//           // Use as-is, no template wrapping
//         } else {
//           console.log('[Bulk Email Send] HTML fragment detected - wrapping in professional email template');
//           // If the fragment accidentally contains a full document, extract only the inner body
//           let contentToWrapBulk = renderedBody;
//           if (/<!DOCTYPE/i.test(renderedBody) || /<html/i.test(renderedBody)) {
//             contentToWrapBulk = extractBodyContent(renderedBody);
//             console.log('[Bulk Email Send] 🔧 Extracted inner <body> for wrapping to avoid nested documents');
//           }
//           const templateWrappedHtml = generateProfessionalEmailTemplate(contentToWrapBulk);
//           renderedBody = templateWrappedHtml;
//         }
        
//         // 🔍 DIAGNOSTIC: After template wrapping (or skipped) in bulk send
//         console.log(`[Bulk Email Send] 🔍 HTML FINAL for ${recipient.email}:`, {
//           length: renderedBody?.length || 0,
//           hasDoctype: renderedBody?.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasEscapedHtml: (renderedBody?.includes('&lt;') || renderedBody?.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
//           preview: renderedBody?.substring(0, 150) || 'EMPTY',
//         });

//         let renderedPlainText = null;
//         if (bodyPlainText) {
//           renderedPlainText = placeholderService.render(bodyPlainText, recipient, {
//             timezone,
//             sanitize: true,
//             logWarnings: false,
//           });
//         }

//         // ⚠️ IMPORTANT: Sanitization was removed for email HTML to prevent
//         // accidental escaping or alteration of the raw content.  The system
//         // now sends HTML exactly as provided after previous processing steps.
//         // If this function is called elsewhere the serializer will simply return
//         // the original string without modification (see htmlSanitizer.js).
//         // renderedBody = sanitizeHtmlForEmail(renderedBody);

//         // Auto-generate plain text if not provided (disabled in bulk send)
//         // if (!renderedPlainText) {
//         //   renderedPlainText = htmlToPlainText(renderedBody);
//         // }

//         // 🔧 DIAGNOSTIC: Before cleanup in bulk send
//         const beforeCleanupBulk = renderedPlainText;
//         const beforeLinesBulk = beforeCleanupBulk.split('\n');
//         const blankLineCountBulk = beforeLinesBulk.filter(line => line.trim().length === 0).length;
//         console.log(`[Email Send Bulk] 🔧 PLAIN TEXT BEFORE CLEANUP:`, {
//           totalLength: beforeCleanupBulk.length,
//           totalLines: beforeLinesBulk.length,
//           blankLines: blankLineCountBulk,
//           preview: beforeCleanupBulk.substring(0, 80),
//         });

//         // ✅ CRITICAL: Preserve original formatting while cleaning excess whitespace
//         // Only collapse 3+ consecutive newlines to 2, preserve 1-2 blank lines for readability
//         renderedPlainText = renderedPlainText
//           .replace(/\n\n\n+/g, '\n\n')  // Collapse 3+ newlines to 2 (preserve structure)
//           .replace(/[ \t]+$/gm, '')  // Remove trailing spaces from each line
//           .trim();  // Remove leading/trailing whitespace

//         // 🔧 DIAGNOSTIC: After cleanup
//         const afterCleanupBulk = renderedPlainText;
//         const afterLinesBulk = afterCleanupBulk.split('\n');
//         console.log(`[Email Send Bulk] 🔧 PLAIN TEXT AFTER CLEANUP:`, {
//           totalLength: afterCleanupBulk.length,
//           totalLines: afterLinesBulk.length,
//           blankLines: (afterLinesBulk.filter(line => line.trim().length === 0).length),
//           reduction_chars: (beforeCleanupBulk.length - afterCleanupBulk.length),
//           preview: afterCleanupBulk.substring(0, 80),
//         });

//         // ✅ CRITICAL FIX: Render FROM fields and REPLY-TO with placeholders
//         const renderedFromName = fromName ? placeholderService.render(fromName, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         }) : null;

//         const renderedFromEmail = fromEmail ? placeholderService.render(fromEmail, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         }) : null;

//         const renderedReplyTo = replyTo ? placeholderService.render(replyTo, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         }) : null;

//         // per-recipient attachments: render placeholders and sanitize names
//         let attachmentsForRecipient = [];
//         if (attachments && Array.isArray(attachments)) {
//           attachmentsForRecipient = attachments.map(att => {
//             let filename = placeholderService.render(att.filename || '', recipient, {
//               timezone,
//               sanitize: true,
//               logWarnings: false,
//             });
//             filename = normalizeFilename(filename, att.contentType);
//             return { ...att, filename };
//           });
//         }

//         // Send individual email
//         const result = await sendEmailWithProvider({
//           providerDoc,
//           to: [recipient.email],
//           bcc: [],
//           subject: renderedSubject,
//           body: renderedBody,
//           bodyPlainText: renderedPlainText,
//           replyTo: renderedReplyTo,
//           fromName: renderedFromName,
//           fromEmail: renderedFromEmail,
//           attachments: attachmentsForRecipient,
//         });

//         if (result.success) {
//           successCount++;
//         } else {
//           failureCount++;
//         }

//         results.push({
//           email: recipient.email,
//           success: result.success,
//           error: result.error || null,
//         });

//         // Log each email
//         try {
//           await EmailLog.create({
//             userId,
//             to: [recipient.email],
//             bcc: [],
//             subject: renderedSubject,
//             body: renderedBody,
//             bodyPlainText: renderedPlainText,
//             attachments: attachments.map(a => a.path),
//             replyTo,
//             fromName,
//             provider: providerDoc.provider,
//             status: result.success ? 'Success' : 'Failed',
//             error: result.error || null,
//             sentAt: new Date(),
//           });
//         } catch (logError) {
//           console.error('Failed to log email:', logError);
//         }
//       } catch (error) {
//         failureCount++;
//         results.push({
//           email: recipient.email,
//           success: false,
//           error: error.message,
//         });
//         console.error(`Error sending to ${recipient.email}:`, error.message);
//       }
//     }

//     console.log(`[Bulk Send] Complete: ${successCount} successful, ${failureCount} failed`);

//     // Build response object for bulk send
//     const bulkResponse = {
//       success: failureCount === 0,
//       summary: {
//         total: validRecipients.length,
//         successful: successCount,
//         failed: failureCount,
//       },
//       results,
//     };
//     if (!bulkResponse.success) {
//       bulkResponse.error = `Failed to send to ${failureCount} recipient${failureCount === 1 ? '' : 's'}`;
//     }
//     console.log('[Bulk Send] Responding with result object:', bulkResponse);
//     res.json(bulkResponse);
//   } catch (error) {
//     console.error('Bulk send error:', error);
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // =====================
// // PLACEHOLDER INFO ENDPOINTS
// // =====================

// // Get all available placeholders
// router.get('/placeholders', authenticateToken, requireUser, (req, res) => {
//   try {
//     const placeholders = placeholderService.getPlaceholdersByCategory();
//     res.json({ success: true, placeholders });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Validate template for placeholders
// router.post('/validate-template', authenticateToken, requireUser, (req, res) => {
//   try {
//     const { subject, body } = req.body;

//     const subjectValidation = placeholderService.validateTemplate(subject);
//     const bodyValidation = placeholderService.validateTemplate(body);

//     res.json({
//       success: true,
//       subject: subjectValidation,
//       body: bodyValidation,
//     });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Preview placeholders for a sample recipient
// router.post('/preview-template', authenticateToken, requireUser, (req, res) => {
//   try {
//     const { subject, body, sampleRecipient, timezone = 'UTC', format = 'html' } = req.body;

//     // Use provided sample or create a default one
//     const recipient = sampleRecipient || {
//       name: 'John Doe',
//       firstName: 'John',
//       lastName: 'Doe',
//       email: 'john.doe@example.com',
//       company: 'Example Corp',
//       phone: '+1-555-0123',
//       cellPhone: '+1-555-0123',
//       address: '123 Main Street',
//       city: 'New York',
//       state: 'NY',
//       zipCode: '10001',
//       country: 'USA',
//     };

//     const renderedSubject = placeholderService.render(subject, recipient, {
//       timezone,
//       sanitize: false,
//       logWarnings: false,
//     });

//     let renderedBody = placeholderService.render(body, recipient, {
//       timezone,
//       sanitize: false,
//       logWarnings: false,
//     });

//     res.json({
//       success: true,
//       preview: {
//         subject: renderedSubject,
//         body: renderedBody,
//         sampleRecipient: recipient,
//       },
//     });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Get email logs
// router.get('/logs', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const logs = await EmailLog.find({ userId: req.user._id }).sort({ sentAt: -1 }).limit(100);
//     res.json({ logs });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// // =====================
// // PLACEHOLDER TESTING ENDPOINT
// // =====================
// // Test endpoint to preview all professional placeholders
// router.post('/test-placeholders', authenticateToken, requireUser, (req, res) => {
//   try {
//     const testRecipientEmail = 'john.doe@example.com';
//     const testSubject = 'Subject: {RECIPIENT_NAME} from {FAKE_COMPANY}';
//     const testBody = `
//       <p>Hello {RECIPIENT_NAME},</p>
//       <p>This is a test email sent on {CURRENT_DATE} at {CURRENT_TIME}.</p>
//       <p>Your email: {RECIPIENT_EMAIL}</p>
//       <p>Domain: {RECIPIENT_DOMAIN} ({RECIPIENT_DOMAIN_NAME})</p>
//       <p>Base64 Email: {RECIPIENT_BASE64_EMAIL}</p>
//       <p>Random Number: {RANDOM_NUMBER10}</p>
//       <p>Random String: {RANDOM_STRING}</p>
//       <p>Random MD5: {RANDOM_MD5}</p>
//       <p>Random Path: {RANDOM_PATH}</p>
//       <p>Random Link: {RANDLINK}</p>
//       <p>Company: {FAKE_COMPANY}</p>
//       <p>Company Email: {FAKE_COMPANY_EMAIL}</p>
//       <p>Company Full: {FAKE_COMPANY_EMAIL_AND_FULLNAME}</p>
//     `;

//     // Generate placeholder values
//     const emailLocalPart = testRecipientEmail.split('@')[0];
//     const recipientName = capitalize(emailLocalPart.split('.')[0] || emailLocalPart);
//     const recipientDomain = testRecipientEmail.split('@')[1];
//     const recipientDomainName = capitalize(recipientDomain.split('.')[0]);
//     const currentDate = new Date().toLocaleDateString();
//     const currentTime = new Date().toLocaleTimeString();

//     const placeholderMap = {
//       'RECIPIENT_NAME': recipientName,
//       'RECIPIENT_EMAIL': testRecipientEmail,
//       'RECIPIENT_DOMAIN': recipientDomain,
//       'RECIPIENT_DOMAIN_NAME': recipientDomainName,
//       'RECIPIENT_BASE64_EMAIL': encodeBase64(testRecipientEmail),
//       'CURRENT_DATE': currentDate,
//       'CURRENT_TIME': currentTime,
//       'RANDOM_NUMBER10': generateRandom10DigitNumber(),
//       'RANDOM_STRING': generateRandomString(),
//       'RANDOM_MD5': generateRandomMD5(),
//       'RANDOM_PATH': generateRandomPath(),
//       'RANDLINK': generateRandomLink(),
//       'FAKE_COMPANY': generateFakeCompanyName(),
//       'FAKE_COMPANY_EMAIL': generateFakeCompanyEmail(),
//       'FAKE_COMPANY_EMAIL_AND_FULLNAME': generateFakeCompanyEmailAndFullName(),
//     };

//     // Render placeholders
//     const renderedSubject = replaceBracedPlaceholders(testSubject, placeholderMap);
//     const renderedBody = replaceBracedPlaceholders(testBody, placeholderMap);

//     res.json({
//       success: true,
//       test: {
//         originalSubject: testSubject,
//         renderedSubject,
//         originalBody: testBody,
//         renderedBody,
//         placeholderValues: placeholderMap,
//       },
//     });
//   } catch (error) {
//     console.error('Placeholder test error:', error);
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Clear all email logs for the user
// router.delete('/logs', authenticateToken, requireUser, async (req, res) => {
//   try {
//     await EmailLog.deleteMany({ userId: req.user._id });
//     res.json({ success: true });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// export default router;











// import express from 'express';
// import multer from 'multer';

// /*
//  * CRITICAL EMAIL HTML RENDERING GUIDELINES
//  * --------------------------------------------------
//  * - HTML MUST be sent raw, unescaped, and un-sanitized.
//  *   Avoid any calls to escape(), sanitize(), res.send(html) or
//  *   template engine escaping (e.g. handlebars {{html}}).
//  * - When using a templating system that auto-escapes, use
//  *   triple braces ({{{html}}}) or equivalent to prevent escaping.
//  * - NEVER concatenate HTML strings inline.  Use fixed template
//  *   functions or build complete documents with template literals.
//  * - Ensure <a> tags are not broken (no missing quotes, no
//  *   line breaks inside attributes, no escaped characters).
//  *   A broken <a> tag will cause CSS styles to render as text.
//  * - Always send email as multipart/alternative with separate
//  *   text and html parts; do not embed HTML inside the text field.
//  * - Log final HTML before sending to detect any corruption early.
//  *
//  * Failure to follow these rules will result in rendering bugs where
//  * CSS appears as visible text and buttons are malformed in inboxes.
//  */

// import { authenticateToken, requireUser } from '../middleware/auth.js';
// import EmailProvider from '../models/EmailProvider.js';
// import EmailLog from '../models/EmailLog.js';
// import { sendEmailWithProvider, decodeHtmlEntities } from '../utils/emailSenders.js';
// // HTML-to-plain-text conversion is no longer performed by the backend.
// // import { htmlToPlainText } from '../utils/htmlSanitizer.js';
// import { generateProfessionalEmailTemplate, validateEmailHtml, extractBodyContent } from '../utils/emailTemplates.js';
// // The following imports were required when we were performing CSS inlining
// // and HTML sanitization.  The requirements have changed: we now pass the
// // sender-provided HTML through untouched, exactly the same way the standalone
// // sender script does.  All processing/inlining logic has been removed, so
// // these modules are no longer used.
// // validation helper was previously imported but is no longer required
// // since we no longer mutate or inspect HTML.  The sender is expected
// // to provide valid email-ready HTML.

// // NOTE: cssInliner and emailCssProcessor imports were intentionally dropped.
// import placeholderService from '../services/placeholderService.js';
// import path from 'path';
// import fs from 'fs';
// import cloudinary from 'cloudinary';
// import crypto from 'crypto';

// const router = express.Router();

// // Configure Cloudinary from env
// cloudinary.v2.config({
//   cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
//   api_key: process.env.CLOUDINARY_API_KEY,
//   api_secret: process.env.CLOUDINARY_API_SECRET,
// });

// // =====================
// // PROFESSIONAL PLACEHOLDER SYSTEM (like high-volume senders)
// // =====================
// // Supports placeholders like {RECIPIENT_NAME}, {RECIPIENT_EMAIL}, etc.
// // All placeholders are replaced using simple regex substitution

// function capitalize(str) {
//   if (str && typeof str === 'string') {
//     return str.charAt(0).toUpperCase() + str.slice(1);
//   }
//   return str;
// }

// // =====================
// // PLACEHOLDER VALUE GENERATORS
// // =====================

// // Generate random 10-digit number
// function generateRandom10DigitNumber() {
//   return Math.floor(1000000000 + Math.random() * 9000000000).toString();
// }

// // Normalize filenames to avoid invalid extensions (Resend rejects ".com" etc)
// function normalizeFilename(name, contentType) {
//   if (!name) return name;
//   let clean = name.replace(/[\/]/g, '_').replace(/\s+/g, '_');
//   // remove characters that may cause provider errors
//   clean = clean.replace(/@/g, '_');
//   // strip problematic trailing tokens from raw curly placeholders
//   clean = clean.replace(/\.com$/i, '').replace(/\.net$/i, '');
//   const mapping = {
//     'application/pdf': 'pdf',
//     'image/jpeg': 'jpg',
//     'image/png': 'png',
//     'image/gif': 'gif',
//     'application/msword': 'doc',
//     'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
//   };
//   const ext = mapping[contentType];
//   if (ext) {
//     // if the cleaned name doesn’t already end in the correct extension, append it
//     if (!clean.toLowerCase().endsWith('.' + ext)) {
//       clean = clean + '.' + ext;
//     }
//   }
//   // trim any trailing period left behind
//   clean = clean.replace(/\.$/, '');
//   return clean;
// }

// // Generate random string (7-10 chars, alphanumeric)
// function generateRandomString() {
//   const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
//   const len = 7 + Math.floor(Math.random() * 4);
//   let result = '';
//   for (let i = 0; i < len; i++) {
//     result += chars.charAt(Math.floor(Math.random() * chars.length));
//   }
//   return result;
// }

// // Generate random MD5 hash
// function generateRandomMD5() {
//   return crypto.createHash('md5').update(Math.random().toString()).digest('hex');
// }

// // Generate random path
// function generateRandomPath() {
//   const segments = ['user', 'data', 'files', 'documents', 'assets', 'media', 'uploads'];
//   const randomSegments = [];
//   const length = 2 + Math.floor(Math.random() * 3);
//   for (let i = 0; i < length; i++) {
//     randomSegments.push(segments[Math.floor(Math.random() * segments.length)] + Math.floor(Math.random() * 1000));
//   }
//   return '/' + randomSegments.join('/');
// }

// // Generate random tracking link
// function generateRandomLink() {
//   const baseUrl = 'https://example.com/track';
//   const trackId = Math.random().toString(36).substring(2, 8) + Math.random().toString(36).substring(2, 8);
//   return `${baseUrl}/${trackId}`;
// }

// // Generate fake company name
// function generateFakeCompanyName() {
//   const prefixes = ['Tech', 'Data', 'Digital', 'Smart', 'Cloud', 'Web', 'Cyber', 'Next', 'Prime', 'Ultra', 'Pro', 'Mega', 'Elite'];
//   const suffixes = ['Nova', 'Solutions', 'Systems', 'Labs', 'Hub', 'Works', 'Wave', 'Stream', 'Tech', 'Sync', 'Flow', 'Link', 'Direct'];
//   const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
//   const suffix = suffixes[Math.floor(Math.random() * suffixes.length)];
//   return `${prefix}${suffix}`;
// }

// // Generate fake company email
// function generateFakeCompanyEmail() {
//   const companyName = generateFakeCompanyName();
//   const domains = ['com', 'net', 'io', 'co', 'org', 'us'];
//   const domain = domains[Math.floor(Math.random() * domains.length)];
//   return `contact@${companyName.toLowerCase()}.${domain}`;
// }

// // Generate fake company full info
// function generateFakeCompanyEmailAndFullName() {
//   const firstNames = ['John', 'Jane', 'Michael', 'Sarah', 'James', 'Emily', 'David', 'Lisa', 'Robert', 'Jennifer'];
//   const lastNames = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez'];
//   const firstName = firstNames[Math.floor(Math.random() * firstNames.length)];
//   const lastName = lastNames[Math.floor(Math.random() * lastNames.length)];
//   const email = generateFakeCompanyEmail();
//   return `${firstName} ${lastName} <${email}>`;
// }

// // Encode email in Base64
// function encodeBase64(str) {
//   return Buffer.from(str).toString('base64');
// }

// function replaceBracedPlaceholders(content, placeholders) {
//   if (!content || typeof content !== 'string') return content;
//   let replacedContent = content;
//   for (const [placeholder, value] of Object.entries(placeholders)) {
//     const regex = new RegExp(`{${placeholder}}`, 'g');
//     replacedContent = replacedContent.replace(regex, String(value || ''));
//   }
//   return replacedContent;
// }

// // Multer setup for attachments
// const upload = multer({ dest: 'uploads/email_attachments/' });


// // Helper function to inject image into HTML body
// function injectImageIntoHtml(htmlContent, bodyImageData, placeholders = {}) {
//   if (!bodyImageData) return htmlContent;

//   try {
//     const imageObj = typeof bodyImageData === 'string' ? JSON.parse(bodyImageData) : bodyImageData;
//     let src = imageObj.url || imageObj.base64 || imageObj.src;
//     let link = imageObj.link;

//     if (!src) return htmlContent;

//     // Replace any braced placeholders in src and link using the provided placeholders map
//     try {
//       if (typeof src === 'string' && Object.keys(placeholders || {}).length > 0) {
//         src = replaceBracedPlaceholders(src, placeholders);
//       }
//     } catch (e) {
//       console.warn('[Email Send] Failed to replace placeholders in image src:', e.message);
//     }

//     try {
//       if (typeof link === 'string' && Object.keys(placeholders || {}).length > 0) {
//         link = replaceBracedPlaceholders(link, placeholders);
//       }
//     } catch (e) {
//       console.warn('[Email Send] Failed to replace placeholders in image link:', e.message);
//     }

//     // Create image HTML with optional link wrapping
//     let imageHtml = `<img src="${src}" alt="Email image" style="max-width: 100%; height: auto; display: block; margin: 1em auto;" />`;

//     if (link) {
//       imageHtml = `<a href="${link}" style="text-decoration: none;"><div>${imageHtml}</div></a>`;
//     }

//     // Inject image: if htmlContent is empty, just return the image; otherwise append with spacing
//     if (!htmlContent || htmlContent.trim().length === 0) {
//       return imageHtml;
//     }
//     return `${htmlContent}\n<br />\n${imageHtml}`;
//   } catch (e) {
//     console.warn('[Email Send] Failed to parse bodyImage:', e.message);
//     return htmlContent;
//   }
// }

// // **HTML HELPER FUNCTIONS REMOVED**
// // The previous implementation contained several helper routines that
// // manipulated or validated HTML (`extractQuillContent`,
// // `validateAndCleanHtmlForEmail`, `ensureHtmlStructure`, `applyBodyStyling`).
// // These were used to try to make the HTML safe for email clients, wrap
// // partial fragments, strip Quill wrappers, etc.  Per the latest requirement
// // the backend no longer touches or inspects HTML; whatever string is sent by
// // the client is forwarded directly to the email provider.  To avoid accidental
// // invocation we have removed all of that code from this file.

// // If you need a reference to the old logic it is available in the git
// // history or documentation files; do not reintroduce any HTML processing
// // unless there is a compelling new requirement.

// // ensureHtmlStructure logic removed – HTML handling is now completely delegated
// // to the sender.  Content is forwarded exactly as provided without any
// // wrapping, validation, or templating.  The old implementation lived here but
// // has been deleted to avoid confusion.

// // applyBodyStyling removed: HTML is passed through without any additional spacing or alignment wrappers.
// // Save or update email provider settings
// router.post('/settings', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const { provider, smtp, aws, resend, fromEmail } = req.body;
//     const userId = req.user._id;
//     let doc = await EmailProvider.findOne({ userId });
//     if (!doc) doc = new EmailProvider({ userId });
//     doc.provider = provider;
//     doc.smtp = smtp || {};
//     doc.aws = aws || {};
//     doc.resend = resend || {};
//     doc.fromEmail = fromEmail || '';
//     doc.updatedAt = new Date();
//     await doc.save();
//     res.json({ success: true });
//   } catch (error) {
//     res.status(500).json({ success: false, message: error.message });
//   }
// });

// // Get current email provider settings
// router.get('/settings', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const doc = await EmailProvider.findOne({ userId: req.user._id });
//     if (!doc) {
//       res.json({ settings: null });
//       return;
//     }
//     // Transform nested structure to flat structure for frontend
//     const settings = {
//       provider: doc.provider || 'smtp',
//       smtpHost: doc.smtp?.host || '',
//       smtpPort: doc.smtp?.port || '',
//       smtpUser: doc.smtp?.username || '',
//       smtpPass: doc.smtp?.password || '',
//       smtpEncryption: doc.smtp?.encryption || 'ssl',
//       awsAccessKeyId: doc.aws?.username || '',
//       awsSecretAccessKey: doc.aws?.password || '',
//       awsRegion: doc.aws?.region || '',
//       resendApiKey: doc.resend?.apiKey || '',
//       fromEmail: doc.fromEmail || '',
//     };
//     res.json({ settings });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// // =====================
// // SEND EMAIL - PROFESSIONAL PLACEHOLDER SYSTEM
// // =====================
// // Uses braced placeholders like {RECIPIENT_NAME}, {RECIPIENT_EMAIL}, etc.
// // Works exactly like professional mass email senders
// router.post('/send', authenticateToken, requireUser, upload.array('attachments'), async (req, res) => {
//   try {
//     const userId = req.user._id;
//     const { to, bcc, subject, body, bodyPlainText, replyTo, fromName, fromEmail, bodyImage, ctaText, ctaLink, htmlAlignment, htmlMarginTop, htmlMarginBottom } = req.body;
//     const timezone = req.body.timezone || 'UTC';
//     const files = req.files || [];
    
//     console.log('\n\n⚠️⚠️⚠️ [Email Send] CRITICAL EXTRACTION CHECK ⚠️⚠️⚠️');
//     console.log('bodyPlainText extracted:', bodyPlainText);
//     console.log('bodyPlainText type:', typeof bodyPlainText);
//     console.log('bodyPlainText length:', bodyPlainText?.length || 0);
//     console.log('Direct req.body.bodyPlainText:', req.body.bodyPlainText);
//     console.log('All request body keys:', Object.keys(req.body));
//     console.log('⚠️⚠️⚠️ END CRITICAL CHECK ⚠️⚠️⚠️\n');
    
//     // Validate required fields
//     console.log('[Email Send] Required fields check:', { hasSubject: !!subject });
//     if (!subject) {
//       console.error('[Email Send] Validation failed: Subject missing');
//       return res.status(400).json({ success: false, error: 'Subject is required' });
//     }
    
//     const hasBody = body && body.trim().length > 0 && body.trim() !== '<p><br></p>';
//     const hasPlainText = bodyPlainText && bodyPlainText.trim().length > 0;
//     const hasCtaLink = ctaLink && ctaLink.trim().length > 0;
//     let hasImage = false;
//     let bodyImageObj = null;
    
//     // Parse bodyImage if provided (may contain base64 or a direct URL/link)
//     if (bodyImage) {
//       try {
//         bodyImageObj = typeof bodyImage === 'string' ? JSON.parse(bodyImage) : bodyImage;
//         // treat either a base64 blob or a url as "image present" for
//         // validation purposes.  the front-end may send only a link when the
//         // user chooses an external image rather than uploading one.
//         hasImage = !!(bodyImageObj && (bodyImageObj.base64 || bodyImageObj.url));
//       } catch (e) {
//         console.warn('[Email Send] Failed to parse bodyImage:', e.message);
//       }
//     }
    
//     console.log('[Email Send] Content validation:', { hasBody, hasPlainText, hasImage, hasCtaLink });
    
//     if (!hasBody && !hasPlainText && !hasImage && !hasCtaLink) {
//       console.error('[Email Send] Validation failed: No content provided', { hasBody, hasPlainText, hasImage, hasCtaLink });
//       return res.status(400).json({ success: false, error: 'Please provide at least one of: email body, plain text, image, or CTA link' });
//     }
    
//     // Get email provider
//     const providerDoc = await EmailProvider.findOne({ userId });
//     if (!providerDoc) {
//       return res.status(400).json({ success: false, error: 'No email provider configured.' });
//     }
    
//     // Upload image to Cloudinary if provided
//     if (bodyImageObj && bodyImageObj.base64 && process.env.CLOUDINARY_CLOUD_NAME) {
//       try {
//         const uploadResult = await cloudinary.v2.uploader.upload(bodyImageObj.base64, {
//           folder: 'email_images',
//           resource_type: 'image',
//         });
//         if (uploadResult && uploadResult.secure_url) {
//           bodyImageObj.url = uploadResult.secure_url;
//           delete bodyImageObj.base64;
//           console.log('[Email Send] Image uploaded to Cloudinary:', bodyImageObj.url);
//         }
//       } catch (e) {
//         console.warn('[Email Send] Cloudinary upload failed:', e.message);
//       }
//     }
//     // log final bodyImageObj for diagnostics (may include url/link)
//     if (bodyImageObj) {
//       console.log('[Email Send] Final bodyImage object:', bodyImageObj);
//     }
    
//     // Parse recipients
//     const toArray = to ? (Array.isArray(to) ? to : to.split(/,|\n/).map(e => e.trim()).filter(Boolean)) : [];
//     const bccArray = bcc ? (Array.isArray(bcc) ? bcc : bcc.split(/,|\n/).map(e => e.trim()).filter(Boolean)) : [];
    
//     console.log('[Email Send] Recipients parsed:', { toCount: toArray.length, bccCount: bccArray.length, toArray, bccArray });
    
//     if (toArray.length === 0 && bccArray.length === 0) {
//       console.error('[Email Send] Validation failed: No recipients', { toArray, bccArray });
//       return res.status(400).json({ success: false, error: 'At least one recipient is required' });
//     }
    
//     // Prepare attachments (from multer `files`)
//     // Safety check: ensure files is an array
//     console.log('[Email Send] 📎 ATTACHMENT PROCESSING - Incoming files:', {
//       filesType: typeof files,
//       filesIsArray: Array.isArray(files),
//       filesLength: files?.length || 0,
//       filesValue: files,
//     });
    
//     let filesArray = [];
//     try {
//       filesArray = Array.isArray(files) ? files : (files ? [files] : []);
//       console.log('[Email Send] 📎 Files converted to array successfully:', filesArray.length, 'file(s)');
//     } catch (fileError) {
//       console.error('[Email Send] 📎 ERROR converting files to array:', {
//         message: fileError.message,
//         filesType: typeof files,
//       });
//       filesArray = [];
//     }
    
//     let attachments = [];
//     try {
//       attachments = filesArray.map(file => ({
//         filename: file.originalname,
//         path: file.path,
//         contentType: file.mimetype,
//       }));
//       console.log('[Email Send] 📎 Attachments mapped successfully:', attachments.map(a => ({ filename: a.filename, path: a.path, contentType: a.contentType })));
//     } catch (mapError) {
//       console.error('[Email Send] 📎 ERROR mapping attachment files:', {
//         message: mapError.message,
//         filesArrayLength: filesArray.length,
//         filesArraySample: filesArray.slice(0, 1),
//       });
//       attachments = [];
//     }
    
//     console.log('[Email Send] 📎 FINAL ATTACHMENT RESULT:', {
//       totalAttachments: attachments.length,
//       attachmentDetails: attachments.map(a => ({ filename: a.filename, path: a.path, contentType: a.contentType })),
//     });

//     // Process each recipient with professional placeholder system
//     let successCount = 0;
//     let failureCount = 0;
//     const results = [];
    
//     // Combine all recipients
//     const allRecipients = [
//       ...toArray.map(email => ({ email, isTo: true })),
//       ...bccArray.map(email => ({ email, isTo: false }))
//     ];
    
//     for (const recipientData of allRecipients) {
//       try {
//         const recipientEmail = recipientData.email;
//         const isTo = recipientData.isTo;
        
//         // Extract recipient info from email
//         const emailLocalPart = recipientEmail.split('@')[0];
//         const recipientName = capitalize(emailLocalPart.split('.')[0] || emailLocalPart);
//         const recipientDomain = recipientEmail.split('@')[1];
//         const recipientDomainName = capitalize(recipientDomain.split('.')[0]);
        
//         // Get current date/time
//         const currentDate = new Date().toLocaleDateString();
//         const currentTime = new Date().toLocaleTimeString();
        
//         // Build braced placeholder map (professional sender style)
//         // Includes ALL professional system placeholders
//         const placeholderMap = {
//           'RECIPIENT_NAME': recipientName,
//           'RECIPIENT_EMAIL': recipientEmail,
//           'RECIPIENT_DOMAIN': recipientDomain,
//           'RECIPIENT_DOMAIN_NAME': recipientDomainName,
//           'RECIPIENT_BASE64_EMAIL': encodeBase64(recipientEmail),
//           'CURRENT_DATE': currentDate,
//           'CURRENT_TIME': currentTime,
//           'RANDOM_NUMBER10': generateRandom10DigitNumber(),
//           'RANDOM_STRING': generateRandomString(),
//           'RANDOM_MD5': generateRandomMD5(),
//           'RANDOM_PATH': generateRandomPath(),
//           'RANDLINK': generateRandomLink(),
//           'FAKE_COMPANY': generateFakeCompanyName(),
//           'FAKE_COMPANY_EMAIL': generateFakeCompanyEmail(),
//           'FAKE_COMPANY_EMAIL_AND_FULLNAME': generateFakeCompanyEmailAndFullName(),
//         };
        
//         // Replace braced placeholders in subject and body
//         let renderedSubject = replaceBracedPlaceholders(subject, placeholderMap);
//         let renderedBody = replaceBracedPlaceholders(body || '', placeholderMap);
//         // 🔧 If any placeholders produced escaped HTML (e.g. &lt; &gt;), decode them now
//         if (typeof renderedBody === 'string') {
//           const beforeDecode = renderedBody;
//           renderedBody = decodeHtmlEntities(renderedBody);
//           if (beforeDecode !== renderedBody) {
//             console.log('[Email Send] 🔧 decoded placeholders in HTML body (escaped entities removed)');
//           }
//         }
//         // 📌 INJECT BODY IMAGE IF PRESENT (and after placeholders so link can use them)
//         if (bodyImageObj) {
//           renderedBody = injectImageIntoHtml(renderedBody, bodyImageObj, placeholderMap);
//           console.log('[Email Send] Body image injected into HTML for recipient', recipientEmail);
//         }

//         let renderedPlainText = bodyPlainText ? replaceBracedPlaceholders(bodyPlainText, placeholderMap) : null;
//         // if there is no plain text but we have an image URL or link, provide a simple fallback
//         if (!renderedPlainText && bodyImageObj) {
//           const textParts = [];
//           if (bodyImageObj.url) textParts.push(`Image: ${bodyImageObj.url}`);
//           if (bodyImageObj.link) textParts.push(`Link: ${bodyImageObj.link}`);
//           renderedPlainText = textParts.join(' ');
//         }
//         let renderedCtaText = ctaText ? replaceBracedPlaceholders(ctaText, placeholderMap) : null;
//         let renderedCtaLink = ctaLink ? replaceBracedPlaceholders(ctaLink, placeholderMap) : null;
//         // ✅ CRITICAL Fix: Replace placeholders in FROM fields and REPLY-TO
//         let renderedFromName = fromName ? replaceBracedPlaceholders(fromName, placeholderMap) : null;
//         let renderedFromEmail = fromEmail ? replaceBracedPlaceholders(fromEmail, placeholderMap) : null;
//         let renderedReplyTo = replyTo ? replaceBracedPlaceholders(replyTo, placeholderMap) : null;
        
//         console.log(`[Email Send] Rendering for ${recipientEmail}: subject="${renderedSubject.substring(0, 50)}..."`);
//         console.log(`[Email Send] Rendered CTA for ${recipientEmail}:`, { 
//           ctaText: renderedCtaText || 'none', 
//           ctaLink: renderedCtaLink || 'none' 
//         });
//         console.log(`[Email Send] Rendered Plain Text for ${recipientEmail}:`, {
//           length: renderedPlainText?.length || 0,
//           preview: renderedPlainText?.substring(0, 100) || 'AUTO-GENERATED FROM HTML'
//         });
//         console.log(`[Email Send] Rendered FROM fields for ${recipientEmail}:`, { 
//           fromName: renderedFromName || 'NOT SET', 
//           fromEmail: renderedFromEmail || 'NOT SET',
//           replyTo: renderedReplyTo || 'NOT SET'
//         });
        
//         // Image injection is disabled – we no longer modify the HTML at all.
//         // renderedBody = injectImageIntoHtml(renderedBody, bodyImageObj, placeholderMap);
        
//         // Wrap the sender-provided HTML in a professional email template structure.
//         // This ensures proper DOCTYPE, meta tags, charset, and outer container
//         // for consistent rendering across all email clients (Gmail, Outlook, etc.).
//         // The user's HTML content becomes the inner 'content' of the template.
        
//         // 🔍 DIAGNOSTIC: Before template wrapping (decode entities to check real content)
//         const decodedBefore = decodeHtmlEntities(renderedBody || '');
//         console.log(`[Email Send] 🔍 HTML BEFORE TEMPLATE WRAPPING for ${recipientEmail}:`, {
//           length: decodedBefore.length,
//           hasDoctype: decodedBefore.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasTableTag: decodedBefore.includes('<table') ? 'YES' : 'NO',
//           hasStyleAttr: decodedBefore.includes('style=') ? 'YES' : 'NO',
//           hasEscapedHtml: (decodedBefore.includes('&lt;') || decodedBefore.includes('&gt;')) ? 'YES - STILL ESCAPED' : 'NO',
//           lineCount: decodedBefore.split('\n').length || 0,
//           preview_first200: decodedBefore.substring(0, 200) || 'EMPTY',
//           preview_last200: decodedBefore.substring(Math.max(0, decodedBefore.length - 200)) || 'EMPTY',
//         });
        
//         // ✅ CRITICAL FIX: If the HTML is already a complete document (has DOCTYPE, html, body tags),
//         // send it as-is without ANY wrapping. The wrapper was causing the original HTML
//         // to be corrupted by being wrapped inside paragraphs.
//         const isCompleteDocument = decodedBefore.includes('<!DOCTYPE') && 
//                                     decodedBefore.includes('<html') && 
//                                     decodedBefore.includes('<body');
        
//         if (isCompleteDocument) {
//           console.log('[Email Send] ✅ Complete HTML document detected - sending as-is WITHOUT wrapper');
//           // Use the decoded version directly, no template wrapping
//           renderedBody = decodedBefore;
//         } else {
//           // For fragments, apply the template wrapper
//             console.log('[Email Send] HTML fragment detected - wrapping in professional email template');
//             // If the fragment accidentally contains a full document, extract only the inner body
//             let contentToWrap = renderedBody;
//             if (/<!DOCTYPE/i.test(renderedBody) || /<html/i.test(renderedBody)) {
//               contentToWrap = extractBodyContent(renderedBody);
//               console.log('[Email Send] 🔧 Extracted inner <body> for wrapping to avoid nested documents');
//             }
//             const templateWrappedHtml = generateProfessionalEmailTemplate(contentToWrap);
//             // Decode after wrapping as well in case the user HTML contained escaped segments
//             let decodedWrapped = decodeHtmlEntities(templateWrappedHtml);
//             if (decodedWrapped !== templateWrappedHtml) {
//               console.log('[Email Send] 🔧 decoded escaped entities introduced during wrapping');
//             }
//             renderedBody = decodedWrapped;
//         }
        
//         // 🔍 DIAGNOSTIC: After template processing
//         const decodedAfter = decodeHtmlEntities(renderedBody || '');
//         console.log(`[Email Send] 🔍 HTML FINAL for ${recipientEmail}:`, {
//           length: decodedAfter.length,
//           hasDoctype: decodedAfter.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasNestedTables: (decodedAfter.match(/<table/g) || []).length,
//           hasStyleAttr: decodedAfter.includes('style=') ? 'YES' : 'NO',
//           hasEscapedHtml: (decodedAfter.includes('&lt;') || decodedAfter.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
//           lineCount: decodedAfter.split('\n').length || 0,
//           preview_first200: decodedAfter.substring(0, 200) || 'EMPTY',
//           preview_last200: decodedAfter.substring(Math.max(0, decodedAfter.length - 200)) || 'EMPTY',
//         });

//         // Auto-generate plain text if not provided (disabled)
//         // if (!renderedPlainText) {
//         //   renderedPlainText = htmlToPlainText(renderedBody);
//         // }

//         // 🔧 DIAGNOSTIC: Before plain text cleanup in routes
//         const beforeCleanupRoute = renderedPlainText;
//         const beforeLinesRoute = beforeCleanupRoute.split('\n');
//         const blankLineCountRoute = beforeLinesRoute.filter(line => line.trim().length === 0).length;
//         console.log(`[Email Send] 🔧 PLAIN TEXT BEFORE CLEANUP:`, {
//           totalLength: beforeCleanupRoute.length,
//           totalLines: beforeLinesRoute.length,
//           blankLines: blankLineCountRoute,
//           consec_newlines: (beforeCleanupRoute.match(/\n\n+/g) || []).length,
//           preview: beforeCleanupRoute.substring(0, 80),
//         });
        
//         // ✅ CRITICAL: Preserve original formatting while cleaning excess whitespace
//         // Only collapse 3+ consecutive newlines to 2, preserve 1-2 blank lines for readability
//         renderedPlainText = renderedPlainText
//           .replace(/\n\n\n+/g, '\n\n')  // Collapse 3+ newlines to 2 (preserve structure)
//           .replace(/[ \t]+$/gm, '')  // Remove trailing spaces from each line
//           .trim();  // Remove leading/trailing whitespace
        
//         // 🔧 DIAGNOSTIC: After cleanup
//         const afterCleanupRoute = renderedPlainText;
//         const afterLinesRoute = afterCleanupRoute.split('\n');
//         console.log(`[Email Send] 🔧 PLAIN TEXT AFTER CLEANUP:`, {
//           totalLength: afterCleanupRoute.length,
//           totalLines: afterLinesRoute.length,
//           blankLines: (afterLinesRoute.filter(line => line.trim().length === 0).length),
//           reduction_chars: (beforeCleanupRoute.length - afterCleanupRoute.length),
//           preview: afterCleanupRoute.substring(0, 80),
//         });
        
//         // Send email
//         const recipientList = isTo ? [recipientEmail] : [];
//         const bccList = isTo ? [] : [recipientEmail];
        
//         console.log(`[Email Send] ⚠️  CRITICAL CHECK before sendEmailWithProvider - Recipient: ${recipientEmail}`, {
//           bodyPlainTextOriginal: bodyPlainText?.substring(0, 100) || 'ORIGINAL NOT PROVIDED',
//           renderedPlainTextPreview: renderedPlainText?.substring(0, 100) || 'NOT SET/EMPTY',
//           renderedPlainTextLength: renderedPlainText?.length || 0,
//           bodyHTMLLength: renderedBody?.length || 0,
//           htmlDocHasProperStructure: renderedBody?.includes('<!DOCTYPE') && renderedBody?.includes('</html>') ? 'YES' : 'NO',
//           ctaTextValue: renderedCtaText || 'NOT SET',
//           ctaLinkValue: renderedCtaLink || 'NOT SET',
//         });
        
//         // helper: ensure attachment name has safe/expected extension and no illegal characters
//         const normalizeFilename = (name, contentType) => {
//           if (!name) return name;
//           // strip path characters and collapse spaces
//           let clean = name.replace(/[\/]/g, '_').replace(/\s+/g, '_');
//           // remove characters that may cause provider errors
//           clean = clean.replace(/@/g, '_');
//           // strip trailing .com/.net tokens that might have remained
//           clean = clean.replace(/\.com$/i, '').replace(/\.net$/i, '');
//           const mapping = {
//             'application/pdf': 'pdf',
//             'image/jpeg': 'jpg',
//             'image/png': 'png',
//             'image/gif': 'gif',
//             'application/msword': 'doc',
//             'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
//           };
//           const ext = mapping[contentType];
//           if (ext) {
//             if (!clean.toLowerCase().endsWith('.' + ext)) {
//               clean = clean + '.' + ext;
//             }
//           }
//           // trim trailing dot
//           clean = clean.replace(/\.$/, '');
//           return clean;
//         };

//         // replace placeholders in attachment filenames for this recipient
//         let attachmentsForRecipient = [];
//         if (attachments && Array.isArray(attachments)) {
//           attachmentsForRecipient = attachments.map(att => {
//             let newName = replaceBracedPlaceholders(att.filename || '', placeholderMap);
//             newName = normalizeFilename(newName, att.contentType);
//             return { ...att, filename: newName };
//           });
//         }

//         const result = await sendEmailWithProvider({
//           providerDoc,
//           to: recipientList,
//           bcc: bccList,
//           subject: renderedSubject,
//           body: renderedBody,
//           bodyPlainText: renderedPlainText,
//           ctaText: renderedCtaText,
//           ctaLink: renderedCtaLink,
//           replyTo: renderedReplyTo,
//           fromName: renderedFromName,
//           fromEmail: renderedFromEmail,
//           attachments: attachmentsForRecipient,
//         });
//         if (result.success) {
//           successCount++;
//         } else {
//           failureCount++;
//           console.error('[Email Send] Provider reported failure for', recipientEmail, 'error:', result.error);
//         }
        
//         results.push({
//           email: recipientEmail,
//           success: result.success,
//           error: result.error || null,
//         });
        
//         // Log email
//         try {
//           await EmailLog.create({
//             userId,
//             to: recipientList,
//             bcc: bccList,
//             subject: renderedSubject,
//             body: renderedBody,
//             bodyPlainText: renderedPlainText,
//             ctaText: renderedCtaText,
//             ctaLink: renderedCtaLink,
//             attachments: attachments.map(a => a.path),
//             replyTo,
//             fromName,
//             provider: providerDoc.provider,
//             status: result.success ? 'Success' : 'Failed',
//             error: result.error || null,
//             sentAt: new Date(),
//           });
//         } catch (logError) {
//           console.error('Failed to log email:', logError);
//         }
//       } catch (error) {
//         failureCount++;
//         results.push({
//           email: recipientData.email,
//           success: false,
//           error: error.message,
//         });
//         console.error(`Error sending to ${recipientData.email}:`, error.message);
//       }
//     }
    
//     console.log(`[Email Send] Complete: ${successCount} successful, ${failureCount} failed`);
    
//     // Build response object with error message for partial failures
//     const responseObj = {
//       success: failureCount === 0,
//       summary: {
//         total: allRecipients.length,
//         successful: successCount,
//         failed: failureCount,
//       },
//       results,
//     };
//     if (!responseObj.success) {
//       responseObj.error = `Failed to send to ${failureCount} recipient${failureCount === 1 ? '' : 's'}`;
//     }
//     console.log('[Email Send] Responding with result object:', responseObj);
//     res.json(responseObj);

//     // === CLEANUP: remove uploaded attachment files now that email(s) have been sent ===
//     attachments.forEach(att => {
//       fs.unlink(att.path, (err) => {
//         if (err) console.warn('[Email Send] Failed to delete attachment file', att.path, err.message);
//       });
//     });
//   } catch (error) {
//     console.error('[Email Send] Unhandled error:', {
//       message: error.message,
//       stack: error.stack,
//       statusCode: error.statusCode || 500
//     });
//     res.status(error.statusCode || 500).json({ success: false, error: error.message });
//   }
// });

// // =====================
// // BULK SEND WITH PLACEHOLDERS (Merge Tags)
// // =====================
// // Endpoint: POST /api/email/send-bulk
// // Sends personalized emails with placeholder replacement
// // 
// // Request body:
// // {
// //   "subject": "Hello [FirstName]",
// //   "body": "<p>Hi [FirstName], your email is [Email]</p>",
// //   "recipients": [
// //     { "email": "john@example.com", "firstName": "John", "lastName": "Doe" },
// //     { "email": "jane@example.com", "firstName": "Jane", "lastName": "Smith" }
// //   ],
// //   "format": "html",
// //   "timezone": "UTC"
// // }
// router.post('/send-bulk', authenticateToken, requireUser, upload.array('attachments'), async (req, res) => {
//   try {
//     const userId = req.user._id;
//     const { subject, body, bodyPlainText, recipients, replyTo, fromName, fromEmail, timezone = 'UTC' } = req.body;
//     const files = req.files || [];

//     // Validate required fields
//     if (!subject || !body) {
//       return res.status(400).json({ success: false, error: 'Subject and HTML body are required' });
//     }

//     if (!Array.isArray(recipients) || recipients.length === 0) {
//       return res.status(400).json({ success: false, error: 'At least one recipient is required' });
//     }

//     // Validate recipient data
//     const validRecipients = recipients.filter(r => r && r.email);
//     if (validRecipients.length === 0) {
//       return res.status(400).json({ success: false, error: 'Recipients must have email addresses' });
//     }

//     console.log(`[Bulk Send] Processing ${validRecipients.length} recipients with placeholders`);

//     // Get email provider
//     const providerDoc = await EmailProvider.findOne({ userId });
//     if (!providerDoc) {
//       return res.status(400).json({ success: false, error: 'No email provider configured.' });
//     }

//     // Validate provider configuration
//     if (providerDoc.provider === 'smtp' && (!providerDoc.smtp?.host || !providerDoc.smtp?.username)) {
//       return res.status(400).json({ success: false, error: 'SMTP provider not fully configured' });
//     }
//     if (providerDoc.provider === 'aws' && (!providerDoc.aws?.username || !providerDoc.aws?.password)) {
//       return res.status(400).json({ success: false, error: 'AWS provider not fully configured' });
//     }
//     if (providerDoc.provider === 'resend' && !providerDoc.resend?.apiKey) {
//       return res.status(400).json({ success: false, error: 'Resend API key not configured' });
//     }

//     // Prepare attachments (BULK SEND)
//     // Safety check: ensure files is an array
//     console.log('[Bulk Send] 📎 ATTACHMENT PROCESSING - Incoming files:', {
//       filesType: typeof files,
//       filesIsArray: Array.isArray(files),
//       filesLength: files?.length || 0,
//     });
    
//     let filesArray = [];
//     try {
//       filesArray = Array.isArray(files) ? files : (files ? [files] : []);
//       console.log('[Bulk Send] 📎 Files converted to array successfully:', filesArray.length, 'file(s)');
//     } catch (fileError) {
//       console.error('[Bulk Send] 📎 ERROR converting files to array:', fileError.message);
//       filesArray = [];
//     }
    
//     let attachments = [];
//     try {
//       attachments = filesArray.map(file => ({
//         filename: file.originalname,
//         path: file.path,
//         contentType: file.mimetype,
//       }));
//       console.log('[Bulk Send] 📎 Attachments mapped successfully:', attachments.length);
//     } catch (mapError) {
//       console.error('[Bulk Send] 📎 ERROR mapping attachment files:', mapError.message);
//       attachments = [];
//     }

//     // Process each recipient
//     let successCount = 0;
//     let failureCount = 0;
//     const results = [];

//     for (const recipient of validRecipients) {
//       try {
//         // Render subject and body with placeholders
//         const renderedSubject = placeholderService.render(subject, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         });

//         let renderedBody = placeholderService.render(body, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         });

//         // 🔍 DIAGNOSTIC: Before template wrapping in bulk send
//         console.log(`[Bulk Email Send] 🔍 HTML BEFORE WRAP for ${recipient.email}:`, {
//           length: renderedBody?.length || 0,
//           hasDoctype: renderedBody?.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasEscapedHtml: (renderedBody?.includes('&lt;') || renderedBody?.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
//           preview: renderedBody?.substring(0, 150) || 'EMPTY',
//         });
        
//         // ✅ CRITICAL FIX: If the HTML is already a complete document (has DOCTYPE, html, body tags),
//         // send it as-is WITHOUT ANY wrapping. Complete documents should never be wrapped.
//         const isCompleteDocBulk = renderedBody?.includes('<!DOCTYPE') && 
//                                   renderedBody?.includes('<html') && 
//                                   renderedBody?.includes('<body');
        
//         if (isCompleteDocBulk) {
//           console.log('[Bulk Email Send] ✅ Complete HTML document detected - sending as-is WITHOUT wrapper');
//           // Use as-is, no template wrapping
//         } else {
//           console.log('[Bulk Email Send] HTML fragment detected - wrapping in professional email template');
//           // If the fragment accidentally contains a full document, extract only the inner body
//           let contentToWrapBulk = renderedBody;
//           if (/<!DOCTYPE/i.test(renderedBody) || /<html/i.test(renderedBody)) {
//             contentToWrapBulk = extractBodyContent(renderedBody);
//             console.log('[Bulk Email Send] 🔧 Extracted inner <body> for wrapping to avoid nested documents');
//           }
//           const templateWrappedHtml = generateProfessionalEmailTemplate(contentToWrapBulk);
//           renderedBody = templateWrappedHtml;
//         }
        
//         // 🔍 DIAGNOSTIC: After template wrapping (or skipped) in bulk send
//         console.log(`[Bulk Email Send] 🔍 HTML FINAL for ${recipient.email}:`, {
//           length: renderedBody?.length || 0,
//           hasDoctype: renderedBody?.includes('<!DOCTYPE') ? 'YES' : 'NO',
//           hasEscapedHtml: (renderedBody?.includes('&lt;') || renderedBody?.includes('&gt;')) ? 'YES - CORRUPTED' : 'NO',
//           preview: renderedBody?.substring(0, 150) || 'EMPTY',
//         });

//         let renderedPlainText = null;
//         if (bodyPlainText) {
//           renderedPlainText = placeholderService.render(bodyPlainText, recipient, {
//             timezone,
//             sanitize: true,
//             logWarnings: false,
//           });
//         }

//         // ⚠️ IMPORTANT: Sanitization was removed for email HTML to prevent
//         // accidental escaping or alteration of the raw content.  The system
//         // now sends HTML exactly as provided after previous processing steps.
//         // If this function is called elsewhere the serializer will simply return
//         // the original string without modification (see htmlSanitizer.js).
//         // renderedBody = sanitizeHtmlForEmail(renderedBody);

//         // Auto-generate plain text if not provided (disabled in bulk send)
//         // if (!renderedPlainText) {
//         //   renderedPlainText = htmlToPlainText(renderedBody);
//         // }

//         // 🔧 DIAGNOSTIC: Before cleanup in bulk send
//         const beforeCleanupBulk = renderedPlainText;
//         const beforeLinesBulk = beforeCleanupBulk.split('\n');
//         const blankLineCountBulk = beforeLinesBulk.filter(line => line.trim().length === 0).length;
//         console.log(`[Email Send Bulk] 🔧 PLAIN TEXT BEFORE CLEANUP:`, {
//           totalLength: beforeCleanupBulk.length,
//           totalLines: beforeLinesBulk.length,
//           blankLines: blankLineCountBulk,
//           preview: beforeCleanupBulk.substring(0, 80),
//         });

//         // ✅ CRITICAL: Preserve original formatting while cleaning excess whitespace
//         // Only collapse 3+ consecutive newlines to 2, preserve 1-2 blank lines for readability
//         renderedPlainText = renderedPlainText
//           .replace(/\n\n\n+/g, '\n\n')  // Collapse 3+ newlines to 2 (preserve structure)
//           .replace(/[ \t]+$/gm, '')  // Remove trailing spaces from each line
//           .trim();  // Remove leading/trailing whitespace

//         // 🔧 DIAGNOSTIC: After cleanup
//         const afterCleanupBulk = renderedPlainText;
//         const afterLinesBulk = afterCleanupBulk.split('\n');
//         console.log(`[Email Send Bulk] 🔧 PLAIN TEXT AFTER CLEANUP:`, {
//           totalLength: afterCleanupBulk.length,
//           totalLines: afterLinesBulk.length,
//           blankLines: (afterLinesBulk.filter(line => line.trim().length === 0).length),
//           reduction_chars: (beforeCleanupBulk.length - afterCleanupBulk.length),
//           preview: afterCleanupBulk.substring(0, 80),
//         });

//         // ✅ CRITICAL FIX: Render FROM fields and REPLY-TO with placeholders
//         const renderedFromName = fromName ? placeholderService.render(fromName, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         }) : null;

//         const renderedFromEmail = fromEmail ? placeholderService.render(fromEmail, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         }) : null;

//         const renderedReplyTo = replyTo ? placeholderService.render(replyTo, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         }) : null;

//         // per-recipient attachments: render placeholders and sanitize names
//         let attachmentsForRecipient = [];
//         if (attachments && Array.isArray(attachments)) {
//           attachmentsForRecipient = attachments.map(att => {
//             let filename = placeholderService.render(att.filename || '', recipient, {
//               timezone,
//               sanitize: true,
//               logWarnings: false,
//             });
//             filename = normalizeFilename(filename, att.contentType);
//             return { ...att, filename };
//           });
//         }

//         // Send individual email
//         const result = await sendEmailWithProvider({
//           providerDoc,
//           to: [recipient.email],
//           bcc: [],
//           subject: renderedSubject,
//           body: renderedBody,
//           bodyPlainText: renderedPlainText,
//           replyTo: renderedReplyTo,
//           fromName: renderedFromName,
//           fromEmail: renderedFromEmail,
//           attachments: attachmentsForRecipient,
//         });

//         if (result.success) {
//           successCount++;
//         } else {
//           failureCount++;
//         }

//         results.push({
//           email: recipient.email,
//           success: result.success,
//           error: result.error || null,
//         });

//         // Log each email
//         try {
//           await EmailLog.create({
//             userId,
//             to: [recipient.email],
//             bcc: [],
//             subject: renderedSubject,
//             body: renderedBody,
//             bodyPlainText: renderedPlainText,
//             attachments: attachments.map(a => a.path),
//             replyTo,
//             fromName,
//             provider: providerDoc.provider,
//             status: result.success ? 'Success' : 'Failed',
//             error: result.error || null,
//             sentAt: new Date(),
//           });
//         } catch (logError) {
//           console.error('Failed to log email:', logError);
//         }
//       } catch (error) {
//         failureCount++;
//         results.push({
//           email: recipient.email,
//           success: false,
//           error: error.message,
//         });
//         console.error(`Error sending to ${recipient.email}:`, error.message);
//       }
//     }

//     console.log(`[Bulk Send] Complete: ${successCount} successful, ${failureCount} failed`);

//     // Build response object for bulk send
//     const bulkResponse = {
//       success: failureCount === 0,
//       summary: {
//         total: validRecipients.length,
//         successful: successCount,
//         failed: failureCount,
//       },
//       results,
//     };
//     if (!bulkResponse.success) {
//       bulkResponse.error = `Failed to send to ${failureCount} recipient${failureCount === 1 ? '' : 's'}`;
//     }
//     console.log('[Bulk Send] Responding with result object:', bulkResponse);
//     res.json(bulkResponse);
//   } catch (error) {
//     console.error('Bulk send error:', error);
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // =====================
// // PLACEHOLDER INFO ENDPOINTS
// // =====================

// // Get all available placeholders
// router.get('/placeholders', authenticateToken, requireUser, (req, res) => {
//   try {
//     const placeholders = placeholderService.getPlaceholdersByCategory();
//     res.json({ success: true, placeholders });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Validate template for placeholders
// router.post('/validate-template', authenticateToken, requireUser, (req, res) => {
//   try {
//     const { subject, body } = req.body;

//     const subjectValidation = placeholderService.validateTemplate(subject);
//     const bodyValidation = placeholderService.validateTemplate(body);

//     res.json({
//       success: true,
//       subject: subjectValidation,
//       body: bodyValidation,
//     });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Preview placeholders for a sample recipient
// router.post('/preview-template', authenticateToken, requireUser, (req, res) => {
//   try {
//     const { subject, body, sampleRecipient, timezone = 'UTC', format = 'html' } = req.body;

//     // Use provided sample or create a default one
//     const recipient = sampleRecipient || {
//       name: 'John Doe',
//       firstName: 'John',
//       lastName: 'Doe',
//       email: 'john.doe@example.com',
//       company: 'Example Corp',
//       phone: '+1-555-0123',
//       cellPhone: '+1-555-0123',
//       address: '123 Main Street',
//       city: 'New York',
//       state: 'NY',
//       zipCode: '10001',
//       country: 'USA',
//     };

//     const renderedSubject = placeholderService.render(subject, recipient, {
//       timezone,
//       sanitize: false,
//       logWarnings: false,
//     });

//     let renderedBody = placeholderService.render(body, recipient, {
//       timezone,
//       sanitize: false,
//       logWarnings: false,
//     });

//     res.json({
//       success: true,
//       preview: {
//         subject: renderedSubject,
//         body: renderedBody,
//         sampleRecipient: recipient,
//       },
//     });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Get email logs
// router.get('/logs', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const logs = await EmailLog.find({ userId: req.user._id }).sort({ sentAt: -1 }).limit(100);
//     res.json({ logs });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// // =====================
// // PLACEHOLDER TESTING ENDPOINT
// // =====================
// // Test endpoint to preview all professional placeholders
// router.post('/test-placeholders', authenticateToken, requireUser, (req, res) => {
//   try {
//     const testRecipientEmail = 'john.doe@example.com';
//     const testSubject = 'Subject: {RECIPIENT_NAME} from {FAKE_COMPANY}';
//     const testBody = `
//       <p>Hello {RECIPIENT_NAME},</p>
//       <p>This is a test email sent on {CURRENT_DATE} at {CURRENT_TIME}.</p>
//       <p>Your email: {RECIPIENT_EMAIL}</p>
//       <p>Domain: {RECIPIENT_DOMAIN} ({RECIPIENT_DOMAIN_NAME})</p>
//       <p>Base64 Email: {RECIPIENT_BASE64_EMAIL}</p>
//       <p>Random Number: {RANDOM_NUMBER10}</p>
//       <p>Random String: {RANDOM_STRING}</p>
//       <p>Random MD5: {RANDOM_MD5}</p>
//       <p>Random Path: {RANDOM_PATH}</p>
//       <p>Random Link: {RANDLINK}</p>
//       <p>Company: {FAKE_COMPANY}</p>
//       <p>Company Email: {FAKE_COMPANY_EMAIL}</p>
//       <p>Company Full: {FAKE_COMPANY_EMAIL_AND_FULLNAME}</p>
//     `;

//     // Generate placeholder values
//     const emailLocalPart = testRecipientEmail.split('@')[0];
//     const recipientName = capitalize(emailLocalPart.split('.')[0] || emailLocalPart);
//     const recipientDomain = testRecipientEmail.split('@')[1];
//     const recipientDomainName = capitalize(recipientDomain.split('.')[0]);
//     const currentDate = new Date().toLocaleDateString();
//     const currentTime = new Date().toLocaleTimeString();

//     const placeholderMap = {
//       'RECIPIENT_NAME': recipientName,
//       'RECIPIENT_EMAIL': testRecipientEmail,
//       'RECIPIENT_DOMAIN': recipientDomain,
//       'RECIPIENT_DOMAIN_NAME': recipientDomainName,
//       'RECIPIENT_BASE64_EMAIL': encodeBase64(testRecipientEmail),
//       'CURRENT_DATE': currentDate,
//       'CURRENT_TIME': currentTime,
//       'RANDOM_NUMBER10': generateRandom10DigitNumber(),
//       'RANDOM_STRING': generateRandomString(),
//       'RANDOM_MD5': generateRandomMD5(),
//       'RANDOM_PATH': generateRandomPath(),
//       'RANDLINK': generateRandomLink(),
//       'FAKE_COMPANY': generateFakeCompanyName(),
//       'FAKE_COMPANY_EMAIL': generateFakeCompanyEmail(),
//       'FAKE_COMPANY_EMAIL_AND_FULLNAME': generateFakeCompanyEmailAndFullName(),
//     };

//     // Render placeholders
//     const renderedSubject = replaceBracedPlaceholders(testSubject, placeholderMap);
//     const renderedBody = replaceBracedPlaceholders(testBody, placeholderMap);

//     res.json({
//       success: true,
//       test: {
//         originalSubject: testSubject,
//         renderedSubject,
//         originalBody: testBody,
//         renderedBody,
//         placeholderValues: placeholderMap,
//       },
//     });
//   } catch (error) {
//     console.error('Placeholder test error:', error);
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Clear all email logs for the user
// router.delete('/logs', authenticateToken, requireUser, async (req, res) => {
//   try {
//     await EmailLog.deleteMany({ userId: req.user._id });
//     res.json({ success: true });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// export default router;










// import express from 'express';
// import multer from 'multer';
// import { authenticateToken, requireUser } from '../middleware/auth.js';
// import EmailProvider from '../models/EmailProvider.js';
// import EmailLog from '../models/EmailLog.js';
// import { sendEmailWithProvider } from '../utils/emailSenders.js';
// import { htmlToPlainText } from '../utils/htmlSanitizer.js'; // sanitizeHtmlForEmail is deprecated and should not be used
// import placeholderService from '../services/placeholderService.js';
// import path from 'path';
// import fs from 'fs';
// import cloudinary from 'cloudinary';
// import crypto from 'crypto';

// const router = express.Router();

// // Configure Cloudinary from env
// cloudinary.v2.config({
//   cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
//   api_key: process.env.CLOUDINARY_API_KEY,
//   api_secret: process.env.CLOUDINARY_API_SECRET,
// });

// // =====================
// // PROFESSIONAL PLACEHOLDER SYSTEM (like high-volume senders)
// // =====================
// // Supports placeholders like {RECIPIENT_NAME}, {RECIPIENT_EMAIL}, etc.
// // All placeholders are replaced using simple regex substitution

// function capitalize(str) {
//   if (str && typeof str === 'string') {
//     return str.charAt(0).toUpperCase() + str.slice(1);
//   }
//   return str;
// }

// // =====================
// // PLACEHOLDER VALUE GENERATORS
// // =====================

// // Generate random 10-digit number
// function generateRandom10DigitNumber() {
//   return Math.floor(1000000000 + Math.random() * 9000000000).toString();
// }

// // Generate random string (7-10 chars, alphanumeric)
// function generateRandomString() {
//   const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
//   const len = 7 + Math.floor(Math.random() * 4);
//   let result = '';
//   for (let i = 0; i < len; i++) {
//     result += chars.charAt(Math.floor(Math.random() * chars.length));
//   }
//   return result;
// }

// // Generate random MD5 hash
// function generateRandomMD5() {
//   return crypto.createHash('md5').update(Math.random().toString()).digest('hex');
// }

// // Generate random path
// function generateRandomPath() {
//   const segments = ['user', 'data', 'files', 'documents', 'assets', 'media', 'uploads'];
//   const randomSegments = [];
//   const length = 2 + Math.floor(Math.random() * 3);
//   for (let i = 0; i < length; i++) {
//     randomSegments.push(segments[Math.floor(Math.random() * segments.length)] + Math.floor(Math.random() * 1000));
//   }
//   return '/' + randomSegments.join('/');
// }

// // Generate random tracking link
// function generateRandomLink() {
//   const baseUrl = 'https://example.com/track';
//   const trackId = Math.random().toString(36).substring(2, 8) + Math.random().toString(36).substring(2, 8);
//   return `${baseUrl}/${trackId}`;
// }

// // Generate fake company name
// function generateFakeCompanyName() {
//   const prefixes = ['Tech', 'Data', 'Digital', 'Smart', 'Cloud', 'Web', 'Cyber', 'Next', 'Prime', 'Ultra', 'Pro', 'Mega', 'Elite'];
//   const suffixes = ['Nova', 'Solutions', 'Systems', 'Labs', 'Hub', 'Works', 'Wave', 'Stream', 'Tech', 'Sync', 'Flow', 'Link', 'Direct'];
//   const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
//   const suffix = suffixes[Math.floor(Math.random() * suffixes.length)];
//   return `${prefix}${suffix}`;
// }

// // Generate fake company email
// function generateFakeCompanyEmail() {
//   const companyName = generateFakeCompanyName();
//   const domains = ['com', 'net', 'io', 'co', 'org', 'us'];
//   const domain = domains[Math.floor(Math.random() * domains.length)];
//   return `contact@${companyName.toLowerCase()}.${domain}`;
// }

// // Generate fake company full info
// function generateFakeCompanyEmailAndFullName() {
//   const firstNames = ['John', 'Jane', 'Michael', 'Sarah', 'James', 'Emily', 'David', 'Lisa', 'Robert', 'Jennifer'];
//   const lastNames = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez'];
//   const firstName = firstNames[Math.floor(Math.random() * firstNames.length)];
//   const lastName = lastNames[Math.floor(Math.random() * lastNames.length)];
//   const email = generateFakeCompanyEmail();
//   return `${firstName} ${lastName} <${email}>`;
// }

// // Encode email in Base64
// function encodeBase64(str) {
//   return Buffer.from(str).toString('base64');
// }

// function replaceBracedPlaceholders(content, placeholders) {
//   if (!content || typeof content !== 'string') return content;
//   let replacedContent = content;
//   for (const [placeholder, value] of Object.entries(placeholders)) {
//     const regex = new RegExp(`{${placeholder}}`, 'g');
//     replacedContent = replacedContent.replace(regex, String(value || ''));
//   }
//   return replacedContent;
// }

// // Multer setup for attachments
// const upload = multer({ dest: 'uploads/email_attachments/' });

// // Helper function to inject image into HTML body
// function injectImageIntoHtml(htmlContent, bodyImageData, placeholders = {}) {
//   if (!bodyImageData) return htmlContent;

//   try {
//     const imageObj = typeof bodyImageData === 'string' ? JSON.parse(bodyImageData) : bodyImageData;
//     let src = imageObj.url || imageObj.base64 || imageObj.src;
//     let link = imageObj.link;

//     if (!src) return htmlContent;

//     // Replace any braced placeholders in src and link using the provided placeholders map
//     try {
//       if (typeof src === 'string' && Object.keys(placeholders || {}).length > 0) {
//         src = replaceBracedPlaceholders(src, placeholders);
//       }
//     } catch (e) {
//       console.warn('[Email Send] Failed to replace placeholders in image src:', e.message);
//     }

//     try {
//       if (typeof link === 'string' && Object.keys(placeholders || {}).length > 0) {
//         link = replaceBracedPlaceholders(link, placeholders);
//       }
//     } catch (e) {
//       console.warn('[Email Send] Failed to replace placeholders in image link:', e.message);
//     }

//     // Create image HTML with optional link wrapping
//     let imageHtml = `<img src="${src}" alt="Email image" style="max-width: 100%; height: auto; display: block; margin: 1em auto;" />`;

//     if (link) {
//       imageHtml = `<a href="${link}" style="text-decoration: none;"><div>${imageHtml}</div></a>`;
//     }

//     // Inject image: if htmlContent is empty, just return the image; otherwise append with spacing
//     if (!htmlContent || htmlContent.trim().length === 0) {
//       return imageHtml;
//     }
//     return `${htmlContent}\n<br />\n${imageHtml}`;
//   } catch (e) {
//     console.warn('[Email Send] Failed to parse bodyImage:', e.message);
//     return htmlContent;
//   }
// }

// // Helper function to wrap minimal HTML if needed
// function ensureHtmlStructure(htmlContent) {
//   if (!htmlContent) return '';
  
//   // If content is already a full HTML document, use as-is
//   if (htmlContent.toLowerCase().includes('<!doctype') || htmlContent.toLowerCase().includes('<html')) {
//     return htmlContent;
//   }
  
//   // If content already has body tags, use as-is
//   if (htmlContent.toLowerCase().includes('<body')) {
//     return htmlContent;
//   }
  
//   // For partial HTML, wrap in minimal structure
//   // This ensures it renders as HTML, not plain text
//   return `<!DOCTYPE html>
// <html>
// <head>
//   <meta charset="UTF-8">
//   <meta name="viewport" content="width=device-width, initial-scale=1.0">
// </head>
// <body>
// ${htmlContent}
// </body>
// </html>`;
// }

// // Helper: Apply alignment and spacing styles to HTML body
// function applyBodyStyling(htmlContent, alignment = 'center', marginTop = 24, marginBottom = 16) {
//   if (!htmlContent) return htmlContent;
  
//   const style = `text-align: ${alignment}; margin-top: ${marginTop}px; margin-bottom: ${marginBottom}px;`;
  
//   // If it has a body tag, add style to body
//   if (htmlContent.toLowerCase().includes('<body')) {
//     return htmlContent.replace(/<body[^>]*>/i, `<body style="${style}">`);
//   }
  
//   // If it's partial HTML, wrap in a styled div
//   return `<div style="${style}">${htmlContent}</div>`;
// }

// // Save or update email provider settings
// router.post('/settings', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const { provider, smtp, aws, resend, fromEmail } = req.body;
//     const userId = req.user._id;
//     let doc = await EmailProvider.findOne({ userId });
//     if (!doc) doc = new EmailProvider({ userId });
//     doc.provider = provider;
//     doc.smtp = smtp || {};
//     doc.aws = aws || {};
//     doc.resend = resend || {};
//     doc.fromEmail = fromEmail || '';
//     doc.updatedAt = new Date();
//     await doc.save();
//     res.json({ success: true });
//   } catch (error) {
//     res.status(500).json({ success: false, message: error.message });
//   }
// });

// // Get current email provider settings
// router.get('/settings', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const doc = await EmailProvider.findOne({ userId: req.user._id });
//     if (!doc) {
//       res.json({ settings: null });
//       return;
//     }
//     // Transform nested structure to flat structure for frontend
//     const settings = {
//       provider: doc.provider || 'smtp',
//       smtpHost: doc.smtp?.host || '',
//       smtpPort: doc.smtp?.port || '',
//       smtpUser: doc.smtp?.username || '',
//       smtpPass: doc.smtp?.password || '',
//       smtpEncryption: doc.smtp?.encryption || 'ssl',
//       awsAccessKeyId: doc.aws?.username || '',
//       awsSecretAccessKey: doc.aws?.password || '',
//       awsRegion: doc.aws?.region || '',
//       resendApiKey: doc.resend?.apiKey || '',
//       fromEmail: doc.fromEmail || '',
//     };
//     res.json({ settings });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// // =====================
// // SEND EMAIL - PROFESSIONAL PLACEHOLDER SYSTEM
// // =====================
// // Uses braced placeholders like {RECIPIENT_NAME}, {RECIPIENT_EMAIL}, etc.
// // Works exactly like professional mass email senders
// router.post('/send', authenticateToken, requireUser, upload.array('attachments'), async (req, res) => {
//   try {
//     const userId = req.user._id;
//     const { to, bcc, subject, body, bodyPlainText, replyTo, fromName, fromEmail, bodyImage, ctaText, ctaLink, htmlAlignment, htmlMarginTop, htmlMarginBottom } = req.body;
//     const timezone = req.body.timezone || 'UTC';
//     const files = req.files || [];
    
//     console.log('\n\n⚠️⚠️⚠️ [Email Send] CRITICAL EXTRACTION CHECK ⚠️⚠️⚠️');
//     console.log('bodyPlainText extracted:', bodyPlainText);
//     console.log('bodyPlainText type:', typeof bodyPlainText);
//     console.log('bodyPlainText length:', bodyPlainText?.length || 0);
//     console.log('Direct req.body.bodyPlainText:', req.body.bodyPlainText);
//     console.log('All request body keys:', Object.keys(req.body));
//     console.log('⚠️⚠️⚠️ END CRITICAL CHECK ⚠️⚠️⚠️\n');
    
//     // Validate required fields
//     console.log('[Email Send] Required fields check:', { hasSubject: !!subject });
//     if (!subject) {
//       console.error('[Email Send] Validation failed: Subject missing');
//       return res.status(400).json({ success: false, error: 'Subject is required' });
//     }
    
//     const hasBody = body && body.trim().length > 0 && body.trim() !== '<p><br></p>';
//     const hasPlainText = bodyPlainText && bodyPlainText.trim().length > 0;
//     const hasCtaLink = ctaLink && ctaLink.trim().length > 0;
//     let hasImage = false;
//     let bodyImageObj = null;
    
//     // Parse bodyImage if provided
//     if (bodyImage) {
//       try {
//         bodyImageObj = typeof bodyImage === 'string' ? JSON.parse(bodyImage) : bodyImage;
//         hasImage = bodyImageObj && bodyImageObj.base64;
//       } catch (e) {
//         console.warn('[Email Send] Failed to parse bodyImage:', e.message);
//       }
//     }
    
//     console.log('[Email Send] Content validation:', { hasBody, hasPlainText, hasImage, hasCtaLink });
    
//     if (!hasBody && !hasPlainText && !hasImage && !hasCtaLink) {
//       console.error('[Email Send] Validation failed: No content provided', { hasBody, hasPlainText, hasImage, hasCtaLink });
//       return res.status(400).json({ success: false, error: 'Please provide at least one of: email body, plain text, image, or CTA link' });
//     }
    
//     // Get email provider
//     const providerDoc = await EmailProvider.findOne({ userId });
//     if (!providerDoc) {
//       return res.status(400).json({ success: false, error: 'No email provider configured.' });
//     }
    
//     // Upload image to Cloudinary if provided
//     if (bodyImageObj && bodyImageObj.base64 && process.env.CLOUDINARY_CLOUD_NAME) {
//       try {
//         const uploadResult = await cloudinary.v2.uploader.upload(bodyImageObj.base64, {
//           folder: 'email_images',
//           resource_type: 'image',
//         });
//         if (uploadResult && uploadResult.secure_url) {
//           bodyImageObj.url = uploadResult.secure_url;
//           delete bodyImageObj.base64;
//           console.log('[Email Send] Image uploaded to Cloudinary:', bodyImageObj.url);
//         }
//       } catch (e) {
//         console.warn('[Email Send] Cloudinary upload failed:', e.message);
//       }
//     }
    
//     // Parse recipients
//     const toArray = to ? (Array.isArray(to) ? to : to.split(/,|\n/).map(e => e.trim()).filter(Boolean)) : [];
//     const bccArray = bcc ? (Array.isArray(bcc) ? bcc : bcc.split(/,|\n/).map(e => e.trim()).filter(Boolean)) : [];
    
//     console.log('[Email Send] Recipients parsed:', { toCount: toArray.length, bccCount: bccArray.length, toArray, bccArray });
    
//     if (toArray.length === 0 && bccArray.length === 0) {
//       console.error('[Email Send] Validation failed: No recipients', { toArray, bccArray });
//       return res.status(400).json({ success: false, error: 'At least one recipient is required' });
//     }
    
//     // Prepare attachments
//     const attachments = files.map(file => ({
//       filename: file.originalname,
//       path: file.path,
//       contentType: file.mimetype,
//     }));
    
//     // Process each recipient with professional placeholder system
//     let successCount = 0;
//     let failureCount = 0;
//     const results = [];
    
//     // Combine all recipients
//     const allRecipients = [
//       ...toArray.map(email => ({ email, isTo: true })),
//       ...bccArray.map(email => ({ email, isTo: false }))
//     ];
    
//     for (const recipientData of allRecipients) {
//       try {
//         const recipientEmail = recipientData.email;
//         const isTo = recipientData.isTo;
        
//         // Extract recipient info from email
//         const emailLocalPart = recipientEmail.split('@')[0];
//         const recipientName = capitalize(emailLocalPart.split('.')[0] || emailLocalPart);
//         const recipientDomain = recipientEmail.split('@')[1];
//         const recipientDomainName = capitalize(recipientDomain.split('.')[0]);
        
//         // Get current date/time
//         const currentDate = new Date().toLocaleDateString();
//         const currentTime = new Date().toLocaleTimeString();
        
//         // Build braced placeholder map (professional sender style)
//         // Includes ALL professional system placeholders
//         const placeholderMap = {
//           'RECIPIENT_NAME': recipientName,
//           'RECIPIENT_EMAIL': recipientEmail,
//           'RECIPIENT_DOMAIN': recipientDomain,
//           'RECIPIENT_DOMAIN_NAME': recipientDomainName,
//           'RECIPIENT_BASE64_EMAIL': encodeBase64(recipientEmail),
//           'CURRENT_DATE': currentDate,
//           'CURRENT_TIME': currentTime,
//           'RANDOM_NUMBER10': generateRandom10DigitNumber(),
//           'RANDOM_STRING': generateRandomString(),
//           'RANDOM_MD5': generateRandomMD5(),
//           'RANDOM_PATH': generateRandomPath(),
//           'RANDLINK': generateRandomLink(),
//           'FAKE_COMPANY': generateFakeCompanyName(),
//           'FAKE_COMPANY_EMAIL': generateFakeCompanyEmail(),
//           'FAKE_COMPANY_EMAIL_AND_FULLNAME': generateFakeCompanyEmailAndFullName(),
//         };
        
//         // Replace braced placeholders in subject and body
//         let renderedSubject = replaceBracedPlaceholders(subject, placeholderMap);
//         let renderedBody = replaceBracedPlaceholders(body || '', placeholderMap);
//         let renderedPlainText = bodyPlainText ? replaceBracedPlaceholders(bodyPlainText, placeholderMap) : null;
//         let renderedCtaText = ctaText ? replaceBracedPlaceholders(ctaText, placeholderMap) : null;
//         let renderedCtaLink = ctaLink ? replaceBracedPlaceholders(ctaLink, placeholderMap) : null;
        
//         console.log(`[Email Send] Rendering for ${recipientEmail}: subject="${renderedSubject.substring(0, 50)}..."`);
//         console.log(`[Email Send] Rendered CTA for ${recipientEmail}:`, { 
//           ctaText: renderedCtaText || 'none', 
//           ctaLink: renderedCtaLink || 'none' 
//         });
//         console.log(`[Email Send] Rendered Plain Text for ${recipientEmail}:`, {
//           length: renderedPlainText?.length || 0,
//           preview: renderedPlainText?.substring(0, 100) || 'AUTO-GENERATED FROM HTML'
//         });
        
//         // Inject image into body if provided (apply recipient placeholders to image src/link)
//         renderedBody = injectImageIntoHtml(renderedBody, bodyImageObj, placeholderMap);
        
//         // Apply alignment and spacing styles to body
//         renderedBody = applyBodyStyling(renderedBody, htmlAlignment || 'center', Number(htmlMarginTop) || 24, Number(htmlMarginBottom) || 16);
        
//         // Wrap HTML structure for email delivery
//         renderedBody = ensureHtmlStructure(renderedBody);
        
//         // Auto-generate plain text if not provided
//         if (!renderedPlainText) {
//           renderedPlainText = htmlToPlainText(renderedBody);
//         }
        
//         // Send email
//         const recipientList = isTo ? [recipientEmail] : [];
//         const bccList = isTo ? [] : [recipientEmail];
        
//         console.log(`[Email Send] ⚠️  CRITICAL CHECK before sendEmailWithProvider - Recipient: ${recipientEmail}`, {
//           bodyPlainTextOriginal: bodyPlainText?.substring(0, 100) || 'ORIGINAL NOT PROVIDED',
//           renderedPlainTextPreview: renderedPlainText?.substring(0, 100) || 'NOT SET/EMPTY',
//           renderedPlainTextLength: renderedPlainText?.length || 0,
//           bodyHTMLLength: renderedBody?.length || 0,
//           ctaTextValue: renderedCtaText || 'NOT SET',
//           ctaLinkValue: renderedCtaLink || 'NOT SET',
//         });
        
//         const result = await sendEmailWithProvider({
//           providerDoc,
//           to: recipientList,
//           bcc: bccList,
//           subject: renderedSubject,
//           body: renderedBody,
//           bodyPlainText: renderedPlainText,
//           ctaText: renderedCtaText,
//           ctaLink: renderedCtaLink,
//           replyTo,
//           fromName,
//           fromEmail,
//           attachments,
//         });
        
//         if (result.success) {
//           successCount++;
//         } else {
//           failureCount++;
//         }
        
//         results.push({
//           email: recipientEmail,
//           success: result.success,
//           error: result.error || null,
//         });
        
//         // Log email
//         try {
//           await EmailLog.create({
//             userId,
//             to: recipientList,
//             bcc: bccList,
//             subject: renderedSubject,
//             body: renderedBody,
//             bodyPlainText: renderedPlainText,
//             ctaText: renderedCtaText,
//             ctaLink: renderedCtaLink,
//             attachments: attachments.map(a => a.path),
//             replyTo,
//             fromName,
//             provider: providerDoc.provider,
//             status: result.success ? 'Success' : 'Failed',
//             error: result.error || null,
//             sentAt: new Date(),
//           });
//         } catch (logError) {
//           console.error('Failed to log email:', logError);
//         }
//       } catch (error) {
//         failureCount++;
//         results.push({
//           email: recipientData.email,
//           success: false,
//           error: error.message,
//         });
//         console.error(`Error sending to ${recipientData.email}:`, error.message);
//       }
//     }
    
//     console.log(`[Email Send] Complete: ${successCount} successful, ${failureCount} failed`);
    
//     res.json({
//       success: failureCount === 0,
//       summary: {
//         total: allRecipients.length,
//         successful: successCount,
//         failed: failureCount,
//       },
//       results,
//     });
//   } catch (error) {
//     console.error('[Email Send] Unhandled error:', {
//       message: error.message,
//       stack: error.stack,
//       statusCode: error.statusCode || 500
//     });
//     res.status(error.statusCode || 500).json({ success: false, error: error.message });
//   }
// });

// // =====================
// // BULK SEND WITH PLACEHOLDERS (Merge Tags)
// // =====================
// // Endpoint: POST /api/email/send-bulk
// // Sends personalized emails with placeholder replacement
// // 
// // Request body:
// // {
// //   "subject": "Hello [FirstName]",
// //   "body": "<p>Hi [FirstName], your email is [Email]</p>",
// //   "recipients": [
// //     { "email": "john@example.com", "firstName": "John", "lastName": "Doe" },
// //     { "email": "jane@example.com", "firstName": "Jane", "lastName": "Smith" }
// //   ],
// //   "format": "html",
// //   "timezone": "UTC"
// // }
// router.post('/send-bulk', authenticateToken, requireUser, upload.array('attachments'), async (req, res) => {
//   try {
//     const userId = req.user._id;
//     const { subject, body, bodyPlainText, recipients, replyTo, fromName, fromEmail, timezone = 'UTC' } = req.body;
//     const files = req.files || [];

//     // Validate required fields
//     if (!subject || !body) {
//       return res.status(400).json({ success: false, error: 'Subject and HTML body are required' });
//     }

//     if (!Array.isArray(recipients) || recipients.length === 0) {
//       return res.status(400).json({ success: false, error: 'At least one recipient is required' });
//     }

//     // Validate recipient data
//     const validRecipients = recipients.filter(r => r && r.email);
//     if (validRecipients.length === 0) {
//       return res.status(400).json({ success: false, error: 'Recipients must have email addresses' });
//     }

//     console.log(`[Bulk Send] Processing ${validRecipients.length} recipients with placeholders`);

//     // Get email provider
//     const providerDoc = await EmailProvider.findOne({ userId });
//     if (!providerDoc) {
//       return res.status(400).json({ success: false, error: 'No email provider configured.' });
//     }

//     // Validate provider configuration
//     if (providerDoc.provider === 'smtp' && (!providerDoc.smtp?.host || !providerDoc.smtp?.username)) {
//       return res.status(400).json({ success: false, error: 'SMTP provider not fully configured' });
//     }
//     if (providerDoc.provider === 'aws' && (!providerDoc.aws?.username || !providerDoc.aws?.password)) {
//       return res.status(400).json({ success: false, error: 'AWS provider not fully configured' });
//     }
//     if (providerDoc.provider === 'resend' && !providerDoc.resend?.apiKey) {
//       return res.status(400).json({ success: false, error: 'Resend API key not configured' });
//     }

//     // Prepare attachments
//     const attachments = files.map(file => ({
//       filename: file.originalname,
//       path: file.path,
//       contentType: file.mimetype,
//     }));

//     // Helper to wrap HTML for email
//     const wrapHtmlForEmail = (htmlContent) => {
//       if (!htmlContent) return '';
//       if (htmlContent.toLowerCase().includes('<!doctype') || htmlContent.toLowerCase().includes('<html')) {
//         return htmlContent;
//       }
//       if (htmlContent.toLowerCase().includes('<body')) {
//         return htmlContent;
//       }
//       return `<!DOCTYPE html>
// <html>
// <head>
//   <meta charset="UTF-8">
//   <meta name="viewport" content="width=device-width, initial-scale=1.0">
//   <style>
//     body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; line-height: 1.6; color: #333; }
//     * { margin: 0; padding: 0; }
//     p { margin-bottom: 1em; }
//     a { color: #0066cc; text-decoration: none; }
//     a:hover { text-decoration: underline; }
//   </style>
// </head>
// <body>
// ${htmlContent}
// </body>
// </html>`;
//     };

//     // Process each recipient
//     let successCount = 0;
//     let failureCount = 0;
//     const results = [];

//     for (const recipient of validRecipients) {
//       try {
//         // Render subject and body with placeholders
//         const renderedSubject = placeholderService.render(subject, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         });

//         let renderedBody = placeholderService.render(body, recipient, {
//           timezone,
//           sanitize: true,
//           logWarnings: false,
//         });

//         let renderedPlainText = null;
//         if (bodyPlainText) {
//           renderedPlainText = placeholderService.render(bodyPlainText, recipient, {
//             timezone,
//             sanitize: true,
//             logWarnings: false,
//           });
//         }

//         // ✅ SANITIZE: Remove dangerous content while preserving formatting
//         // ⚠️ sanitization removed: must not escape or alter HTML
//         // renderedBody = sanitizeHtmlForEmail(renderedBody);

//         // Wrap HTML if needed
//         renderedBody = wrapHtmlForEmail(renderedBody);

//         // Send individual email
//         const result = await sendEmailWithProvider({
//           providerDoc,
//           to: [recipient.email],
//           bcc: [],
//           subject: renderedSubject,
//           body: renderedBody,
//           bodyPlainText: renderedPlainText,
//           replyTo,
//           fromName,
//           fromEmail,
//           attachments,
//         });

//         if (result.success) {
//           successCount++;
//         } else {
//           failureCount++;
//         }

//         results.push({
//           email: recipient.email,
//           success: result.success,
//           error: result.error || null,
//         });

//         // Log each email
//         try {
//           await EmailLog.create({
//             userId,
//             to: [recipient.email],
//             bcc: [],
//             subject: renderedSubject,
//             body: renderedBody,
//             bodyPlainText: renderedPlainText,
//             attachments: attachments.map(a => a.path),
//             replyTo,
//             fromName,
//             provider: providerDoc.provider,
//             status: result.success ? 'Success' : 'Failed',
//             error: result.error || null,
//             sentAt: new Date(),
//           });
//         } catch (logError) {
//           console.error('Failed to log email:', logError);
//         }
//       } catch (error) {
//         failureCount++;
//         results.push({
//           email: recipient.email,
//           success: false,
//           error: error.message,
//         });
//         console.error(`Error sending to ${recipient.email}:`, error.message);
//       }
//     }

//     console.log(`[Bulk Send] Complete: ${successCount} successful, ${failureCount} failed`);

//     res.json({
//       success: failureCount === 0,
//       summary: {
//         total: validRecipients.length,
//         successful: successCount,
//         failed: failureCount,
//       },
//       results,
//     });
//   } catch (error) {
//     console.error('Bulk send error:', error);
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // =====================
// // PLACEHOLDER INFO ENDPOINTS
// // =====================

// // Get all available placeholders
// router.get('/placeholders', authenticateToken, requireUser, (req, res) => {
//   try {
//     const placeholders = placeholderService.getPlaceholdersByCategory();
//     res.json({ success: true, placeholders });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Validate template for placeholders
// router.post('/validate-template', authenticateToken, requireUser, (req, res) => {
//   try {
//     const { subject, body } = req.body;

//     const subjectValidation = placeholderService.validateTemplate(subject);
//     const bodyValidation = placeholderService.validateTemplate(body);

//     res.json({
//       success: true,
//       subject: subjectValidation,
//       body: bodyValidation,
//     });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Preview placeholders for a sample recipient
// router.post('/preview-template', authenticateToken, requireUser, (req, res) => {
//   try {
//     const { subject, body, sampleRecipient, timezone = 'UTC', format = 'html' } = req.body;

//     // Use provided sample or create a default one
//     const recipient = sampleRecipient || {
//       name: 'John Doe',
//       firstName: 'John',
//       lastName: 'Doe',
//       email: 'john.doe@example.com',
//       company: 'Example Corp',
//       phone: '+1-555-0123',
//       cellPhone: '+1-555-0123',
//       address: '123 Main Street',
//       city: 'New York',
//       state: 'NY',
//       zipCode: '10001',
//       country: 'USA',
//     };

//     const renderedSubject = placeholderService.render(subject, recipient, {
//       timezone,
//       sanitize: false,
//       logWarnings: false,
//     });

//     let renderedBody = placeholderService.render(body, recipient, {
//       timezone,
//       sanitize: false,
//       logWarnings: false,
//     });

//     res.json({
//       success: true,
//       preview: {
//         subject: renderedSubject,
//         body: renderedBody,
//         sampleRecipient: recipient,
//       },
//     });
//   } catch (error) {
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Get email logs
// router.get('/logs', authenticateToken, requireUser, async (req, res) => {
//   try {
//     const logs = await EmailLog.find({ userId: req.user._id }).sort({ sentAt: -1 }).limit(100);
//     res.json({ logs });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// // =====================
// // PLACEHOLDER TESTING ENDPOINT
// // =====================
// // Test endpoint to preview all professional placeholders
// router.post('/test-placeholders', authenticateToken, requireUser, (req, res) => {
//   try {
//     const testRecipientEmail = 'john.doe@example.com';
//     const testSubject = 'Subject: {RECIPIENT_NAME} from {FAKE_COMPANY}';
//     const testBody = `
//       <p>Hello {RECIPIENT_NAME},</p>
//       <p>This is a test email sent on {CURRENT_DATE} at {CURRENT_TIME}.</p>
//       <p>Your email: {RECIPIENT_EMAIL}</p>
//       <p>Domain: {RECIPIENT_DOMAIN} ({RECIPIENT_DOMAIN_NAME})</p>
//       <p>Base64 Email: {RECIPIENT_BASE64_EMAIL}</p>
//       <p>Random Number: {RANDOM_NUMBER10}</p>
//       <p>Random String: {RANDOM_STRING}</p>
//       <p>Random MD5: {RANDOM_MD5}</p>
//       <p>Random Path: {RANDOM_PATH}</p>
//       <p>Random Link: {RANDLINK}</p>
//       <p>Company: {FAKE_COMPANY}</p>
//       <p>Company Email: {FAKE_COMPANY_EMAIL}</p>
//       <p>Company Full: {FAKE_COMPANY_EMAIL_AND_FULLNAME}</p>
//     `;

//     // Generate placeholder values
//     const emailLocalPart = testRecipientEmail.split('@')[0];
//     const recipientName = capitalize(emailLocalPart.split('.')[0] || emailLocalPart);
//     const recipientDomain = testRecipientEmail.split('@')[1];
//     const recipientDomainName = capitalize(recipientDomain.split('.')[0]);
//     const currentDate = new Date().toLocaleDateString();
//     const currentTime = new Date().toLocaleTimeString();

//     const placeholderMap = {
//       'RECIPIENT_NAME': recipientName,
//       'RECIPIENT_EMAIL': testRecipientEmail,
//       'RECIPIENT_DOMAIN': recipientDomain,
//       'RECIPIENT_DOMAIN_NAME': recipientDomainName,
//       'RECIPIENT_BASE64_EMAIL': encodeBase64(testRecipientEmail),
//       'CURRENT_DATE': currentDate,
//       'CURRENT_TIME': currentTime,
//       'RANDOM_NUMBER10': generateRandom10DigitNumber(),
//       'RANDOM_STRING': generateRandomString(),
//       'RANDOM_MD5': generateRandomMD5(),
//       'RANDOM_PATH': generateRandomPath(),
//       'RANDLINK': generateRandomLink(),
//       'FAKE_COMPANY': generateFakeCompanyName(),
//       'FAKE_COMPANY_EMAIL': generateFakeCompanyEmail(),
//       'FAKE_COMPANY_EMAIL_AND_FULLNAME': generateFakeCompanyEmailAndFullName(),
//     };

//     // Render placeholders
//     const renderedSubject = replaceBracedPlaceholders(testSubject, placeholderMap);
//     const renderedBody = replaceBracedPlaceholders(testBody, placeholderMap);

//     res.json({
//       success: true,
//       test: {
//         originalSubject: testSubject,
//         renderedSubject,
//         originalBody: testBody,
//         renderedBody,
//         placeholderValues: placeholderMap,
//       },
//     });
//   } catch (error) {
//     console.error('Placeholder test error:', error);
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Clear all email logs for the user
// router.delete('/logs', authenticateToken, requireUser, async (req, res) => {
//   try {
//     await EmailLog.deleteMany({ userId: req.user._id });
//     res.json({ success: true });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// });

// export default router;
