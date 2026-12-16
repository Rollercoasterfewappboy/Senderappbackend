import { createRequire } from 'node:module';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const SmtpLog = require('../models/SmtpLog.js');
const { closeSmtpTransports, sendEmailWithProvider } = require('../utils/emailSenders.js');
const { clearSmtpRateManagerState } = require('../services/smtpRateManager.js');

let smtpLogCreateSpy;

function deferred() {
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  return { promise, resolve };
}

describe('SMTP cancellation', () => {
  afterEach(() => {
    clearSmtpRateManagerState();
    smtpLogCreateSpy?.mockRestore();
    smtpLogCreateSpy = null;
  });

  it('settles an active pooled SMTP send when its connection is closed for cancellation', async () => {
    const dataReceived = deferred();
    let dataMode = false;
    const server = net.createServer((socket) => {
      let buffer = '';
      socket.write('220 test SMTP ready\r\n');
      socket.on('data', (chunk) => {
        buffer += chunk.toString();
        while (true) {
          if (dataMode) {
            const terminator = buffer.indexOf('\r\n.\r\n');
            if (terminator < 0) return;
            buffer = buffer.slice(terminator + 5);
            dataMode = false;
            dataReceived.resolve();
            return;
          }
          const lineEnd = buffer.indexOf('\r\n');
          if (lineEnd < 0) return;
          const command = buffer.slice(0, lineEnd);
          buffer = buffer.slice(lineEnd + 2);
          if (/^(EHLO|HELO)\b/i.test(command)) socket.write('250-test\r\n250 SIZE 10485760\r\n');
          else if (/^MAIL FROM:/i.test(command) || /^RCPT TO:/i.test(command)) socket.write('250 accepted\r\n');
          else if (/^DATA$/i.test(command)) {
            dataMode = true;
            socket.write('354 send message\r\n');
          } else if (/^QUIT$/i.test(command)) socket.write('221 closing\r\n');
        }
      });
    });
    smtpLogCreateSpy = vi.spyOn(SmtpLog, 'create').mockResolvedValue({});
    const providerId = 'smtp-cancel-integration-test';
    const scope = `cancel-${Date.now()}`;
    const listenAddress = await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address()));
    });
    let cancelled = false;
    let cancelHandler;
    const sendingControl = {
      isCancelled: () => cancelled,
      isPaused: () => false,
      throwIfCancelled() {
        if (cancelled) {
          const error = new Error('Sending was cancelled');
          error.code = 'SENDING_CANCELLED';
          throw error;
        }
      },
      onCancel(handler) {
        cancelHandler = handler;
        return () => { cancelHandler = null; };
      },
    };

    try {
      const send = sendEmailWithProvider({
        providerDoc: {
          _id: providerId,
          userId: 'test-user',
          provider: 'smtp',
          smtp: [{
            name: 'local-stall-test',
            enabled: true,
            host: '127.0.0.1',
            port: String(listenAddress.port),
            encryption: 'none',
            requireAuth: false,
            connectionTimeout: 5000,
            maxConcurrentConnections: 1,
          }],
        },
        to: ['recipient@example.test'],
        subject: 'SMTP cancellation test',
        body: '<html><body>test</body></html>',
        bodyPlainText: 'test',
        fromEmail: 'sender@example.test',
        workerId: 'test-worker',
        transportScope: scope,
        sendingControl,
      });

      await dataReceived.promise;
      cancelled = true;
      const cancellationStartedAt = Date.now();
      cancelHandler();
      let timeoutId;
      const result = await Promise.race([
        send,
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error('SMTP send did not stop after cancellation')), 2000);
        }),
      ]);
      clearTimeout(timeoutId);

      expect(result).toMatchObject({ success: false, errorCode: 'SENDING_CANCELLED' });
      expect(Date.now() - cancellationStartedAt).toBeLessThan(500);
      expect(smtpLogCreateSpy).toHaveBeenCalled();
    } finally {
      closeSmtpTransports(providerId);
      await new Promise((resolve) => server.close(resolve));
    }
  }, 15000);
});
