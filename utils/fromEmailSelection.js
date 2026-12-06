const { analyzeEmailContent } = require('./emailContentAnalysis.js');

const DEFAULT_SENDER_EMAILS = ['info@business.com', 'noreply@business.com'];

const FROM_EMAIL_MODES = {
  MANUAL: 'Manual',
  PREVIEW: 'Preview',
};

const FROM_NAME_MODES = {
  MANUAL: 'Manual',
  PREVIEW: 'Preview',
  HIDDEN: 'Hidden',
};

function normalizeFromEmailMode(mode) {
  if (!mode || typeof mode !== 'string') return FROM_EMAIL_MODES.MANUAL;
  const normalized = mode.trim().toLowerCase();
  if (normalized === 'preview') return FROM_EMAIL_MODES.PREVIEW;
  return FROM_EMAIL_MODES.MANUAL;
}

function normalizeFromNameSelectionMode(mode) {
  if (!mode || typeof mode !== 'string') return FROM_NAME_MODES.MANUAL;
  const normalized = mode.trim().toLowerCase();
  if (normalized === 'preview' || normalized === 'preview auto-select' || normalized === 'auto-select') return FROM_NAME_MODES.PREVIEW;
  if (normalized === 'hidden' || normalized === 'hidden auto-generate' || normalized === 'auto-generate') return FROM_NAME_MODES.HIDDEN;
  return FROM_NAME_MODES.MANUAL;
}

function getSafeDefaultSender({ user, providerDoc }) {
  const configuredSender = providerDoc?.fromEmail || providerDoc?.defaultFromEmail || '';
  const businessEmail = user?.email || user?.businessInfo?.businessEmail || '';
  const fallbackCandidates = [
    configuredSender,
    businessEmail,
    process.env.EMAIL_FROM,
    ...DEFAULT_SENDER_EMAILS,
  ].filter(Boolean);

  const valid = fallbackCandidates.find((value) => typeof value === 'string' && /@/.test(value));
  return valid || DEFAULT_SENDER_EMAILS[0];
}

function cleanBodyCandidate(value) {
  if (!value || typeof value !== 'string') return '';
  return value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractBodyDerivedFromName(analysis = {}) {
  const candidates = [];

  const addCandidate = (value, baseScore = 0) => {
    const normalized = cleanBodyCandidate(value);
    if (!normalized) return;
    const words = normalized.split(/\s+/).filter(Boolean);
    if (words.length > 6) return;
    if (/^(welcome|hello|hi|thanks|thank you|please|your|we|our|message|update|important)$/i.test(normalized)) return;

    let score = baseScore;
    if (/department|team|services?|portal|company|business|office|hr|human resources|payroll|finance|billing|support|sales|legal|operations|contact|service|helpdesk|center|desk/i.test(normalized)) score += 8;
    if (/(department|team|portal|services?|hr|payroll|finance|support|sales|legal)/i.test(normalized)) score += 4;
    if (words.length <= 4) score += 2;
    if (score > 0) candidates.push({ value: normalized, score });
  };

  (Array.isArray(analysis.headings) ? analysis.headings : []).forEach((heading) => addCandidate(heading, 6));
  (Array.isArray(analysis.paragraphs) ? analysis.paragraphs : []).forEach((paragraph) => addCandidate(paragraph, 3));
  (Array.isArray(analysis.listItems) ? analysis.listItems : []).forEach((item) => addCandidate(item, 2));
  (Array.isArray(analysis.links) ? analysis.links : []).forEach((link) => addCandidate(link?.text || link?.url, 2));
  if (analysis.ctaText) addCandidate(analysis.ctaText, 1);
  if (analysis.visibleText) addCandidate(analysis.visibleText, 1);

  if (candidates.length === 0) return '';

  candidates.sort((a, b) => b.score - a.score || a.value.length - b.value.length);
  return candidates[0].value;
}

function normalizeAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments.map((attachment) => ({
    filename: String(attachment?.filename || attachment?.name || '').trim(),
    contentType: String(attachment?.contentType || attachment?.type || '').trim(),
  }));
}

