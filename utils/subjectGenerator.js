const { analyzeEmailContent, selectBestBodyPhrase } = require('./emailContentAnalysis.js');

const SUBJECT_MODES = {
  MANUAL: 'Manual',
  PREVIEW: 'Preview',
  HIDDEN: 'Hidden',
};

const sanitizeText = (text) => {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/&nbsp;|&amp;|&lt;|&gt;|&quot;|&#39;/g, ' ')
    .trim();
};

const normalizeSubject = (subject) => {
  if (!subject || typeof subject !== 'string') return '';
  let value = subject.trim();
  value = value.replace(/[\r\n]+/g, ' ');
  value = value.replace(/\s+/g, ' ');
  value = value.replace(/\s*[-–—]\s*/g, ' - ');
  value = value.replace(/\s*[:]\s*/g, ': ');
  value = value.replace(/\s*\.\.\.\s*/g, '... ');
  value = value.replace(/\s+\?\s+/g, '? ');
  value = value.replace(/\s+!\s+/g, '! ');
  value = value.trim();

  if (value.length > 180) {
    value = value.slice(0, 177).trimEnd();
    value = value.replace(/\s+[\w-]+$/g, '');
    value = value.trim();
    if (value.endsWith('.')) {
      value = value.slice(0, -1).trimEnd();
    }
    if (value.length > 180) {
      value = `${value.slice(0, 177).trimEnd()}...`;
    }
  }

  return value.trim();
};

const extractLower = (text) => sanitizeText(text).toLowerCase();

const includesAny = (text, keywords) => {
  if (!text) return false;
  return keywords.some((keyword) => text.includes(keyword));
};

const extractInvoiceNumber = (value) => {
  if (!value) return null;
  const patterns = [
    /invoice[_-]?(\d{2,})/i,
    /(inv)[_-]?(\d{2,})/i,
    /invoice\s*#?\s*(\d{2,})/i,
    /#?\s*(inv|invoice)\s*[-:]?\s*(\d{2,})/i,
    /(\d{4}[\-_]\d{3,})/,
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match) {
      return match[1] || match[2];
    }
  }
  return null;
};

const extractOrderNumber = (value) => {
  if (!value) return null;
  const patterns = [
    /order[_-]?(\d{2,})/i,
    /order\s*#?\s*(\d{2,})/i,
    /ordernumber[_-]?(\d{2,})/i,
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match) {
      return match[1];
    }
  }
  return null;
};

const detectAttachmentCategory = (filename, contentType) => {
  if (!filename) return null;
  const name = filename.toLowerCase();
  if (includesAny(name, ['invoice', 'bill', 'statement'])) return 'invoice';
  if (includesAny(name, ['receipt', 'payment-receipt', 'payment_receipt'])) return 'receipt';
  if (includesAny(name, ['order', 'purchase-order', 'po'])) return 'order';
  if (includesAny(name, ['proposal', 'pitch', 'offer'])) return 'proposal';
  if (includesAny(name, ['quote', 'quotation'])) return 'quotation';
  if (includesAny(name, ['contract', 'agreement'])) return 'contract';
  if (includesAny(name, ['report', 'analytics', 'summary'])) return 'report';
  if (contentType) {
    if (contentType.includes('pdf')) return 'document';
    if (contentType.includes('spreadsheet')) return 'report';
  }
  return null;
};

const inferBusinessName = (businessInfo, fromName, fromEmail) => {
  if (businessInfo && businessInfo.businessName) {
    return sanitizeText(businessInfo.businessName);
  }
  if (fromName) return sanitizeText(fromName);
  if (fromEmail) {
    const domain = String(fromEmail).split('@')[1];
    if (domain) {
      const parts = domain.split('.');
      return sanitizeText(parts[0] || fromEmail);
    }
    return sanitizeText(fromEmail);
  }
  return 'Our Company';
};

const reduceToKeyword = (text, candidate) => {
  if (!text || !candidate) return false;
  return text.includes(candidate.toLowerCase());
};

