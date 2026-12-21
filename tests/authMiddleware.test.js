import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';

const require = createRequire(import.meta.url);
const express = require('express');
const supertest = require('supertest');
const { authenticateToken } = require('../middleware/auth.js');

function createRequest() {
  const app = express();
  app.get('/private', authenticateToken, (_req, res) => res.status(200).send('ok'));
  return supertest(app);
}

function createCentralToken() {
  return jwt.sign({ userId: 'test-user', sid: `session-${Math.random()}` }, 'auth-test-secret');
}

describe('central authentication failures', () => {
  afterEach(() => {
    delete process.env.CENTRAL_AUTH_VALIDATE_URL;
    vi.unstubAllGlobals();
  });

  it('returns a service error when central authentication is unreachable', async () => {
    process.env.CENTRAL_AUTH_VALIDATE_URL = 'https://auth.example.test/validate';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network unavailable')));

    const response = await createRequest().get('/private').set('Authorization', `Bearer ${createCentralToken()}`);

    expect(response.status).toBe(503);
    expect(response.body.message).toMatch(/temporarily unavailable/i);
  });

  it('keeps an explicitly revoked central session as an authentication failure', async () => {
    process.env.CENTRAL_AUTH_VALIDATE_URL = 'https://auth.example.test/validate';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })));

    const response = await createRequest().get('/private').set('Authorization', `Bearer ${createCentralToken()}`);

    expect(response.status).toBe(401);
    expect(response.body.message).toMatch(/inactive or revoked/i);
  });

  it('does not convert central server errors into expired-session responses', async () => {
    process.env.CENTRAL_AUTH_VALIDATE_URL = 'https://auth.example.test/validate';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 500 })));

    const response = await createRequest().get('/private').set('Authorization', `Bearer ${createCentralToken()}`);

    expect(response.status).toBe(503);
  });
});