function buildEffectiveAnalysis({ body, bodyPlainText, subject, attachments, user, recipientEmail, analysis: explicitAnalysis }) {
  const computedAnalysis = analyzeEmailContent({
    body,
    bodyPlainText,
    subject,
    attachments,
    recipientEmail,
    user,
  });

  if (!explicitAnalysis || typeof explicitAnalysis !== 'object') return computedAnalysis;

  return {
    ...computedAnalysis,
    ...explicitAnalysis,
    category: explicitAnalysis.category || computedAnalysis.category || 'general',
    intent: explicitAnalysis.intent || computedAnalysis.intent || 'general',
    businessName: explicitAnalysis.businessName || computedAnalysis.businessName || user?.businessInfo?.businessName || 'Business',
    visibleText: explicitAnalysis.visibleText || explicitAnalysis.htmlText || explicitAnalysis.body || computedAnalysis.visibleText || '',
    htmlText: explicitAnalysis.htmlText || computedAnalysis.htmlText || '',
    headings: explicitAnalysis.headings || computedAnalysis.headings || [],
    paragraphs: explicitAnalysis.paragraphs || computedAnalysis.paragraphs || [],
    listItems: explicitAnalysis.listItems || computedAnalysis.listItems || [],
    tableText: explicitAnalysis.tableText || computedAnalysis.tableText || [],
    links: explicitAnalysis.links || computedAnalysis.links || [],
    ctaText: explicitAnalysis.ctaText || computedAnalysis.ctaText || '',
    ctaLink: explicitAnalysis.ctaLink || computedAnalysis.ctaLink || '',
    tokens: explicitAnalysis.tokens || computedAnalysis.tokens || [],
    attachmentNames: explicitAnalysis.attachmentNames || computedAnalysis.attachmentNames || [],
    subjectPhrase: explicitAnalysis.subjectPhrase || computedAnalysis.subjectPhrase || '',
    departmentHint: explicitAnalysis.departmentHint || computedAnalysis.departmentHint || 'general',
    selectionHints: {
      ...computedAnalysis.selectionHints,
      ...(explicitAnalysis.selectionHints || {}),
      category: explicitAnalysis.category || computedAnalysis.category || 'general',
      intent: explicitAnalysis.intent || computedAnalysis.intent || 'general',
      businessName: explicitAnalysis.businessName || computedAnalysis.businessName || user?.businessInfo?.businessName || 'Business',
      recipientEmail: explicitAnalysis.recipientEmail || computedAnalysis.recipientEmail || '',
      ctaText: explicitAnalysis.ctaText || computedAnalysis.ctaText || '',
      subjectPhrase: explicitAnalysis.subjectPhrase || computedAnalysis.subjectPhrase || '',
      departmentHint: explicitAnalysis.departmentHint || computedAnalysis.departmentHint || 'general',
    },
  };
}

function scoreIdentity(identity, context) {
  if (!identity || identity.isActive === false || identity.verified === false) {
    return -Infinity;
  }

  const email = String(identity.email || '').trim();
  if (!email || !/@/.test(email)) {
    return -Infinity;
  }

  const department = String(identity.department || '').toLowerCase();
  const role = String(identity.role || '').toLowerCase();
  const name = String(identity.name || '').toLowerCase();
  const fullText = [context.subject, context.body, context.bodyPlainText, context.emailCategory, context.intent, context.recipientEmail, context.analysis?.visibleText || '', context.analysis?.ctaText || '']
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  const attachmentText = context.attachments.map((item) => `${item.filename} ${item.contentType}`).join(' ').toLowerCase();
  const combinedText = `${fullText} ${attachmentText}`;

  let score = 0;

  const departmentTokens = `${department} ${role} ${name}`;
  if (context.intent === 'billing' && /(billing|finance|payment|accounts)/.test(departmentTokens)) score += 35;
  if (context.intent === 'order' && /(order|fulfillment|operations|sales)/.test(departmentTokens)) score += 30;
  if (context.intent === 'sales' && /(sales|quote|proposal|business)/.test(departmentTokens)) score += 30;
  if (context.intent === 'legal' && /(legal|contracts|compliance)/.test(departmentTokens)) score += 35;
  if (context.intent === 'support' && /(support|service|helpdesk)/.test(departmentTokens)) score += 30;
  if (context.intent === 'marketing' && /(marketing|campaign)/.test(departmentTokens)) score += 30;
  if (context.analysis?.departmentHint === 'payroll' && /(payroll|hr|benefits|people|compensation)/.test(departmentTokens)) score += 40;
  if (context.analysis?.departmentHint === 'hr' && /(hr|people|payroll|benefits|human resources)/.test(departmentTokens)) score += 40;

  if (context.category === 'invoice' && /billing@/.test(email)) score += 10;
  if (context.category === 'payment' && /payment|billing|finance/.test(email)) score += 10;
  if (context.category === 'order' && /order|ops|operations/.test(email)) score += 10;
  if (context.category === 'quotation' && /quote|sales/.test(email)) score += 10;
  if (context.category === 'proposal' && /proposal|sales/.test(email)) score += 10;
  if (context.category === 'support' && /support|service|help/.test(email)) score += 10;
  if (context.category === 'marketing' && /marketing|campaign/.test(email)) score += 10;
  if (context.category === 'contract' && /legal|contract/.test(email)) score += 10;
  if (/attachment|pdf|doc|invoice|receipt|quote|contract/.test(attachmentText)) score += 8;
  if (context.analysis?.tokens?.some((token) => token && departmentTokens.includes(token))) score += 6;
  if (identity.default === true) score += 5;

  if (/invoice|receipt|payment|billing|finance/.test(combinedText) && /(billing|finance|payment|accounts)/.test(departmentTokens)) score += 5;
  if (/support|help|issue|question/.test(combinedText) && /(support|service|helpdesk)/.test(departmentTokens)) score += 5;
  if (/proposal|quote|quotation|offer|estimate/.test(combinedText) && /(sales|quote|proposal|business)/.test(departmentTokens)) score += 5;
  if (/payroll|salary|pay period|pay stub|benefits|human resources|hr/.test(combinedText) && /(payroll|hr|people|benefits|human resources)/.test(departmentTokens)) score += 8;

  return score;
}

