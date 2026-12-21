const fs = require('fs');
const axios = require('axios');
const nodemailer = require('nodemailer');
const { Sha256 } = require('@aws-crypto/sha256-js');
const { HttpRequest } = require('@smithy/protocol-http');
const { SignatureV4 } = require('@smithy/signature-v4');
const {
  SendEmailCommand,
  SESv2Client,
} = require('@aws-sdk/client-sesv2');

function getAwsClientConfig(aws) {
  const accessKeyId = String(aws?.username || '').trim();
  const secretAccessKey = String(aws?.password || '').trim();
  const region = String(aws?.region || '').trim();
  if (!accessKeyId || !secretAccessKey || !region) {
    throw new Error('AWS access key, secret access key, and region are required.');
  }
  return {
    region,
    credentials: { accessKeyId, secretAccessKey },
  };
}

function createSesClient(aws) {
  return new SESv2Client(getAwsClientConfig(aws));
}

async function verifyResendConfiguration(providerDoc) {
  const apiKey = String(providerDoc?.resend?.apiKey || '').trim();
  if (!apiKey) throw new Error('Resend API key is not configured.');

  const fromEmail = String(providerDoc?.fromEmail || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fromEmail)) {
    throw new Error('Set a valid From Email address before testing Resend.');
  }

  try {
    await axios.post('https://api.resend.com/emails', {
      from: fromEmail,
      subject: 'InboxGuaranteed connection test',
    }, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout: 15000,
    });
  } catch (error) {
    const responseData = error.response?.data || {};
    const nestedError = responseData.error;
    const providerMessage = (typeof responseData === 'string' ? responseData : responseData.message)
      || (typeof nestedError === 'string' ? nestedError : nestedError?.message)
      || error.message;
    const missingRecipient = /\b(?:missing|required|empty)\b.{0,80}\b(?:to|recipient(?:s)?)\b|\b(?:to|recipient(?:s)?)\b.{0,80}\b(?:missing|required|empty)\b/i
      .test(String(providerMessage));
    if ((error.response?.status === 400 || error.response?.status === 422) && missingRecipient) {
      return 'Resend API key has email sending access. No test email was sent; Resend checks sender-domain eligibility when sending.';
    }
    if (error.response?.status === 401) {
      throw new Error('Resend rejected the configured API key. Check that the key is active and has email sending access.');
    }
    if (error.response?.status === 403) {
      throw new Error(`Resend denied the sending-access test: ${providerMessage || 'check the API key status and restrictions.'}`);
    }
    throw new Error(providerMessage || `Resend connection failed: ${error.message}`);
  }

  return 'Resend API key has email sending access. No test email was sent; Resend checks sender-domain eligibility when sending.';
}

async function verifySmtpConfiguration(smtpValue) {
  const configs = (Array.isArray(smtpValue) ? smtpValue : smtpValue ? [smtpValue] : [])
    .filter((config) => config?.enabled !== false);
  if (configs.length === 0) {
    throw new Error('Enable at least one SMTP configuration before testing.');
  }

  const failures = [];
  for (const active of configs) {
    let transporter;
    try {
      if (!active.host) throw new Error('SMTP host is required.');
      const port = Number(active.port || 587);
      const timeout = Math.min(Number(active.connectionTimeout) || 15000, 15000);
      const transportConfig = {
        host: active.host,
        port,
        logger: false,
        connectionTimeout: timeout,
        greetingTimeout: timeout,
        socketTimeout: timeout,
      };
      const encryption = active.encryption || 'ssl';
      if (encryption === 'ssl' || port === 465) {
        transportConfig.secure = true;
      } else if (encryption === 'tls' || port === 587) {
        transportConfig.secure = false;
        transportConfig.requireTLS = true;
        transportConfig.tls = { rejectUnauthorized: false };
      } else if (encryption === 'none') {
        transportConfig.secure = false;
      }

      const requireAuth = !(
        active.requireAuth === false
        || active.requireAuth === 'false'
        || active.requireAuth === '0'
        || active.requireAuth === 0
      );
      if (requireAuth) {
        const username = String(active.username || '').trim();
        const password = String(active.password || '').trim();
        if (!username || !password) {
          throw new Error('SMTP username and password are required when authentication is enabled.');
        }
        transportConfig.auth = { user: username, pass: password };
      }

      transporter = nodemailer.createTransport(transportConfig);
      await transporter.verify();
    } catch (verifyError) {
      let message = verifyError.message || 'SMTP connection failed.';
      if (/timeout/i.test(message) || ['ETIMEDOUT', 'ECONNREFUSED'].includes(verifyError.code)) {
        message = 'Connection timeout. Verify the SMTP host and port and confirm outbound network access.';
      } else if (/auth/i.test(message) || verifyError.code === 'EAUTH') {
        message = 'Authentication failed. Check the SMTP username and password.';
      }
      failures.push(`${active.name || active.host || 'SMTP account'}: ${message}`);
    } finally {
      transporter?.close();
    }
  }

  if (failures.length > 0) {
    throw new Error(`One or more enabled SMTP accounts failed: ${failures.join('; ')}`);
  }
  return `All ${configs.length} enabled SMTP account(s) are ready to send.`;
}

