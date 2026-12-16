import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { clearSmtpRateManagerState, withSmtpRatePermit } = require('../services/smtpRateManager.js');

afterEach(() => {
  clearSmtpRateManagerState();
});

describe('SMTP sending rate manager', () => {
  it('does not impose a delay or database reservation when pacing is disabled', async () => {
    let reads = 0;
    let writes = 0;
    const callbacks = [];
    const options = {
      accountKey: 'disabled-pacing-test',
      workerId: 'worker-1',
      maxConnections: 1,
      delayMs: 0,
      minimumGlobalDelayMs: 0,
      readLastSubmission: async () => { reads += 1; return null; },
      persistLastSubmission: async () => { writes += 1; return true; },
      onSubmissionStarted: () => callbacks.push('started'),
      onSubmissionFinished: () => callbacks.push('finished'),
    };

    await withSmtpRatePermit(options, async () => callbacks.push('send'));

    expect(reads).toBe(0);
    expect(writes).toBe(0);
    expect(callbacks).toEqual(['started', 'send', 'finished']);
  });

  it('keeps concurrent SMTP sends within the account connection limit', async () => {
    let active = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 8 }, (_, index) => withSmtpRatePermit({
      accountKey: 'connection-test',
      workerId: `worker-${index}`,
      maxConnections: 2,
      minimumGlobalDelayMs: 0,
    }, async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
    })));

    expect(peak).toBe(2);
  });

  it('coordinates global delays across workers and persists each reserved slot', async () => {
    let storedAt = null;
    const sendTimes = [];
    const callbacks = {
      readLastSubmission: async () => storedAt,
      persistLastSubmission: async (expected, submittedAt) => {
        const expectedTime = expected ? new Date(expected).getTime() : 0;
        const storedTime = storedAt ? new Date(storedAt).getTime() : 0;
        if (expectedTime !== storedTime) return false;
        storedAt = submittedAt;
        return true;
      },
    };

    await Promise.all(['worker-a', 'worker-b'].map(workerId => withSmtpRatePermit({
      accountKey: 'global-delay-test',
      workerId,
      maxConnections: 2,
      delayScope: 'global',
      delayMs: 50,
      ...callbacks,
    }, async () => {
      sendTimes.push(Date.now());
    })));

    sendTimes.sort((a, b) => a - b);
    expect(sendTimes).toHaveLength(2);
    expect(sendTimes[1] - sendTimes[0]).toBeGreaterThanOrEqual(45);
    expect(storedAt).toBeInstanceOf(Date);
  });

  it('preserves the remaining global delay while the job is paused', async () => {
    let storedAt = null;
    let paused = false;
    let secondSubmissionAt = null;
    const submissionEvents = [];
    const callbacks = {
      readLastSubmission: async () => storedAt,
      persistLastSubmission: async (expected, submittedAt) => {
        const expectedTime = expected ? new Date(expected).getTime() : 0;
        const storedTime = storedAt ? new Date(storedAt).getTime() : 0;
        if (expectedTime !== storedTime) return false;
        storedAt = submittedAt;
        return true;
      },
    };
    const control = {
      isPaused: () => paused,
      throwIfCancelled() {},
    };
    const options = {
      accountKey: 'paused-delay-test',
      workerId: 'worker-1',
      maxConnections: 1,
      delayScope: 'global',
      delayMs: 120,
      minimumGlobalDelayMs: 0,
      control,
      onSubmissionStarted: () => submissionEvents.push('started'),
      onSubmissionFinished: () => submissionEvents.push('finished'),
      ...callbacks,
    };

    await withSmtpRatePermit(options, async () => {});
    expect(submissionEvents).toEqual(['started', 'finished']);
    const secondSend = withSmtpRatePermit(options, async () => {
      secondSubmissionAt = Date.now();
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    paused = true;
    const pausedAt = Date.now();
    await new Promise(resolve => setTimeout(resolve, 140));
    expect(submissionEvents).toEqual(['started', 'finished']);
    paused = false;
    const resumedAt = Date.now();
    await secondSend;

    expect(secondSubmissionAt).not.toBeNull();
    expect(secondSubmissionAt - resumedAt).toBeGreaterThanOrEqual(70);
    expect(secondSubmissionAt - pausedAt).toBeGreaterThanOrEqual(180);
    expect(submissionEvents).toEqual(['started', 'finished', 'started', 'finished']);
  });

  it('cancels a delayed submission before invoking the SMTP send callback', async () => {
    let storedAt = null;
    let cancelled = false;
    let sendCount = 0;
    const control = {
      isPaused: () => false,
      throwIfCancelled() {
        if (cancelled) {
          const error = new Error('cancelled');
          error.code = 'SENDING_CANCELLED';
          throw error;
        }
      },
    };
    const options = {
      accountKey: 'cancelled-delay-test',
      workerId: 'worker-1',
      maxConnections: 1,
      delayScope: 'global',
      delayMs: 200,
      control,
      readLastSubmission: async () => storedAt,
      persistLastSubmission: async (expected, submittedAt) => {
        const expectedTime = expected ? new Date(expected).getTime() : 0;
        const storedTime = storedAt ? new Date(storedAt).getTime() : 0;
        if (expectedTime !== storedTime) return false;
        storedAt = submittedAt;
        return true;
      },
    };

    await withSmtpRatePermit(options, async () => {});
    const delayedSubmission = withSmtpRatePermit(options, async () => { sendCount += 1; });
    await new Promise(resolve => setTimeout(resolve, 30));
    cancelled = true;

    await expect(delayedSubmission).rejects.toMatchObject({ code: 'SENDING_CANCELLED' });
    expect(sendCount).toBe(0);
  });

  it('wakes a worker waiting for an SMTP connection permit when cancellation is signalled', async () => {
    let cancelWaiter;
    let cancelled = false;
    let releaseFirst;
    const firstSend = new Promise((resolve) => { releaseFirst = resolve; });
    const first = withSmtpRatePermit({
      accountKey: 'cancelled-permit-test',
      workerId: 'worker-1',
      maxConnections: 1,
    }, () => firstSend);
    await new Promise(resolve => setTimeout(resolve, 10));

    const control = {
      isPaused: () => false,
      throwIfCancelled() {
        if (cancelled) {
          const error = new Error('cancelled');
          error.code = 'SENDING_CANCELLED';
          throw error;
        }
      },
      onCancel(handler) {
        cancelWaiter = handler;
        return () => {};
      },
    };
    const waiting = withSmtpRatePermit({
      accountKey: 'cancelled-permit-test',
      workerId: 'worker-2',
      maxConnections: 1,
      control,
    }, async () => {});
    await new Promise(resolve => setTimeout(resolve, 10));
    cancelled = true;
    cancelWaiter();

    await expect(waiting).rejects.toMatchObject({ code: 'SENDING_CANCELLED' });
    releaseFirst();
    await first;
  });
});
