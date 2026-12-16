import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const dns = require('node:dns').promises;
const {
  classifyEmailAddress,
  clearDomainDnsCache,
  isDisposableDomain,
  isRoleBasedAddress,
  lookupDomainMxWithRetry,
} = require('../services/emailVerifier.js');

afterEach(() => {
  vi.restoreAllMocks();
  clearDomainDnsCache();
});

describe('Advanced Email Verifier passive checks', () => {
  it('rejects malformed addresses before performing domain checks', () => {
    expect(classifyEmailAddress('not-an-address', null)).toMatchObject({
      status: 'Invalid',
      syntaxStatus: 'Invalid',
      mailboxExistence: 'Unconfirmed',
      smtpStatus: 'Not Tested — active SMTP probing disabled',
    });
  });

  it('classifies usable MX routing as domain-verified without claiming mailbox existence', () => {
    const result = classifyEmailAddress('person@example.com', {
      dnsStatus: 'Valid MX Found',
      mxStatus: 'Valid MX Found',
      domainStatus: 'Valid',
      mxRecords: [{ exchange: 'mx.example.com', priority: 10 }],
    });
    expect(result).toMatchObject({
      status: 'Valid',
      verificationLevel: 'Domain Verified',
      domainStatus: 'Valid',
      mailboxExistence: 'Unconfirmed',
      catchAllStatus: 'Not Determined — recipient probing disabled',
      smtpStatus: 'Not Tested — active SMTP probing disabled',
      confidence: 'Medium',
    });
    expect(result.reason).toMatch(/mailbox existence remains unconfirmed/i);
  });

  it('recognizes implicit MX only when an address record establishes the fallback route', async () => {
    vi.spyOn(dns, 'resolveMx').mockRejectedValue(Object.assign(new Error('no MX'), { code: 'ENODATA' }));
    vi.spyOn(dns, 'resolve4').mockResolvedValue([{ address: '192.0.2.10', ttl: 30 }]);
    vi.spyOn(dns, 'resolve6').mockRejectedValue(Object.assign(new Error('no AAAA'), { code: 'ENODATA' }));
    vi.spyOn(dns, 'resolveCname').mockRejectedValue(Object.assign(new Error('no CNAME'), { code: 'ENODATA' }));

    const outcome = await lookupDomainMxWithRetry('implicit.example');
    expect(outcome).toMatchObject({ mxStatus: 'Implicit MX (A/AAAA)', domainStatus: 'Valid' });
    expect(classifyEmailAddress('person@implicit.example', outcome)).toMatchObject({
      status: 'Valid',
      verificationLevel: 'Domain Verified',
      mailboxExistence: 'Unconfirmed',
    });
  });

  it('does not call an address valid when MX hosts fail to resolve', () => {
    expect(classifyEmailAddress('person@example.com', {
      dnsStatus: 'Resolved',
      mxStatus: 'Valid MX Found',
      domainStatus: 'Valid',
      mxRecords: [{ exchange: 'missing.example.com', priority: 10 }],
      mxTargetResolution: [{ exchange: 'missing.example.com', status: 'Unresolved', addresses: [] }],
    })).toMatchObject({
      status: 'Risky',
      verificationLevel: 'Not Established',
      mailboxExistence: 'Unconfirmed',
      confidence: 'Low',
    });
  });

  it('flags known disposable domains and common role-based local parts as risky signals', () => {
    expect(isDisposableDomain('mailinator.com')).toBe(true);
    expect(isDisposableDomain('sub.yopmail.com')).toBe(true);
    expect(isRoleBasedAddress('support+queue@example.com')).toBe(true);
    expect(classifyEmailAddress('info@example.com', {
      dnsStatus: 'Valid MX Found',
      mxRecords: [{ exchange: 'mx.example.com', priority: 10 }],
    })).toMatchObject({ status: 'Risky', roleBased: true, mailboxExistence: 'Unconfirmed' });
    expect(classifyEmailAddress('person@mailinator.com', {
      dnsStatus: 'Valid MX Found',
      mxRecords: [{ exchange: 'mx.mailinator.com', priority: 10 }],
    })).toMatchObject({ status: 'Risky', disposableStatus: 'Known Disposable' });
  });

  it('distinguishes confirmed invalid DNS from transient DNS failures', () => {
    expect(classifyEmailAddress('person@example.com', {
      dnsStatus: 'Null MX',
      mxRecords: [{ exchange: '', priority: 0 }],
    })).toMatchObject({ status: 'Invalid', domainStatus: 'Valid' });
    expect(classifyEmailAddress('person@example.com', {
      dnsStatus: 'Temporary DNS Failure',
      mxStatus: 'Temporary DNS Failure',
      mxRecords: [],
    })).toMatchObject({ status: 'Unknown', domainStatus: 'Unknown' });
  });

  it('retries a temporary DNS MX failure once', async () => {
    vi.spyOn(dns, 'resolveMx')
      .mockRejectedValueOnce(Object.assign(new Error('temporary'), { code: 'EAI_AGAIN' }))
      .mockResolvedValueOnce([{ exchange: 'mx.example.com', priority: 10 }]);
    vi.spyOn(dns, 'resolve4').mockResolvedValue([{ address: '192.0.2.10', ttl: 30 }]);
    vi.spyOn(dns, 'resolve6').mockRejectedValue(Object.assign(new Error('no AAAA'), { code: 'ENODATA' }));
    vi.spyOn(dns, 'resolveCname').mockRejectedValue(Object.assign(new Error('no CNAME'), { code: 'ENODATA' }));
    await expect(lookupDomainMxWithRetry('example.com')).resolves.toMatchObject({
      dnsStatus: 'Resolved',
      mxStatus: 'Valid MX Found',
      domainStatus: 'Valid',
      mailServerAvailability: 'DNS Target Resolved',
    });
    await lookupDomainMxWithRetry('example.com');
    expect(dns.resolveMx).toHaveBeenCalledTimes(2);
  });

  it('does not cache temporary DNS failures as settled domain results', async () => {
    vi.spyOn(dns, 'resolveMx').mockRejectedValue(Object.assign(new Error('temporary'), { code: 'EAI_AGAIN' }));
    vi.spyOn(dns, 'resolve4').mockRejectedValue(Object.assign(new Error('temporary'), { code: 'EAI_AGAIN' }));
    vi.spyOn(dns, 'resolve6').mockRejectedValue(Object.assign(new Error('temporary'), { code: 'EAI_AGAIN' }));
    vi.spyOn(dns, 'resolveCname').mockRejectedValue(Object.assign(new Error('temporary'), { code: 'EAI_AGAIN' }));

    await expect(lookupDomainMxWithRetry('temporary.example')).resolves.toMatchObject({
      dnsStatus: 'Temporary DNS Failure',
      mxStatus: 'Temporary DNS Failure',
    });
    await lookupDomainMxWithRetry('temporary.example');
    expect(dns.resolveMx).toHaveBeenCalledTimes(4);
  });
});
