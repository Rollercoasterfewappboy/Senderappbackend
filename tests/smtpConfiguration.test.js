import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { getDelayMilliseconds, normalizeSmtpConfig } = require('../utils/smtpConfiguration.js');

describe('SMTP configuration defaults and validation', () => {
  it('keeps existing SMTP configurations sequential while supplying backward-compatible defaults', () => {
    expect(normalizeSmtpConfig({ host: 'smtp.example.com' })).toMatchObject({
      multithreadingEnabled: false,
      threadCount: 5,
      maxConcurrentConnections: 5,
      connectionTimeout: 30000,
      sendingDelayEnabled: false,
      sendingDelay: 0,
      delayScope: 'global',
      retryEnabled: false,
      maxRetryAttempts: 3,
    });
  });

  it('rejects unsafe concurrency, timeout, retry, and delay values', () => {
    expect(() => normalizeSmtpConfig({ threadCount: 31 })).toThrow(/Thread count/);
    expect(() => normalizeSmtpConfig({ connectionTimeout: 500 })).toThrow(/timeout/);
    expect(() => normalizeSmtpConfig({ maxRetryAttempts: 11 })).toThrow(/retry attempts/);
    expect(() => normalizeSmtpConfig({
      sendingDelayUnit: 'seconds',
      minimumDelay: 20,
      maximumDelay: 10,
    })).toThrow(/Minimum sending delay/);
  });

  it('converts delay units and chooses only within the configured random range', () => {
    expect(getDelayMilliseconds(normalizeSmtpConfig({}))).toBe(0);
    expect(getDelayMilliseconds({ sendingDelayEnabled: true, sendingDelay: 10, sendingDelayUnit: 'seconds' })).toBe(10000);
    expect(getDelayMilliseconds({
      sendingDelayEnabled: true,
      randomizedDelayEnabled: true,
      minimumDelay: 5,
      maximumDelay: 15,
      sendingDelayUnit: 'seconds',
    }, () => 0.5)).toBe(10000);
  });
});
