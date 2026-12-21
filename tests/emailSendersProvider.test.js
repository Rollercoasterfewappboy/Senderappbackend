import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const axios = require('axios');
const { sendEmailWithProvider } = require('../utils/emailSenders.js');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Resend provider sending', () => {
  it('sends supported content with a stable idempotency key and records provider acceptance', async () => {
    const post = vi.spyOn(axios, 'post').mockResolvedValue({
      status: 200,
      data: { id: 'resend-message-1' },
    });

    const result = await sendEmailWithProvider({
      providerDoc: { provider: 'resend', resend: { apiKey: 'saved-key' } },
      fromEmail: 'sender@example.com',
      to: ['recipient@example.net'],
      bcc: [],
      subject: 'Test message',
      body: '<html><body><p>Hello</p></body></html>',
      bodyPlainText: 'Hello',
      idempotencyKey: 'job-1-recipient-1',
    });

    expect(result).toMatchObject({ success: true, providerMessageId: 'resend-message-1' });
    expect(post).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({
        from: 'sender@example.com',
        to: ['recipient@example.net'],
        html: expect.any(String),
        text: 'Hello',
      }),
      expect.objectContaining({
        headers: expect.objectContaining({ 'Idempotency-Key': 'job-1-recipient-1' }),
      }),
    );
    expect(post.mock.calls[0][1]).not.toHaveProperty('html_base64');
  });

  it('does not report acceptance when Resend omits its message ID', async () => {
    vi.spyOn(axios, 'post').mockResolvedValue({ status: 200, data: {} });

    const result = await sendEmailWithProvider({
      providerDoc: { provider: 'resend', resend: { apiKey: 'saved-key' } },
      fromEmail: 'sender@example.com',
      to: ['recipient@example.net'],
      bcc: [],
      subject: 'Test message',
      body: '<html><body><p>Hello</p></body></html>',
      bodyPlainText: 'Hello',
      idempotencyKey: 'job-1-recipient-1',
    });

    expect(result).toMatchObject({ success: false, uncertain: true, errorCode: 'RESEND_ACCEPTANCE_UNCONFIRMED' });
  });

  it('bounds Resend requests and reports a timeout as an uncertain outcome', async () => {
    const timeoutError = new Error('timeout of 30000ms exceeded');
    timeoutError.code = 'ECONNABORTED';
    const post = vi.spyOn(axios, 'post').mockRejectedValue(timeoutError);

    const result = await sendEmailWithProvider({
      providerDoc: { provider: 'resend', resend: { apiKey: 'saved-key' } },
      fromEmail: 'sender@example.com',
      to: ['recipient@example.net'],
      bcc: [],
      subject: 'Test message',
      body: '<html><body><p>Hello</p></body></html>',
      bodyPlainText: 'Hello',
      idempotencyKey: 'job-1-recipient-1',
    });

    expect(post.mock.calls[0][2]).toEqual(expect.objectContaining({ timeout: 30_000 }));
    expect(result).toMatchObject({
      success: false,
      uncertain: true,
      errorCode: 'ECONNABORTED',
    });
  });
});
