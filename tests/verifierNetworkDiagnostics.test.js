import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const axios = require('axios');
const { getVerifierNetworkDiagnostics } = require('../services/verifierNetworkDiagnostics.js');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Advanced Email Verifier network diagnostics', () => {
  it('reports the verifier HTTPS egress separately from Sending IP and configured DNS resolvers', async () => {
    vi.spyOn(axios, 'get').mockResolvedValue({ data: { ip: '8.8.8.8' } });

    const diagnostics = await getVerifierNetworkDiagnostics('1.1.1.1');

    expect(diagnostics).toMatchObject({
      authorizedSendingIp: '1.1.1.1',
      verifierHttpEgressIp: '8.8.8.8',
      matchesAuthorizedSendingIp: false,
      egressCheckProvider: 'api.ipify.org',
    });
    expect(Array.isArray(diagnostics.dnsResolverAddresses)).toBe(true);
    expect(axios.get).toHaveBeenCalledWith('https://api.ipify.org?format=json', expect.objectContaining({
      timeout: 5000,
      maxRedirects: 0,
    }));
  });

  it('rejects invalid public-IP responses instead of reporting unverified data', async () => {
    vi.spyOn(axios, 'get').mockResolvedValue({ data: { ip: '192.168.1.5' } });

    await expect(getVerifierNetworkDiagnostics('1.1.1.1')).rejects.toThrow(/invalid or non-public IP/i);
  });
});
