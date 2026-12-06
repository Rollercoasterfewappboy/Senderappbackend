const ENTITY_MAP = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&rsquo;': "'",
  '&lsquo;': "'",
  '&ldquo;': '"',
  '&rdquo;': '"',
};

function decodeHtmlEntities(value) {
  if (!value || typeof value !== 'string') return '';
  let decoded = value;
  Object.entries(ENTITY_MAP).forEach(([entity, replacement]) => {
    decoded = decoded.split(entity).join(replacement);
  });
  decoded = decoded.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
  decoded = decoded.replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
  return decoded;
}

function sanitizeText(value) {
  if (!value || typeof value !== 'string') return '';
  return decodeHtmlEntities(value)
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeText(value) {
  return sanitizeText(value).replace(/\s+/g, ' ').trim();
}

function tokenize(value) {
  return normalizeText(value)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function extractHtmlFragments(html) {
  if (!html || typeof html !== 'string') return { headings: [], paragraphs: [], lists: [], tableText: [], links: [] };
  const source = html;
  const headings = [...source.matchAll(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi)].map((match) => normalizeText(match[1]));
  const paragraphs = [...source.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map((match) => normalizeText(match[1]));
  const lists = [...source.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((match) => normalizeText(match[1]));
  const tableText = [...source.matchAll(/<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/gi)].map((match) => normalizeText(match[1]));
  const links = [...source.matchAll(/<a[^>]+href=["'][^"']+["'][^>]*>([\s\S]*?)<\/a>/gi)].map((match) => normalizeText(match[1]));
  return { headings, paragraphs, lists, tableText, links };
}

function extractMeaningfulSubjectPhrase(headings = [], paragraphs = [], ctaText = '', subject = '') {
  return selectBestBodyPhrase({ headings, paragraphs, ctaText, subject });
}

function selectBestBodyPhrase(payload = {}) {
  const headings = Array.isArray(payload?.headings) ? payload.headings : [];
  const paragraphs = Array.isArray(payload?.paragraphs) ? payload.paragraphs : [];
  const ctaText = payload?.ctaText || '';
  const subject = payload?.subject || '';
  const explicitText = payload?.visibleText || payload?.text || '';

  const candidates = [];
  const addCandidate = (value, baseScore = 0) => {
    if (!value || typeof value !== 'string') return;
    const normalized = normalizeText(value)
      .replace(/^re:\s*/i, '')
      .replace(/^subject:\s*/i, '')
      .replace(/^hello\s+/i, '')
      .replace(/^hi\s+/i, '');
    if (!normalized) return;
    const words = normalized.split(/\s+/).filter(Boolean);
    if (words.length < 2 || words.length > 12) return;
    if (/^(important update|business update|message from|update from|follow up|thank you|hello|hi)$/i.test(normalized)) return;

    let score = baseScore;
    if (words.length <= 4) score += 2;
    if (/^(your|the|a|an|this|that|please|we|our)\b/i.test(normalized)) score -= 1;
    if (/\b(payroll|statement|invoice|receipt|payment|order|proposal|quote|quotation|contract|support|report|benefits|hr|human resources|announcement|launch)\b/i.test(normalized)) score += 4;
    if (/\b(ready|available|updated|review|follow up|response|confirmation|request|status|reminder|notice)\b/i.test(normalized)) score += 2;
    candidates.push({ value: normalized, score });
  };

  headings.forEach((heading) => addCandidate(heading, 6));
  paragraphs.forEach((paragraph) => addCandidate(paragraph, 3));
  if (ctaText) addCandidate(ctaText, 2);
  if (subject) addCandidate(subject, 2);
  if (explicitText) addCandidate(explicitText, 1);

  if (candidates.length === 0) return '';

  candidates.sort((a, b) => b.score - a.score || a.value.length - b.value.length);
  return candidates[0].value;
}

function inferDepartmentContext(text) {
  const combined = normalizeText(text).toLowerCase();
  if (/payroll|salary|pay stub|pay period|w-2|direct deposit/.test(combined)) return 'payroll';
  if (/benefit|benefits|insurance|open enrollment|hr|human resources/.test(combined)) return 'hr';
  if (/invoice|billing|payment|receipt|finance|accounts/.test(combined)) return 'finance';
  if (/support|help|issue|question|ticket/.test(combined)) return 'support';
  if (/proposal|quote|quotation|sales|offer|estimate/.test(combined)) return 'sales';
  if (/contract|legal|agreement|nda|mou/.test(combined)) return 'legal';
  return 'general';
}

function inferDocumentCategory(text, attachments = [], ctaText = '', subject = '') {
  const combined = [text, ...attachments.map((item) => `${item.name || ''} ${item.contentType || ''}`), ctaText, subject]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  if (/invoice|billing statement|balance due|amount due|payment due|statement/i.test(combined)) {
    return 'invoice';
  }
  if (/receipt|payment received|paid in full|payment confirmation|thank you for your payment/i.test(combined)) {
    return 'receipt';
  }
  if (/payment request|please pay|pay now|payment reminder|payment is due/i.test(combined)) {
    return 'payment';
  }
  if (/support|help|issue|question|concern|ticket|request for assistance|trouble/i.test(combined)) {
    return 'support';
  }
  if (/order confirmation|order number|your order|purchase order|shipment|fulfillment|tracking/i.test(combined)) {
    return 'order';
  }
  if (/proposal|project proposal|business proposal|pitch|offer/i.test(combined)) {
    return 'proposal';
  }
  if (/quotation|quote request|price quote|pricing quote|estimate/i.test(combined)) {
    return 'quotation';
  }
  if (/contract|agreement|terms and conditions|nda|mou|signed contract/i.test(combined)) {
    return 'contract';
  }
  if (/report|summary|analytics|monthly report|quarterly report|performance report/i.test(combined)) {
    return 'report';
  }
  if (/marketing|campaign|newsletter|promotion|announcement|launch/i.test(combined)) {
    return 'marketing';
  }
  return 'general';
}

function inferIntent(category) {
  switch (category) {
    case 'invoice':
    case 'receipt':
    case 'payment':
      return 'billing';
    case 'order':
      return 'order';
    case 'proposal':
    case 'quotation':
      return 'sales';
    case 'contract':
      return 'legal';
    case 'support':
      return 'support';
    case 'marketing':
      return 'marketing';
    case 'report':
      return 'operations';
    default:
      return 'general';
  }
}

function inferBusinessName(user = {}, payload = {}) {
  const businessInfo = user?.businessInfo || payload?.businessInfo || {};
  if (businessInfo.businessName) return String(businessInfo.businessName).trim();
  if (payload?.fromName) return String(payload.fromName).trim();
  if (payload?.fromEmail) {
    const domain = String(payload.fromEmail).split('@')[1];
    if (domain) return domain.split('.')[0];
    return String(payload.fromEmail).trim();
  }
  return 'Our Company';
}

function analyzeEmailContent(payload = {}) {
  const body = typeof payload.body === 'string' ? payload.body : '';
  const bodyPlainText = typeof payload.bodyPlainText === 'string' ? payload.bodyPlainText : '';
  const subject = typeof payload.subject === 'string' ? payload.subject : '';
  const ctaText = typeof payload.ctaText === 'string' ? payload.ctaText : '';
  const ctaLink = typeof payload.ctaLink === 'string' ? payload.ctaLink : '';
  const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
  const user = payload.user || {};
  const recipientEmail = String(payload.recipientEmail || payload.recipient?.email || payload.recipient?.recipientEmail || '').trim();
  const htmlText = normalizeText(body);
  const visibleText = normalizeText([bodyPlainText, body, sanitizeText(body)].filter(Boolean).join(' '));
  const fragments = extractHtmlFragments(body);
  const combinedText = [
    visibleText,
    fragments.headings.join(' '),
    fragments.paragraphs.join(' '),
    fragments.lists.join(' '),
    fragments.tableText.join(' '),
    fragments.links.join(' '),
    ctaText,
    ctaLink,
    subject,
    ...attachments.map((attachment) => `${attachment.name || ''} ${attachment.contentType || ''}`),
  ].filter(Boolean).join(' ');

  const tokens = tokenize(combinedText);
  const uniqueTokens = [...new Set(tokens)];
  const category = inferDocumentCategory(combinedText, attachments, ctaText, subject);
  const intent = inferIntent(category);
  const businessName = inferBusinessName(user, payload);
  const subjectPhrase = extractMeaningfulSubjectPhrase(fragments.headings, fragments.paragraphs, ctaText, subject);
  const departmentHint = inferDepartmentContext(combinedText);

  return {
    htmlBody: body,
    htmlText,
    visibleText,
    headings: fragments.headings,
    paragraphs: fragments.paragraphs,
    listItems: fragments.lists,
    tableText: fragments.tableText,
    links: fragments.links,
    ctaText,
    ctaLink,
    tokens: uniqueTokens,
    category,
    intent,
    businessName,
    subjectPhrase,
    departmentHint,
    recipientEmail,
    attachmentNames: attachments.map((attachment) => String(attachment.name || attachment.filename || '').trim()).filter(Boolean),
    selectionHints: {
      category,
      intent,
      businessName,
      recipientEmail,
      ctaText,
    },
  };
}

module.exports = {
  analyzeEmailContent,
  decodeHtmlEntities,
  sanitizeText,
  normalizeText,
  inferDocumentCategory,
  inferIntent,
  selectBestBodyPhrase,
};
