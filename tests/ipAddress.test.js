import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { isPublicIp, normalizeIp } = require('../utils/ipAddress.js');
const { registerSelfManagedIp } = require('../utils/sendingIpRegistration.js');
const { requireAuthorizedIp } = require('../middleware/auth.js');

describe('public IP validation', () => {
  it.each([
    '127.0.0.1',
    '192.168.1.10',
    '172.20.1.2',
    '100.64.0.1',
    '203.0.113.10',
    '::1',
    'fc00::1',
    'fe80::1',
    '2001:db8::1',
  ])('rejects non-public IP %s', (ip) => {
    expect(isPublicIp(ip)).toBe(false);
  });

  it.each(['8.8.8.8', '1.1.1.1', '2001:4860:4860::8888'])(
    'accepts public IP %s',
    (ip) => {
      expect(isPublicIp(ip)).toBe(true);
    }
  );

  it('normalizes IPv4-mapped IPv6 addresses', () => {
    expect(normalizeIp('::ffff:8.8.8.8')).toBe('8.8.8.8');
  });
});

describe('sending IP authorization', () => {
  const authorize = async (req) => {
    let statusCode = 200;
    let responseBody;
    let nextCalled = false;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(body) {
        responseBody = body;
        return this;
      },
    };

    await requireAuthorizedIp(req, res, () => {
      nextCalled = true;
    });


    return { statusCode, responseBody, nextCalled };
  };

  it('authorizes the registered public IP instead of Electron loopback', async () => {
    const result = await authorize({
      headers: { 'x-user-public-ip': '8.8.8.8' },
      socket: { remoteAddress: '127.0.0.1' },
      user: { email: 'user@example.com', selfManagedIp: '8.8.8.8', authorizedIps: [] },
    });

    expect(result.nextCalled).toBe(true);
    expect(result.statusCode).toBe(200);
  });

  it('rejects an unregistered detected public IP', async () => {
    const result = await authorize({
      headers: { 'x-user-public-ip': '1.1.1.1' },
      socket: { remoteAddress: '127.0.0.1' },
      user: { email: 'user@example.com', selfManagedIp: '8.8.8.8', authorizedIps: [] },
    });

    expect(result.nextCalled).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(result.responseBody.detectedIp).toBe('1.1.1.1');
  });

  it('rejects private addresses even when supplied as the detected IP', async () => {
    const result = await authorize({
      headers: { 'x-user-public-ip': '127.0.0.1' },
      socket: { remoteAddress: '127.0.0.1' },
      user: { email: 'user@example.com', selfManagedIp: '127.0.0.1', authorizedIps: [] },
    });

    expect(result.nextCalled).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(result.responseBody.isPrivate).toBe(true);
  });

  it('continues to accept IPs authorized through the existing admin list', async () => {
    const result = await authorize({
      headers: { 'x-user-public-ip': '8.8.8.8' },
      user: {
        email: 'user@example.com',
        selfManagedIp: null,
        authorizedIps: [{ ip: '8.8.8.8', addedBy: 'global-admin' }],
      },
    });

    expect(result.nextCalled).toBe(true);
  });

  it('replaces the single self-managed IP and preserves Global Admin entries', () => {
    const registeredAt = new Date('2026-01-01T00:00:00Z');
    const now = new Date('2026-02-01T00:00:00Z');
    const user = {
      selfManagedIp: '8.8.8.8',
      selfManagedIpRegisteredAt: registeredAt,
      authorizedIps: [
        { ip: '8.8.8.8', addedBy: 'user-self-service' },
        { ip: '9.9.9.9', addedBy: 'global-admin' },
      ],
    };

    registerSelfManagedIp(user, '1.1.1.1', now);

    expect(user.selfManagedIp).toBe('1.1.1.1');
    expect(user.selfManagedIpRegisteredAt).toBe(registeredAt);
    expect(user.selfManagedIpUpdatedAt).toBe(now);
    expect(user.authorizedIps).toEqual([
      { ip: '9.9.9.9', addedBy: 'global-admin' },
      expect.objectContaining({ ip: '1.1.1.1', addedBy: 'user-self-service', status: 'approved' }),
    ]);
    expect(user.selfManagedIpHistory).toEqual([
      { oldIp: '8.8.8.8', newIp: '1.1.1.1', changedAt: now },
    ]);
  });
});
