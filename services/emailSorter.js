const dns = require('node:dns').promises;
const { domainToASCII } = require('node:url');

const PROVIDER_DEFINITIONS = [
  'Hotmail', 'Office365', 'Outlook', 'Yahoo', 'Yahoo Business', 'Gmail', 'Google Workspace',
  '163', '1and1', '263', 'Aliyun', 'Amazon', 'Anazana', 'AOL', 'ARSMTP', 'Aruba', 'Att.Net',
  'Barracuda', 'CN4E', 'Comcast', 'Coremail', 'Coxmail', 'DomainLocalHost', 'Earthlink',
  'Global Mail', 'GMX', 'Godaddy', 'Godaddy Office', 'Hibox', 'Hinet', 'Hiworks', 'iCloud',
  'iinet', 'ionos', 'kundenserver', 'Mail.RU', 'Mailplug', 'Mimecast', 'Myweb', 'NameCheap',
  'Naver', 'NetEase', 'NetworkSolutions', 'Others', 'Protonmail', 'ProofPoint Hosted', 'qq',
  'RackSpace', 'Rediffmailpro', 'Register.it', 'rr', 'Serviciodecorreo', 'Sina Mail', 'Strato',
  'Synaq', 'Yandex', 'Yizhigh(er', 'Zimbra Hosted', 'Zmail', 'Serverdata', 'Worksmobile',
].map((name) => ({
  name,
  category: ['Barracuda', 'Mimecast', 'ProofPoint Hosted'].includes(name)
    ? 'Email security gateway'
    : 'Mail hosting / provider',
}));

