const axios = require('axios');
const SmsLog = require('../models/SmsLog.js');

async function runInBatches(items, batchSize, worker) {
  const results = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const batchResults = await Promise.all(batch.map((item, index) => worker(item, i + index)));
    results.push(...batchResults);
  }
  return results;
}

// Normalize phone: basic normalization: remove spaces, ensure leading +
function normalizePhone(phone, defaultCountry) {
  if (!phone) return null;
  let p = String(phone).trim();
  p = p.replace(/[\s\-()]/g, '');
  if (!p.startsWith('+')) {
    // If starts with 00 convert to +
    if (p.startsWith('00')) p = '+' + p.slice(2);
    else p = (defaultCountry || '+1') + p.replace(/^\+/, '');
  }
  return p;
}

async function sendSmsWithProvider({ providerDoc, to, message, userId, onProgress, operationController, messageByRecipient = {} }) {
  // to: array of normalized phone numbers
  // onProgress: optional callback(data) for real-time progress updates
  try {
    if (!providerDoc || !providerDoc.enabled) throw new Error('No SMS provider configured');
    const provider = providerDoc.provider;
    if (!Array.isArray(to)) to = [to];

    const results = [];
    const batchSize = Math.min(4, Math.max(2, to.length));
    const recipientBatches = [];
    for (let i = 0; i < to.length; i += batchSize) {
      recipientBatches.push(to.slice(i, i + batchSize));
    }

    for (const batch of recipientBatches) {
      operationController?.throwIfCancelled?.();
      const batchResults = await Promise.all(batch.map(async (recipient) => {
        operationController?.throwIfCancelled?.();
        const currentMessage = messageByRecipient[recipient] ?? message;
        const log = new SmsLog({ userId, sender: providerDoc.senderValue || '', recipient, message: currentMessage, provider: providerDoc.provider, status: 'Pending' });
        await log.save();

        // Emit 'sending' status immediately before attempting provider call
        if (onProgress) {
          try {
            onProgress({
              total: to.length,
              successful: results.filter(r => r.success).length,
              failed: results.filter(r => !r.success).length,
              remaining: to.length - results.length,
              last: {
                recipient,
                status: 'sending',
                message: currentMessage.substring(0, 120),
                provider: providerDoc.provider,
                sentAt: new Date().toISOString(),
              },
            });
          } catch (e) {
            console.warn('[smsProviders] onProgress send failed (sending):', e.message || e);
          }
        }

        try {
          operationController?.throwIfCancelled?.();
          if (provider === 'twilio') {
            const { accountSid, authToken, from } = providerDoc.credentials || {};
            if (!accountSid || !authToken) throw new Error('Twilio credentials missing');
            const url = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`;
            const params = new URLSearchParams();
            const fromValue = providerDoc.senderType === 'alphanumeric' ? providerDoc.senderValue : (from || providerDoc.senderValue || '');
            params.append('From', fromValue);
            params.append('To', recipient);
            params.append('Body', currentMessage);

            console.log(`[Twilio Send] SenderType: ${providerDoc.senderType}, From: ${fromValue}, To: ${recipient}`);

            const res = await axios.post(url, params.toString(), {
              auth: { username: accountSid, password: authToken },
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              timeout: 20000,
              signal: operationController?.getSignal?.(),
            });

            log.status = 'Sent';
            log.providerMessageId = res.data.sid;
            log.meta = res.data;
            await log.save();
            return { recipient, success: true, id: res.data.sid };
          } else if (provider === 'mock' || !provider) {
            log.status = 'Sent';
            log.providerMessageId = `mock-${Date.now()}`;
            await log.save();
            return { recipient, success: true, id: log.providerMessageId };
          } else {
            const { sendUrl, apiKey, method = 'POST', bodyField = 'body', toField = 'to', fromField = 'from' } = providerDoc.credentials || {};
            if (!sendUrl) throw new Error('Custom provider not configured');
            const payload = {};
            payload[toField] = recipient;
            payload[fromField] = providerDoc.senderValue || '';
            payload[bodyField] = currentMessage;
            const res = await axios({ url: sendUrl, method, data: payload, timeout: 20000, headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: operationController?.getSignal?.() });
            log.status = 'Sent';
            log.providerMessageId = res.data?.messageId || res.data?.id || `custom-${Date.now()}`;
            log.meta = res.data;
            await log.save();
            return { recipient, success: true, id: log.providerMessageId };
          }
        } catch (err) {
          if (operationController?.isCancelled?.()) {
            return { recipient, success: false, error: operationController.reason || 'cancelled', cancelled: true };
          }
          log.status = 'Failed';
          let errorDetail = err.message;
          let statusCode = err.response?.status || err.status || 500;
          if (err.response?.data) {
            const errorData = err.response.data;
            const codeFragment = errorData.code ? `${errorData.code} ` : '';
            const messageFragment = errorData.message || JSON.stringify(errorData);
            errorDetail = `${statusCode} ${codeFragment}: ${messageFragment}`.trim();
            console.error(`[SMS Error] Provider: ${provider}, Status: ${statusCode}, Error: ${errorDetail}`);
          } else {
            console.error(`[SMS Error] ${errorDetail}`);
          }

          log.error = errorDetail;
          log.attempts = (log.attempts || 0) + 1;
          await log.save();
          return { recipient, success: false, error: errorDetail, statusCode };
        }
      }));

      results.push(...batchResults);
      for (const result of batchResults) {
        if (operationController?.isCancelled?.()) break;
        const previewMessage = (messageByRecipient[result.recipient] ?? message).substring(0, 120);
        if (result.success) {
          if (onProgress) {
            onProgress({
              total: to.length,
              successful: results.filter(r => r.success).length,
              failed: results.filter(r => !r.success).length,
              remaining: to.length - results.length,
              last: {
                recipient: result.recipient,
                success: true,
                id: result.id,
                message: previewMessage,
                provider: providerDoc.provider,
                sentAt: new Date().toISOString(),
              },
            });
          }
        } else {
          if (onProgress) {
            onProgress({
              total: to.length,
              successful: results.filter(r => r.success).length,
              failed: results.filter(r => !r.success).length,
              remaining: to.length - results.length,
              last: {
                recipient: result.recipient,
                success: false,
                error: result.error,
                message: previewMessage,
                provider: providerDoc.provider,
                sentAt: new Date().toISOString(),
              },
            });
          }
        }
      }
    }

    const overallSuccess = results.length > 0 && results.every((item) => item.success);
    const firstError = results.find((item) => !item.success)?.error;
    return { success: overallSuccess, results, error: overallSuccess ? null : firstError || 'SMS send failed' };
  } catch (error) {
    console.error('[smsProviders] ERROR', error.message);
    return { success: false, error: error.message };
  }
}

module.exports = {
  sendSmsWithProvider,
  normalizePhone
};