function buildEffectiveAnalysis({ body, bodyPlainText, attachments, ctaText, ctaLink, fromName, fromEmail, businessInfo, analysis: explicitAnalysis }) {
  const computedAnalysis = analyzeEmailContent({
    body,
    bodyPlainText,
    attachments,
    ctaText,
    ctaLink,
    fromName,
    fromEmail,
    user: { businessInfo },
  });

  if (!explicitAnalysis || typeof explicitAnalysis !== 'object') return computedAnalysis;

  const explicitHeadings = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'headings') ? explicitAnalysis.headings : undefined;
  const explicitParagraphs = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'paragraphs') ? explicitAnalysis.paragraphs : undefined;
  const explicitListItems = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'listItems') ? explicitAnalysis.listItems : undefined;
  const explicitTableText = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'tableText') ? explicitAnalysis.tableText : undefined;
  const explicitLinks = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'links') ? explicitAnalysis.links : undefined;
  const explicitCtaText = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'ctaText') ? explicitAnalysis.ctaText : undefined;
  const explicitCtaLink = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'ctaLink') ? explicitAnalysis.ctaLink : undefined;
  const explicitTokens = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'tokens') ? explicitAnalysis.tokens : undefined;
  const explicitAttachmentNames = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'attachmentNames') ? explicitAnalysis.attachmentNames : undefined;
  const explicitSubjectPhrase = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'subjectPhrase') ? explicitAnalysis.subjectPhrase : undefined;
  const explicitVisibleText = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'visibleText') ? explicitAnalysis.visibleText : undefined;
  const explicitHtmlText = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'htmlText') ? explicitAnalysis.htmlText : undefined;
  const explicitDepartmentHint = Object.prototype.hasOwnProperty.call(explicitAnalysis || {}, 'departmentHint') ? explicitAnalysis.departmentHint : undefined;

  return {
    ...computedAnalysis,
    ...explicitAnalysis,
    category: explicitAnalysis.category || computedAnalysis.category || 'general',
    intent: explicitAnalysis.intent || computedAnalysis.intent || 'general',
    businessName: explicitAnalysis.businessName || computedAnalysis.businessName || inferBusinessName(businessInfo, fromName, fromEmail),
    visibleText: explicitVisibleText || explicitHtmlText || explicitAnalysis.htmlText || explicitAnalysis.body || computedAnalysis.visibleText || '',
    htmlText: explicitHtmlText || computedAnalysis.htmlText || '',
    headings: explicitHeadings !== undefined ? explicitHeadings : (computedAnalysis.headings || []),
    paragraphs: explicitParagraphs !== undefined ? explicitParagraphs : (computedAnalysis.paragraphs || []),
    listItems: explicitListItems !== undefined ? explicitListItems : (computedAnalysis.listItems || []),
    tableText: explicitTableText !== undefined ? explicitTableText : (computedAnalysis.tableText || []),
    links: explicitLinks !== undefined ? explicitLinks : (computedAnalysis.links || []),
    ctaText: explicitCtaText !== undefined ? explicitCtaText : (computedAnalysis.ctaText || ''),
    ctaLink: explicitCtaLink !== undefined ? explicitCtaLink : (computedAnalysis.ctaLink || ''),
    tokens: explicitTokens !== undefined ? explicitTokens : (computedAnalysis.tokens || []),
    attachmentNames: explicitAttachmentNames !== undefined ? explicitAttachmentNames : (computedAnalysis.attachmentNames || []),
    subjectPhrase: explicitSubjectPhrase !== undefined ? explicitSubjectPhrase : (computedAnalysis.subjectPhrase || ''),
    departmentHint: explicitDepartmentHint || explicitAnalysis.departmentHint || explicitAnalysis.category || explicitAnalysis.intent || computedAnalysis.departmentHint || computedAnalysis.category || computedAnalysis.intent || 'general',
    selectionHints: {
      ...computedAnalysis.selectionHints,
      ...(explicitAnalysis.selectionHints || {}),
      category: explicitAnalysis.category || computedAnalysis.category || 'general',
      intent: explicitAnalysis.intent || computedAnalysis.intent || 'general',
      businessName: explicitAnalysis.businessName || computedAnalysis.businessName || inferBusinessName(businessInfo, fromName, fromEmail),
      recipientEmail: explicitAnalysis.recipientEmail || computedAnalysis.recipientEmail || '',
      ctaText: explicitCtaText !== undefined ? explicitCtaText : (computedAnalysis.ctaText || ''),
      subjectPhrase: explicitSubjectPhrase !== undefined ? explicitSubjectPhrase : (computedAnalysis.subjectPhrase || ''),
      departmentHint: explicitDepartmentHint || explicitAnalysis.departmentHint || explicitAnalysis.category || explicitAnalysis.intent || computedAnalysis.departmentHint || computedAnalysis.category || computedAnalysis.intent || 'general',
    },
  };
}

