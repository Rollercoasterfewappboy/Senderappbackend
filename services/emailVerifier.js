const dns = require('node:dns').promises;
const { lookupDomainMx, normalizeEmailAddress } = require('./emailSorter.js');

const ROLE_PREFIXES = new Set([
  'abuse', 'admin', 'billing', 'careers', 'contact', 'help', 'info', 'jobs',
  'noc', 'office', 'postmaster', 'privacy', 'sales', 'security', 'service',
  'support', 'team', 'webmaster',
]);

const DISPOSABLE_DOMAIN_VERSION = '2026-12-13.1';
const DISPOSABLE_DOMAINS = new Set([
  '10minutemail.com',
  'burnermail.io',
  'discard.email',
  'disposablemail.com',
  'dispostable.com',
  'dropmail.me',
  'emailfake.com',
  'emailondeck.com',
  'fakeinbox.com',
  'getairmail.com',
  'getnada.com',
  'guerrillamail.com',
  'guerrillamailblock.com',
  'grr.la',
  'inboxkitten.com',
  'mailcatch.com',
  'maildrop.cc',
  'mailinator.com',
  'mailnesia.com',
  'mailnull.com',
  'mailpoof.com',
  'mintemail.com',
  'mohmal.com',
  'mytemp.email',
  'sharklasers.com',
  'spambox.us',
  'spam4.me',
  'tempmail.com',
  'tempmailo.com',
  'tempail.com',
  'temp-mail.org',
  'tempr.email',
  'throwawaymail.com',
  'trashmail.com',
  'trashmail.me',
  'trashmail.net',
  'trashmail.org',
  'yopmail.com',
]);

const DNS_TIMEOUT_MS = 4000;
const DNS_CACHE_LIMIT = 5000;
const DNS_CACHE = new Map();
const SMTP_PORT_STATUS = {
  25: 'Not Tested — active SMTP probing disabled',
  465: 'Not Tested — active SMTP probing disabled',
  587: 'Not Tested — active SMTP probing disabled',
  2525: 'Not Tested — active SMTP probing disabled',
};

function isTemporaryDnsError(code) {
  return ['EAI_AGAIN', 'ETIMEOUT', 'ETIMEDOUT', 'ECONNREFUSED', 'ESERVFAIL'].includes(code);
}

function createAbortError() {
  const error = new Error('DNS verification was cancelled');
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    if (ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForRetry(ms, options) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    throwIfAborted(options.signal);
    if (options.shouldCancel && await options.shouldCancel()) throw createAbortError();
    await wait(Math.min(250, deadline - Date.now()), options.signal);
  }
}

