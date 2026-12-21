import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESv2Client } from '@aws-sdk/client-sesv2';

const require = createRequire(import.meta.url);
const axios = require('axios');
const nodemailer = require('nodemailer');
const {
  sendWithAwsSes,
  verifyAwsSesConfiguration,
  verifyResendConfiguration,
  verifySmtpConfiguration,
} = require('../utils/emailProviderConnections.js');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('email provider connection checks', () => {
  it('tests both saved and unsaved SMTP configs from the supplied settings', async () => {
    const transportInstances = [
      { verify: vi.fn().mockResolvedValue(true), close: vi.fn() },
      { verify: vi.fn().mockResolvedValue(true), close: vi.fn() },
    ];
    const transports = [...transportInstances];
    const createTransport = vi.spyOn(nodemailer, 'createTransport')
      .mockImplementation(() => transports.shift());

    await expect(verifySmtpConfiguration([
      {
        _id: 'smtp-existing',
        name: 'Existing SMTP',
        host: 'smtp.existing.example',
        port: '465',
        username: 'existing-user',
        password: 'existing-password',
        encryption: 'ssl',
      },
      {
        name: 'New SMTP',
        host: 'smtp.new.example',
        port: '587',
        username: 'new-user',
        password: 'new-password',
        encryption: 'tls',
      },
      { name: 'Disabled SMTP', host: 'smtp.disabled.example', enabled: false },
    ])).resolves.toBe('All 2 enabled SMTP account(s) are ready to send.');

    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(createTransport.mock.calls[0][0]).toMatchObject({
      host: 'smtp.existing.example',
      port: 465,
      secure: true,
      auth: { user: 'existing-user', pass: 'existing-password' },
    });
    expect(createTransport.mock.calls[1][0]).toMatchObject({
      host: 'smtp.new.example',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: 'new-user', pass: 'new-password' },
    });
    expect(transports).toHaveLength(0);
    transportInstances.forEach((transport) => expect(transport.close).toHaveBeenCalledOnce());
  });

  it('returns a specific SMTP authentication failure and closes the transport', async () => {
    const transport = {
      verify: vi.fn().mockRejectedValue(Object.assign(new Error('Invalid login'), { code: 'EAUTH' })),
      close: vi.fn(),
    };
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue(transport);

    await expect(verifySmtpConfiguration({
      name: 'SMTP account',
      host: 'smtp.example.com',
      port: '587',
      username: 'user',
      password: 'password',
      encryption: 'tls',
    })).rejects.toThrow('SMTP account: Authentication failed. Check the SMTP username and password.');
    expect(transport.close).toHaveBeenCalledOnce();
  });

  it('recognizes Resend sending access from the missing-recipient response without sending mail', async () => {
    const post = vi.spyOn(axios, 'post').mockRejectedValue({
      response: {
        status: 400,
        data: { message: 'Missing to field' },
      },
    });

    await expect(verifyResendConfiguration({
      resend: { apiKey: 'sending-only-key' },
      fromEmail: 'sender@example.com',
    })).resolves.toContain('email sending access');
    expect(post).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      { from: 'sender@example.com', subject: 'InboxGuaranteed connection test' },
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer sending-only-key' }),
      }),
    );
    expect(post.mock.calls[0][1]).not.toHaveProperty('to');
  });

  it('recognizes the nested Resend missing-recipient error shape', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue({
      response: {
        status: 400,
        data: { error: { message: 'Missing required field: to' } },
      },
    });

    await expect(verifyResendConfiguration({
      resend: { apiKey: 'sending-only-key' },
      fromEmail: 'sender@example.com',
    })).resolves.toContain('No test email was sent');
  });

  it('reports an invalid Resend key instead of treating validation errors as success', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue({
      response: { status: 401, data: { name: 'validation_error', message: 'API key is invalid' } },
    });

    await expect(verifyResendConfiguration({
      resend: { apiKey: 'invalid-key' },
      fromEmail: 'sender@example.com',
    })).rejects.toThrow('Check that the key is active and has email sending access.');
  });

  it('authenticates AWS credentials through STS without requiring SES read permissions or a sender', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('<GetCallerIdentityResponse/>', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const sesSend = vi.spyOn(SESv2Client.prototype, 'send');

    await expect(verifyAwsSesConfiguration({
      aws: { username: 'access-key', password: 'secret-key', region: 'us-east-1' },
    })).resolves.toContain('AWS credentials authenticated successfully');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe('https://sts.us-east-1.amazonaws.com/');
    expect(fetchMock.mock.calls[0][1].body).toBe('Action=GetCallerIdentity&Version=2011-06-15');
    expect(fetchMock.mock.calls[0][1].headers.get('authorization'))
      .toMatch(/Credential=access-key\/\d{8}\/us-east-1\/sts\/aws4_request/);
    expect(sesSend).not.toHaveBeenCalled();
  });

  it('reports AWS credential failures from the credential check', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      '<ErrorResponse><Message>Invalid security token</Message></ErrorResponse>',
      { status: 403 },
    )));

    await expect(verifyAwsSesConfiguration({
      aws: { username: 'invalid-key', password: 'invalid-secret', region: 'us-east-1' },
    })).rejects.toThrow('AWS credential check failed: Invalid security token');
  });

  it('sends AWS SES messages with provider-compatible attachment data', async () => {
    const send = vi.spyOn(SESv2Client.prototype, 'send').mockResolvedValue({ MessageId: 'ses-message-1' });
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const os = await import('node:os');
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ses-attachment-test-'));
    const attachmentPath = path.join(tempDir, 'note.txt');
    await fs.writeFile(attachmentPath, 'attachment body');

    try {
      await expect(sendWithAwsSes({
        aws: { username: 'access-key', password: 'secret-key', region: 'us-east-1' },
        from: 'sender@example.com',
        to: ['recipient@example.net'],
        bcc: [],
        subject: 'Test',
        html: '<p>Hello</p>',
        text: 'Hello',
        attachments: [{ filename: 'note.txt', path: attachmentPath, contentType: 'text/plain' }],
      })).resolves.toBe('ses-message-1');

      expect(send.mock.calls[0][0].input).toMatchObject({
        FromEmailAddress: 'sender@example.com',
        Destination: { ToAddresses: ['recipient@example.net'] },
        Content: {
          Simple: {
            Attachments: [{
              FileName: 'note.txt',
              ContentType: 'text/plain',
              ContentDisposition: 'ATTACHMENT',
            }],
          },
        },
      });
      expect(Buffer.from(send.mock.calls[0][0].input.Content.Simple.Attachments[0].RawContent).toString())
        .toBe('attachment body');
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