function extractHeadingCandidates(value) {
  if (!value || typeof value !== 'string') return [];
  const matches = value.matchAll(/<(h[1-6]|title)\b[^>]*>([\s\S]*?)<\/\1>/gi);
  return Array.from(matches)
    .map((match) => normalizeSubject(match[2]))
    .filter(Boolean);
}

function getSubjectPhraseFromAnalysis(analysis) {
  const explicitSubjectPhrase = analysis?.subjectPhrase || analysis?.selectionHints?.subjectPhrase || '';
  if (explicitSubjectPhrase) {
    return normalizeSubject(explicitSubjectPhrase);
  }

  const selectedPhrase = selectBestBodyPhrase({
    headings: Array.isArray(analysis?.headings) ? analysis.headings : [],
    paragraphs: Array.isArray(analysis?.paragraphs) ? analysis.paragraphs : [],
    ctaText: analysis?.ctaText || '',
    subject: analysis?.subject || '',
    visibleText: analysis?.visibleText || analysis?.htmlText || analysis?.htmlBody || '',
  });

  return normalizeSubject(selectedPhrase || '');
}

const fixTitleCasing = (subject) => {
  if (!subject) return '';
  const smallWords = ['and', 'or', 'the', 'a', 'an', 'from', 'to', 'of', 'for', 'in', 'on', 'with', 'by', 'at'];
  const words = subject.split(' ');
  return words
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (index !== 0 && smallWords.includes(lower)) {
        return lower;
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ')
    .replace(/\s+([:!-])/g, '$1')
    .trim();
};


const generateProfessionalSubject = ({
  body,
  bodyPlainText,
  attachments,
  ctaText,
  ctaLink,
  fromName,
  fromEmail,
  businessInfo,
  analysis: explicitAnalysis,
}) => {
  const analysis = buildEffectiveAnalysis({
    body,
    bodyPlainText,
    attachments,
    ctaText,
    ctaLink,
    fromName,
    fromEmail,
    businessInfo,
    analysis: explicitAnalysis,
  });

  const subjectFromPhrase = getSubjectPhraseFromAnalysis(analysis);
  const normalized = normalizeSubject(subjectFromPhrase || analysis?.visibleText || analysis?.htmlText || '');

  if (normalized) {
    return normalized;
  }

  const fallback = 'Email Update';
  return normalizeSubject(fallback);
};

const getSubjectModeFromString = (mode) => {
  if (!mode || typeof mode !== 'string') return SUBJECT_MODES.MANUAL;
  const cleaned = mode.trim().toLowerCase();
  if (cleaned === 'preview' || cleaned === 'preview auto-generate' || cleaned === 'preview_auto_generate' || cleaned === 'preview_autogenerate') {
    return SUBJECT_MODES.PREVIEW;
  }
  if (cleaned === 'hidden' || cleaned === 'hidden auto-generate' || cleaned === 'hidden_auto_generate' || cleaned === 'hiddenautogenerate') {
    return SUBJECT_MODES.HIDDEN;
  }
  return SUBJECT_MODES.MANUAL;
};

module.exports = {
  SUBJECT_MODES,
  getSubjectModeFromString,
  generateProfessionalSubject,
  normalizeSubject,
};