function withTimeout(promise, timeoutMs = DNS_TIMEOUT_MS, signal, onInterrupt = () => {}) {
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
      reject(Object.assign(new Error('DNS query timed out'), { code: 'ETIMEDOUT' }));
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

async function safeResolve(resolve, signal) {
  const resolver = new dns.Resolver();
  try {
    throwIfAborted(signal);
    const records = await withTimeout(
      Promise.resolve().then(() => resolve(resolver)),
      DNS_TIMEOUT_MS,
      signal,
      () => resolver.cancel(),
    );
    return { records, errorCode: null };
  } catch (error) {
    if (signal?.aborted || error?.code === 'ABORT_ERR') throw error;
    return { records: [], errorCode: error?.code || 'UNKNOWN' };
  }
}

async function allOrWaitForCancellation(promises, signal) {
  try {
    return await Promise.all(promises);
  } catch (error) {
    if (signal?.aborted || error?.code === 'ABORT_ERR') await Promise.allSettled(promises);
    throw error;
  }
}

function cacheLifetimeMs(dnsRecords) {
  const ttls = [...dnsRecords.a, ...dnsRecords.aaaa]
    .map((record) => Number(record.ttl))
    .filter((ttl) => Number.isFinite(ttl) && ttl > 0);
  if (!ttls.length) return 60_000;
  return Math.max(1000, Math.min(60_000, Math.min(...ttls) * 1000));
}

function rememberDomain(domain, outcome, ttlMs) {
  if (DNS_CACHE.size >= DNS_CACHE_LIMIT) {
    const now = Date.now();
    for (const [key, entry] of DNS_CACHE) {
      if (entry.expiresAt <= now) DNS_CACHE.delete(key);
    }
    while (DNS_CACHE.size >= DNS_CACHE_LIMIT) {
      DNS_CACHE.delete(DNS_CACHE.keys().next().value);
    }
  }
  DNS_CACHE.set(domain, { outcome, expiresAt: Date.now() + ttlMs });
}

async function resolveDomainOnce(domain, signal) {
  throwIfAborted(signal);
  const mxOutcome = await lookupDomainMx(domain, DNS_TIMEOUT_MS, signal);
  const [a, aaaa, cname] = await allOrWaitForCancellation([
    safeResolve((resolver) => resolver.resolve4(domain, { ttl: true }), signal),
    safeResolve((resolver) => resolver.resolve6(domain, { ttl: true }), signal),
    safeResolve((resolver) => resolver.resolveCname(domain), signal),
  ], signal);
  const dnsRecords = {
    a: a.records,
    aaaa: aaaa.records,
    cname: cname.records,
    mxTargets: [],
  };
  const mxTargetResolution = await allOrWaitForCancellation((mxOutcome.mxRecords || [])
    .filter((record) => record.exchange)
    .slice(0, 2)
    .map(async (record) => {
      const [ipv4, ipv6] = await allOrWaitForCancellation([
        safeResolve((resolver) => resolver.resolve4(record.exchange, { ttl: true }), signal),
        safeResolve((resolver) => resolver.resolve6(record.exchange, { ttl: true }), signal),
      ], signal);
      const addresses = [
        ...ipv4.records.map((item) => typeof item === 'string' ? item : item.address),
        ...ipv6.records.map((item) => typeof item === 'string' ? item : item.address),
      ];
      const targetErrors = [ipv4.errorCode, ipv6.errorCode].filter(Boolean);
      const target = {
        exchange: record.exchange,
        status: addresses.length
          ? 'Resolved'
          : targetErrors.some(isTemporaryDnsError) ? 'Temporary DNS Failure'
            : targetErrors.length ? 'Unresolved' : 'Unknown',
        addresses,
      };
      dnsRecords.mxTargets.push(target);
      return target;
    }), signal);

  const hasAddressRecord = dnsRecords.a.length > 0 || dnsRecords.aaaa.length > 0;
  const hasDnsData = Boolean(
    hasAddressRecord || dnsRecords.cname.length || mxOutcome.mxRecords?.length,
  );
  const errorCodes = [a.errorCode, aaaa.errorCode, cname.errorCode].filter(Boolean);
  const hasTemporaryFailure = errorCodes.some(isTemporaryDnsError);
  const mxStatus = mxOutcome.dnsStatus === 'No MX Record' && hasAddressRecord
    ? 'Implicit MX (A/AAAA)'
    : mxOutcome.dnsStatus;
  const domainStatus = hasDnsData
    ? 'Valid'
    : mxOutcome.dnsStatus === 'Invalid Domain' && !hasTemporaryFailure
      ? 'Invalid'
      : 'Unknown';
  const dnsStatus = hasDnsData
    ? (hasTemporaryFailure ? 'Partial' : 'Resolved')
    : mxOutcome.dnsStatus === 'Invalid Domain' && !hasTemporaryFailure
      ? 'Invalid Domain'
      : hasTemporaryFailure || mxOutcome.dnsStatus === 'Temporary DNS Failure'
        ? 'Temporary DNS Failure'
        : 'DNS Error';

  const outcome = {
    ...mxOutcome,
    mxStatus,
    domainStatus,
    dnsStatus,
    dnsRecords,
    mxTargetResolution,
    mailServerAvailability: mxTargetResolution.some((target) => target.status === 'Resolved')
      ? 'DNS Target Resolved'
      : mxTargetResolution.some((target) => target.status === 'Temporary DNS Failure')
        ? 'DNS Target Resolution Inconclusive'
        : mxOutcome.dnsStatus === 'Valid MX Found' ? 'DNS Target Unresolved' : 'Not Applicable',
  };
  return outcome;
}

function isDisposableDomain(domain) {
  const normalized = String(domain || '').toLowerCase();
  for (const item of DISPOSABLE_DOMAINS) {
    if (normalized === item || normalized.endsWith(`.${item}`)) return true;
  }
  return false;
}

function isRoleBasedAddress(email) {
  const localPart = String(email || '').split('@')[0].toLowerCase().split('+')[0];
  return ROLE_PREFIXES.has(localPart);
}

function classifyEmailAddress(value, mxOutcome) {
  const parsed = normalizeEmailAddress(value);
  const disposable = parsed.valid ? isDisposableDomain(parsed.domain) : false;
  const roleBased = parsed.valid ? isRoleBasedAddress(parsed.email) : false;
  const result = {
    originalEmail: parsed.originalEmail,
    email: parsed.email,
    domain: parsed.domain,
    provider: mxOutcome?.provider || null,
    providerCategory: mxOutcome?.providerCategory || null,
    status: 'Unknown',
    syntaxStatus: parsed.valid ? 'Valid' : 'Invalid',
    mailboxExistence: 'Unconfirmed',
    verificationLevel: 'Not Established',
    domainStatus: 'Unknown',
    dnsStatus: 'Not Checked',
    mxStatus: 'Not Checked',
    mxRecords: [],
    dnsRecords: { a: [], aaaa: [], cname: [], mxTargets: [] },
    mxTargetResolution: [],
    mailServerAvailability: 'Not Probed',
    smtpStatus: 'Not Tested — active SMTP probing disabled',
    portStatus: { ...SMTP_PORT_STATUS },
    disposableStatus: parsed.valid ? (disposable ? 'Known Disposable' : 'Not Identified') : 'Unknown',
    disposableDatasetVersion: DISPOSABLE_DOMAIN_VERSION,
    roleBased,
    catchAllStatus: 'Not Determined — recipient probing disabled',
    authorizedSendingIpUsed: false,
    actualOutboundSourceIp: null,
    verificationMethod: 'Syntax + passive DNS/MX',
    reason: '',
    confidence: 'None',
    verifiedAt: new Date(),
  };

  if (!parsed.valid) {
    result.status = 'Invalid';
    result.reason = 'Malformed email address; syntax validation failed.';
    result.confidence = 'High';
    return result;
  }

  if (!mxOutcome) {
    result.reason = 'Domain DNS verification could not be completed.';
    return result;
  }

  const mxStatus = mxOutcome.mxStatus || mxOutcome.dnsStatus;
  result.domainStatus = mxOutcome.domainStatus || (
    mxStatus === 'Invalid Domain' ? 'Invalid'
      : mxStatus === 'Valid MX Found' || mxStatus === 'Null MX' ? 'Valid'
        : 'Unknown'
  );
  result.dnsStatus = mxOutcome.dnsStatus;
  result.mxStatus = mxStatus;
  result.mxRecords = mxOutcome.mxRecords || [];
  result.dnsRecords = mxOutcome.dnsRecords || result.dnsRecords;
  result.mxTargetResolution = mxOutcome.mxTargetResolution || [];
  result.mailServerAvailability = mxOutcome.mailServerAvailability || 'Not Probed';

  if (mxStatus === 'Invalid Domain') {
    result.status = result.domainStatus === 'Invalid' ? 'Invalid' : 'Risky';
    result.reason = result.domainStatus === 'Invalid'
      ? 'DNS reports that the email domain does not exist.'
      : 'DNS answers conflict: MX lookup says the domain is missing while other DNS records resolve.';
    result.confidence = result.domainStatus === 'Invalid' ? 'High' : 'Low';
    return result;
  }
  if (mxStatus === 'Null MX') {
    result.status = 'Invalid';
    result.domainStatus = 'Valid';
    result.reason = 'The domain publishes Null MX and does not accept email.';
    result.confidence = 'High';
    return result;
  }
  if (mxStatus === 'Temporary DNS Failure' || mxStatus === 'DNS Error') {
    result.reason = 'DNS lookup failed or was temporary; retry verification later.';
    return result;
  }

  const resolvedTargets = result.mxTargetResolution.filter((target) => target.status === 'Resolved').length;
  const unresolvedTargets = result.mxTargetResolution.filter((target) => target.status === 'Unresolved').length;
  const temporaryTargets = result.mxTargetResolution.filter((target) => target.status === 'Temporary DNS Failure').length;
  const mxTargetCount = result.mxRecords.filter((record) => record.exchange).length;
  const allMxTargetsChecked = result.mxTargetResolution.length === mxTargetCount;
  if (mxStatus === 'Valid MX Found' && allMxTargetsChecked && result.mxTargetResolution.length && !resolvedTargets) {
    if (temporaryTargets) {
      result.reason = 'MX hosts could not be resolved reliably because DNS lookup failed temporarily.';
      return result;
    }
    if (unresolvedTargets === result.mxTargetResolution.length) {
      result.status = 'Risky';
      result.confidence = 'Low';
      result.reason = 'MX records exist, but the checked mail hosts did not resolve to network addresses; mail routing may be misconfigured.';
      return result;
    }
  }

  if (disposable || roleBased) {
    result.verificationLevel = mxStatus === 'Valid MX Found' || mxStatus === 'Implicit MX (A/AAAA)'
      ? 'Domain Verified'
      : 'Not Established';
    result.status = 'Risky';
    result.confidence = 'Medium';
    result.reason = [
      disposable ? `Domain appears on local disposable dataset ${DISPOSABLE_DOMAIN_VERSION}.` : '',
      roleBased ? 'Address uses a role-based mailbox name.' : '',
      'Mailbox existence remains unconfirmed.',
    ].filter(Boolean).join(' ');
    return result;
  }
  if (mxStatus === 'No MX Record') {
    result.reason = 'No MX record or implicit A/AAAA mail route was established; mailbox existence remains unconfirmed.';
    result.confidence = 'Low';
    return result;
  }
  if (mxStatus === 'Valid MX Found' || mxStatus === 'Implicit MX (A/AAAA)') {
    result.status = 'Valid';
    result.verificationLevel = 'Domain Verified';
    result.confidence = 'Medium';
    result.reason = mxStatus === 'Valid MX Found'
      ? 'Valid syntax and MX mail routing were established. Individual mailbox existence remains unconfirmed.'
      : 'Valid syntax and implicit mail routing through the domain A/AAAA records were established. Individual mailbox existence remains unconfirmed.';
    return result;
  }

  result.confidence = 'Low';
  result.reason = 'Available DNS evidence is insufficient to establish usable mail routing; mailbox existence remains unconfirmed.';
  return result;
}

async function resolveDomain(domain, options = {}) {
  throwIfAborted(options.signal);
  const cached = DNS_CACHE.get(domain);
  if (cached && cached.expiresAt > Date.now()) return cached.outcome;
  if (cached) DNS_CACHE.delete(domain);

  const maxRetries = Number.isInteger(options.maxRetries)
    ? Math.max(0, Math.min(10, options.maxRetries))
    : 1;
  const retryDelayMs = Number.isInteger(options.retryDelayMs)
    ? Math.max(0, Math.min(30000, options.retryDelayMs))
    : 250;
  let outcome;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    throwIfAborted(options.signal);
    outcome = await resolveDomainOnce(domain, options.signal);
    throwIfAborted(options.signal);
    if (!['Temporary DNS Failure', 'DNS Error'].includes(outcome.mxStatus || outcome.dnsStatus)) break;
    if (attempt >= maxRetries) break;
    if (options.onRetry) await options.onRetry(attempt + 1, outcome);
    if (retryDelayMs) {
      await waitForRetry(Math.min(30000, retryDelayMs * (2 ** Math.min(attempt, 5))), options);
    }
  }

  if (!['Temporary DNS Failure', 'DNS Error'].includes(outcome.mxStatus || outcome.dnsStatus)
    && !['Temporary DNS Failure', 'DNS Error'].includes(outcome.dnsStatus)) {
    rememberDomain(domain, outcome, cacheLifetimeMs(outcome.dnsRecords || { a: [], aaaa: [] }));
  }
  return outcome;
}

async function lookupDomainMxWithRetry(domain, options = {}) {
  return resolveDomain(domain, options);
}

function clearDomainDnsCache() {
  DNS_CACHE.clear();
}

module.exports = {
  DISPOSABLE_DOMAIN_VERSION,
  classifyEmailAddress,
  clearDomainDnsCache,
  isDisposableDomain,
  isRoleBasedAddress,
  lookupDomainMxWithRetry,
};