const EMAIL_PATTERN = /^[^\s@<>(),;:\\"\[\]]+@[^\s@<>(),;:\\"\[\]]+\.[^\s@<>(),;:\\"\[\]]+$/;
const DEFINITION_VERSION = 1;

function normalizeEmailAddress(value) {
  const originalEmail = String(value || '').trim();
  const normalizedInput = originalEmail.replace(/\s*@\s*/g, '@');
  const atIndex = normalizedInput.lastIndexOf('@');
  if (atIndex <= 0 || !EMAIL_PATTERN.test(normalizedInput)) {
    return { originalEmail, email: originalEmail.toLowerCase(), domain: '', valid: false };
  }
  const localPart = normalizedInput.slice(0, atIndex);
  const domain = domainToASCII(normalizedInput.slice(atIndex + 1).toLowerCase());
  if (!domain || domain.length > 253 || domain.split('.').some((label) => !label || label.length > 63)) {
    return { originalEmail, email: originalEmail.toLowerCase(), domain: '', valid: false };
  }
  return {
    originalEmail,
    email: `${localPart.toLowerCase()}@${domain}`,
    domain,
    valid: true,
  };
}

function classifyMx(domain, mxRecords) {
  const normalizedDomain = domain.toLowerCase();
  const hosts = mxRecords.map((record) => String(record.exchange || '').toLowerCase().replace(/\.$/, ''));

  if (['gmail.com', 'googlemail.com'].includes(normalizedDomain)) {
    return { provider: 'Gmail', providerCategory: 'Consumer mailbox provider', confidence: 'Confirmed', evidence: 'Public Gmail domain with MX records.' };
  }
  if (['outlook.com', 'hotmail.com', 'live.com', 'msn.com'].includes(normalizedDomain)) {
    return { provider: 'Outlook', providerCategory: 'Consumer mailbox provider', confidence: 'Confirmed', evidence: 'Known Microsoft consumer mail domain with MX records.' };
  }
  if (['yahoo.com', 'yahoo.co.uk', 'yahoo.ca', 'ymail.com', 'rocketmail.com'].includes(normalizedDomain)) {
    return { provider: 'Yahoo', providerCategory: 'Consumer mailbox provider', confidence: 'Confirmed', evidence: 'Known Yahoo consumer mail domain with MX records.' };
  }
  if (['aol.com', 'aim.com'].includes(normalizedDomain)
    || hosts.includes('mx-aol.mail.gm0.yahoodns.net')) {
    return { provider: 'AOL', providerCategory: 'Consumer mailbox provider', confidence: 'Confirmed', evidence: 'Known AOL domain or AOL-associated MX hostname.' };
  }
  if (['icloud.com', 'me.com', 'mac.com'].includes(normalizedDomain)
    || hosts.some((host) => host.endsWith('.mail.icloud.com'))) {
    return { provider: 'iCloud', providerCategory: 'Consumer mailbox provider', confidence: 'Confirmed', evidence: 'Apple iCloud MX infrastructure.' };
  }
  if (['proton.me', 'protonmail.com', 'protonmail.ch', 'pm.me'].includes(normalizedDomain)
    || hosts.some((host) => host === 'mail.protonmail.ch' || host.endsWith('.protonmail.ch'))) {
    return { provider: 'Protonmail', providerCategory: 'Mailbox provider', confidence: 'Confirmed', evidence: 'Proton Mail MX infrastructure.' };
  }
  if (hosts.some((host) => host.endsWith('.mail.protection.outlook.com'))) {
    return { provider: 'Office365', providerCategory: 'Hosted mail infrastructure', confidence: 'Confirmed', evidence: 'MX hostname is within Microsoft Exchange Online Protection.' };
  }
  if (hosts.some((host) => /^mx\d?\.zoho\.(com|eu|in|com\.cn)$/.test(host))) {
    return { provider: 'Zoho Mail', providerCategory: 'Hosted mail infrastructure', confidence: 'Confirmed', evidence: 'MX hostname matches a known Zoho Mail MX endpoint.' };
  }
  if (hosts.some((host) => host === 'aspmx.l.google.com' || host.endsWith('.google.com'))) {
    return { provider: 'Google Workspace', providerCategory: 'Hosted mail infrastructure', confidence: 'Confirmed', evidence: 'MX hostname is within Google mail infrastructure.' };
  }
  if (hosts.some((host) => host.endsWith('.yahoodns.net'))) {
    return { provider: 'Yahoo Business', providerCategory: 'Hosted mail infrastructure', confidence: 'Probable', evidence: 'MX hostname is within Yahoo DNS mail infrastructure; mailbox host arrangement may differ.' };
  }
  if (hosts.some((host) => host.endsWith('.secureserver.net'))) {
    return { provider: 'Godaddy', providerCategory: 'Mail infrastructure', confidence: 'Probable', evidence: 'GoDaddy-associated MX hostname; this alone cannot distinguish the mailbox host from a relay.' };
  }
  return {
    provider: null,
    providerCategory: null,
    confidence: 'Unknown',
    evidence: 'MX records found, but no verified provider rule matched.',
  };
}

function createAbortError() {
  const error = new Error('DNS MX lookup was cancelled');
  error.code = 'ABORT_ERR';
  return error;
}

function withTimeout(promise, timeoutMs, onInterrupt, signal) {
  let timer;
  let abortHandler;
  const interrupted = new Promise((_, reject) => {
    if (signal?.aborted) {
      onInterrupt();
      reject(createAbortError());
      return;
    }
    if (signal) {
      abortHandler = () => {
        onInterrupt();
        reject(createAbortError());
      };
      signal.addEventListener('abort', abortHandler, { once: true });
    }
    timer = setTimeout(() => {
      onInterrupt();
      const error = new Error('DNS MX lookup timed out');
      error.code = 'ETIMEDOUT';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([
    promise,
    interrupted,
  ]).finally(() => {
    clearTimeout(timer);
    if (abortHandler) signal.removeEventListener('abort', abortHandler);
  });
}

async function lookupDomainMx(domain, timeoutMs = 5000, signal) {
  if (signal?.aborted) throw createAbortError();
  const resolver = new dns.Resolver();
  try {
    const records = await withTimeout(resolver.resolveMx(domain), timeoutMs, () => resolver.cancel(), signal);
    const mxRecords = records
      .map((record) => ({ exchange: String(record.exchange || '').toLowerCase().replace(/\.$/, ''), priority: Number(record.priority) }))
      .sort((left, right) => left.priority - right.priority);

    if (mxRecords.some((record) => record.exchange === '')) {
      return { domain, mxRecords, dnsStatus: 'Null MX', provider: null, providerCategory: null, confidence: 'Unknown', evidence: 'Domain publishes a Null MX record and does not accept email.' };
    }
    if (!mxRecords.length) {
      return { domain, mxRecords: [], dnsStatus: 'No MX Record', provider: null, providerCategory: null, confidence: 'Unknown', evidence: 'No MX records were returned.' };
    }
    return {
      domain,
      mxRecords,
      dnsStatus: 'Valid MX Found',
      ...classifyMx(domain, mxRecords),
    };
  } catch (error) {
    if (signal?.aborted || error?.code === 'ABORT_ERR') throw error;
    const code = error?.code || '';
    const temporary = ['EAI_AGAIN', 'ETIMEOUT', 'ETIMEDOUT', 'ECONNREFUSED', 'ESERVFAIL'].includes(code);
    const notFound = ['ENOTFOUND', 'ENODATA', 'NXDOMAIN'].includes(code);
    return {
      domain,
      mxRecords: [],
      dnsStatus: temporary ? 'Temporary DNS Failure' : notFound ? (code === 'ENODATA' ? 'No MX Record' : 'Invalid Domain') : 'DNS Error',
      provider: null,
      providerCategory: null,
      confidence: 'Unknown',
      evidence: temporary ? 'DNS resolver returned a temporary failure; retry later.' : notFound ? 'DNS does not provide an MX answer for this domain.' : 'DNS MX lookup failed.',
      errorCode: code || 'UNKNOWN',
    };
  }
}

module.exports = {
  DEFINITION_VERSION,
  PROVIDER_DEFINITIONS,
  classifyMx,
  lookupDomainMx,
  normalizeEmailAddress,
};
