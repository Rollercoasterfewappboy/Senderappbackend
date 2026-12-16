const axios = require('axios');
const dns = require('node:dns');
const { normalizeIp, isPublicIp } = require('../utils/ipAddress.js');

const PUBLIC_IP_CHECK_URL = 'https://api.ipify.org?format=json';

async function getVerifierNetworkDiagnostics(authorizedSendingIp) {
  const response = await axios.get(PUBLIC_IP_CHECK_URL, {
    timeout: 5000,
    responseType: 'json',
    maxRedirects: 0,
    headers: { Accept: 'application/json' },
  });
  const verifierHttpEgressIp = normalizeIp(response.data?.ip);
  if (!isPublicIp(verifierHttpEgressIp)) {
    throw new Error('Public IP check returned an invalid or non-public IP address.');
  }

  const authorizedIp = normalizeIp(authorizedSendingIp);
  return {
    authorizedSendingIp: authorizedIp || null,
    verifierHttpEgressIp,
    dnsResolverAddresses: dns.getServers().map(normalizeIp).filter(Boolean),
    matchesAuthorizedSendingIp: authorizedIp ? authorizedIp === verifierHttpEgressIp : null,
    egressCheckProvider: 'api.ipify.org',
    checkedAt: new Date().toISOString(),
  };
}

module.exports = { getVerifierNetworkDiagnostics };