function selectSenderIdentity(payload = {}) {
  const { subject = '', body = '', bodyPlainText = '', attachments = [], user = {}, providerDoc = {}, recipient = {}, analysis: explicitAnalysis } = payload;
  const normalizedAttachments = normalizeAttachments(attachments);
  const recipientEmail = String(recipient?.email || recipient?.recipientEmail || '').trim();
  const requestedFromNameSelectionMode = normalizeFromNameSelectionMode(payload.fromNameSelectionMode || providerDoc?.fromNameSelectionMode || providerDoc?.fromEmailSelectionMode);
  const explicitFromName = [payload.fromName, payload.senderFrontend, payload.senderBackend]
    .filter((value) => typeof value === 'string' && value.trim())
    .find((value) => !/@/.test(value.trim()));
  const explicitFromEmail = [payload.senderFrontend, payload.senderBackend, payload.fromEmail, providerDoc?.fromEmail, providerDoc?.defaultFromEmail, user?.email, user?.businessInfo?.businessEmail, process.env.EMAIL_FROM]
    .filter(Boolean)
    .find((value) => typeof value === 'string' && /@/.test(value));

  const analysis = buildEffectiveAnalysis({
    body,
    bodyPlainText,
    subject,
    attachments: normalizedAttachments,
    user,
    recipientEmail,
    analysis: explicitAnalysis,
  });

  if (explicitFromEmail) {
    const matchingIdentity = Array.isArray(providerDoc?.senderIdentities)
      ? providerDoc.senderIdentities.find((identity) => String(identity?.email || '').toLowerCase() === String(explicitFromEmail).toLowerCase())
      : null;
    const bodyDerivedFromName = extractBodyDerivedFromName(analysis);
    const derivedFromName = explicitFromName || bodyDerivedFromName || matchingIdentity?.name || user?.businessInfo?.businessName || '';

    return {
      fromEmail: explicitFromEmail,
      fromName: requestedFromNameSelectionMode === FROM_NAME_MODES.MANUAL ? (explicitFromName || matchingIdentity?.name || user?.businessInfo?.businessName || '') : derivedFromName,
      selectionMethod: 'explicit',
      selectionReason: `used explicit sender from frontend/backend settings`,
      fallbackUsed: false,
      senderIdentity: matchingIdentity || null,
    };
  }
  const context = {
    subject,
    body,
    bodyPlainText,
    emailCategory: analysis.category,
    intent: analysis.intent,
    attachments: normalizedAttachments,
    recipientEmail,
    analysis,
  };

  const identities = Array.isArray(providerDoc?.senderIdentities) ? providerDoc.senderIdentities : [];
  const bestMatch = identities
    .map((identity) => ({ identity, score: scoreIdentity(identity, context) }))
    .filter((entry) => entry.score > -Infinity)
    .sort((a, b) => b.score - a.score)[0];

  const selectedIdentity = bestMatch?.identity;
  const fromEmail = selectedIdentity?.email || getSafeDefaultSender({ user, providerDoc });
  const bodyDerivedFromName = extractBodyDerivedFromName(analysis);
  const selectionMethod = selectedIdentity ? 'backend' : 'fallback';
  const selectionReason = selectedIdentity
    ? `matched ${analysis.category || 'general'} intent via ${selectedIdentity.department || selectedIdentity.role || selectedIdentity.name || 'sender rules'}`
    : `used fallback sender because no verified identity matched ${analysis.category || 'general'}`;

  const resolvedFromName = explicitFromName || bodyDerivedFromName || (requestedFromNameSelectionMode === FROM_NAME_MODES.MANUAL ? '' : selectedIdentity?.name || user?.businessInfo?.businessName || '');

  return {
    fromEmail,
    fromName: resolvedFromName,
    selectionMethod,
    selectionReason,
    fallbackUsed: !selectedIdentity,
    senderIdentity: selectedIdentity || null,
  };
}

module.exports = {
  FROM_EMAIL_MODES,
  FROM_NAME_MODES,
  normalizeFromEmailMode,
  normalizeFromNameSelectionMode,
  selectSenderIdentity,
  getSafeDefaultSender,
};