async function verifyAwsSesConfiguration(providerDoc) {
  const { region, credentials } = getAwsClientConfig(providerDoc?.aws);
  const hostname = `sts.${region}.${region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com'}`;
  const signer = new SignatureV4({
    credentials,
    region,
    service: 'sts',
    sha256: Sha256,
  });
  const request = new HttpRequest({
    protocol: 'https:',
    hostname,
    method: 'POST',
    path: '/',
    headers: {
      host: hostname,
      'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body: 'Action=GetCallerIdentity&Version=2011-06-15',
  });
  const signedRequest = await signer.sign(request);
  const headers = new Headers(signedRequest.headers);
  headers.delete('host');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  let response;
  try {
    response = await fetch(`https://${hostname}/`, {
      method: signedRequest.method,
      headers,
      body: signedRequest.body,
      signal: controller.signal,
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new Error('AWS credential check timed out while connecting to STS.');
    }
    throw new Error(`AWS credential check could not reach STS: ${error.message}`);
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    const responseBody = await response.text();
    const providerMessage = responseBody.match(/<Message>([^<]+)<\/Message>/)?.[1];
    throw new Error(providerMessage
      ? `AWS credential check failed: ${providerMessage}`
      : `AWS credential check failed with HTTP ${response.status}.`);
  }
  return 'AWS credentials authenticated successfully. SES sending permissions and sender identity are checked when sending.';
}

async function sendWithAwsSes({
  aws,
  from,
  to,
  bcc,
  subject,
  html,
  text,
  replyTo,
  attachments,
  signal,
}) {
  const client = createSesClient(aws);
  const emailAttachments = (attachments || []).map((attachment) => ({
    FileName: attachment.filename,
    ContentType: attachment.contentType || 'application/octet-stream',
    ContentDisposition: 'ATTACHMENT',
    ContentTransferEncoding: 'BASE64',
    RawContent: fs.readFileSync(attachment.path),
  }));
  const response = await client.send(new SendEmailCommand({
    FromEmailAddress: from,
    Destination: {
      ToAddresses: Array.isArray(to) ? to : (to ? [to] : []),
      ...((Array.isArray(bcc) ? bcc : (bcc ? [bcc] : [])).length
        ? { BccAddresses: Array.isArray(bcc) ? bcc : [bcc] }
        : {}),
    },
    ...(replyTo ? { ReplyToAddresses: [replyTo] } : {}),
    Content: {
      Simple: {
        Subject: { Data: subject || '', Charset: 'UTF-8' },
        Body: {
          ...(html ? { Html: { Data: html, Charset: 'UTF-8' } } : {}),
          ...(text ? { Text: { Data: text, Charset: 'UTF-8' } } : {}),
        },
        ...(emailAttachments.length ? { Attachments: emailAttachments } : {}),
      },
    },
  }), signal ? { abortSignal: signal } : undefined);
  if (!response.MessageId) {
    const error = new Error('AWS SES returned success without a message ID, so acceptance could not be confirmed.');
    error.code = 'AWS_SES_ACCEPTANCE_UNCONFIRMED';
    throw error;
  }
  return response.MessageId;
}

module.exports = {
  createSesClient,
  sendWithAwsSes,
  verifyAwsSesConfiguration,
  verifyResendConfiguration,
  verifySmtpConfiguration,
};
