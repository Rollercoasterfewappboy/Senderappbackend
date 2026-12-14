const net = require('net');

const nonPublicIpv4Ranges = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function normalizeIp(ip) {
  if (!ip || typeof ip !== 'string') return '';
  let value = ip.trim().toLowerCase();
  if (value === '::1' || value === '::ffff:127.0.0.1') return '127.0.0.1';
  if (value.startsWith('::ffff:')) value = value.slice(7);
  return value;
}

function ipv4ToNumber(ip) {
  return ip.split('.').reduce((result, octet) => ((result << 8) | Number(octet)) >>> 0, 0);
}

function isInIpv4Range(ipNumber, network, prefix) {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipNumber & mask) === (ipv4ToNumber(network) & mask);
}

function expandIpv6(ip) {
  const parts = ip.split('::');
  if (parts.length > 2) return null;

  const parseSide = (side) => side ? side.split(':') : [];
  const left = parseSide(parts[0]);
  const right = parseSide(parts[1]);
  const missingGroups = 8 - left.length - right.length;
  if (parts.length === 2 ? missingGroups < 1 : missingGroups !== 0) return null;

  const groups = parts.length === 2
    ? [...left, ...Array(missingGroups).fill('0'), ...right]
    : left;
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => Number.parseInt(group, 16));
}

function isPublicIp(ip) {
  const value = normalizeIp(ip);
  const family = net.isIP(value);

  if (family === 4) {
    const ipNumber = ipv4ToNumber(value);
    return !nonPublicIpv4Ranges.some(([network, prefix]) =>
      isInIpv4Range(ipNumber, network, prefix)
    );
  }

  if (family === 6) {
    const groups = expandIpv6(value);
    if (!groups) return false;
    const firstGroup = groups[0];
    const isGlobalUnicast = firstGroup >= 0x2000 && firstGroup <= 0x3fff;
    const isDocumentationAddress = firstGroup === 0x2001 && groups[1] === 0x0db8;
    return isGlobalUnicast && !isDocumentationAddress;
  }

  return false;
}

module.exports = { normalizeIp, isPublicIp };
