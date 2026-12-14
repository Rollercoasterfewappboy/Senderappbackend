import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const dns = require('node:dns').promises;
const { PROVIDER_DEFINITIONS, classifyMx, lookupDomainMx, normalizeEmailAddress } = require('../services/emailSorter.js');
const { generateLicenseKey, hashLicenseKey, maskLicenseKey } = require('../services/sorterLicensing.js');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Email Sorter provider evidence', () => {
  it('keeps the complete visible catalogue from the supplied requirements', () => {
    expect(PROVIDER_DEFINITIONS).toHaveLength(61);
    expect(PROVIDER_DEFINITIONS.map((provider) => provider.name)).toContain('Worksmobile');
    expect(PROVIDER_DEFINITIONS.map((provider) => provider.name)).toContain('Zimbra Hosted');
  });

  it('normalizes the lookup address while preserving the original imported value', () => {
    expect(normalizeEmailAddress(' Alice@Example.COM ')).toEqual({
      originalEmail: 'Alice@Example.COM',
      email: 'alice@example.com',
      domain: 'example.com',
      valid: true,
    });
    expect(normalizeEmailAddress(' ALICE @ Example.COM ')).toMatchObject({
      email: 'alice@example.com',
      valid: true,
    });
    expect(normalizeEmailAddress('not-an-email').valid).toBe(false);
  });

  it('classifies known MX infrastructure and does not infer a provider from a security gateway', () => {
    expect(classifyMx('custom.example', [{ exchange: 'tenant.mail.protection.outlook.com' }])).toMatchObject({
      provider: 'Office365',
      confidence: 'Confirmed',
    });
    expect(classifyMx('client.example', [{ exchange: 'mx1.proofpoint.com' }])).toMatchObject({
      provider: null,
      confidence: 'Unknown',
    });
    expect(classifyMx('aol.com', [{ exchange: 'mx.aol.com' }])).toMatchObject({ provider: 'AOL' });
    expect(classifyMx('customer.example', [{ exchange: 'mx2.zoho.com' }])).toMatchObject({ provider: 'Zoho Mail' });
  });

  it('keeps no-MX, null-MX and temporary DNS outcomes distinct', async () => {
    vi.spyOn(dns, 'resolveMx').mockResolvedValueOnce([]);
    await expect(lookupDomainMx('nomx.example')).resolves.toMatchObject({ dnsStatus: 'No MX Record' });

    vi.spyOn(dns, 'resolveMx').mockResolvedValueOnce([{ exchange: '.', priority: 0 }]);
    await expect(lookupDomainMx('nullmx.example')).resolves.toMatchObject({ dnsStatus: 'Null MX' });

    vi.spyOn(dns, 'resolveMx').mockRejectedValueOnce(Object.assign(new Error('temporary'), { code: 'EAI_AGAIN' }));
    await expect(lookupDomainMx('temporary.example')).resolves.toMatchObject({ dnsStatus: 'Temporary DNS Failure' });
  });
});

describe('Sorter one-time license key primitives', () => {
  it('generates unpredictable, normalized, hash-only license storage values', () => {
    const first = generateLicenseKey();
    const second = generateLicenseKey();
    expect(first).not.toBe(second);
    expect(first).toMatch(/^ESPM-[A-F0-9]{48}$/);
    expect(hashLicenseKey(` ${first.toLowerCase()} `)).toBe(hashLicenseKey(first));
    expect(maskLicenseKey(first)).not.toContain(first.slice(9, -4));
  });
});
