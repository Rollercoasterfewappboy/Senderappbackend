import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { wasSmtpRecipientAccepted } = require('../utils/emailSenders.js');
const {
  emitJobProgress,
  getJobProgress,
  setSendingJobIo,
} = require('../services/sendingJobs.js');

afterEach(() => {
  setSendingJobIo(null);
});

describe('sending job progress counters', () => {
  it('counts an SMTP result only when Nodemailer accepted the target recipient', () => {
    expect(wasSmtpRecipientAccepted({
      accepted: ['person@example.com'],
      rejected: [],
    }, 'person@example.com')).toBe(true);
    expect(wasSmtpRecipientAccepted({
      accepted: [],
      rejected: ['person@example.com'],
    }, 'person@example.com')).toBe(false);
    expect(wasSmtpRecipientAccepted({
      accepted: [{ address: 'person@example.com' }],
      rejected: [],
    }, 'person@example.com')).toBe(true);
  });

  it('counts accepted and failed email recipients once, leaving processing recipients remaining', () => {
    expect(getJobProgress({
      channel: 'email',
      recipients: [
        { recipient: 'sent@example.com', status: 'Accepted', attempts: 2 },
        { recipient: 'failed@example.com', status: 'Failed', attempts: 3 },
        { recipient: 'processing@example.com', status: 'Processing', attempts: 1 },
      ],
    })).toMatchObject({
      total: 3,
      successful: 1,
      failed: 1,
      remaining: 1,
      pending: 0,
      processing: 1,
      retrying: 0,
      deferred: 0,
      uncertain: 0,
    });
  });

  it('counts provider-submitted SMS messages as successful', () => {
    expect(getJobProgress({
      channel: 'sms',
      recipients: [
        { recipient: '+12025550123', status: 'Submitted', attempts: 2 },
        { recipient: '+12025550124', status: 'Failed', attempts: 1 },
      ],
    })).toMatchObject({ total: 2, successful: 1, failed: 1, remaining: 0 });
  });

  it('deduplicates case-insensitive email recipients regardless of retry attempts', () => {
    expect(getJobProgress({
      channel: 'email',
      recipients: [
        { recipient: 'person@example.com', status: 'Accepted', attempts: 3 },
        { recipient: 'PERSON@example.com', status: 'Accepted', attempts: 3 },
      ],
    })).toMatchObject({ total: 1, successful: 1, failed: 0, remaining: 0 });
  });

  it('emits recipient-level email statuses and outcome-derived counters', () => {
    const emitted = [];
    setSendingJobIo({
      to(room) {
        expect(room).toBe('user-1');
        return {
          emit(event, data) {
            emitted.push({ event, data });
          },
        };
      },
    });

    const job = {
      _id: 'job-1',
      userId: 'user-1',
      channel: 'email',
      recipients: [
        { recipient: 'person@example.com', status: 'Processing', attempts: 2 },
        { recipient: 'failed@example.com', status: 'Failed', attempts: 1 },
      ],
    };
    emitJobProgress(job, 'progress', job.recipients[0], { last: { subject: 'Hello', smtpUsed: 'primary' } });

    expect(emitted).toHaveLength(1);
    expect(emitted[0].event).toBe('email-send-progress');
    expect(emitted[0].data).toMatchObject({
      jobId: 'job-1',
      total: 2,
      successful: 0,
      failed: 1,
      remaining: 1,
      pending: 0,
      processing: 1,
      retrying: 0,
      deferred: 0,
      uncertain: 0,
      last: {
        email: 'person@example.com',
        status: 'Processing',
        subject: 'Hello',
        smtpUsed: 'primary',
      },
    });

  });

  it('reports retry, deferral, and uncertain states without counting retries as completed sends', () => {
    expect(getJobProgress({
      channel: 'email',
      recipients: [
        { recipient: 'retry@example.com', status: 'Retrying', attempts: 2 },
        { recipient: 'deferred@example.com', status: 'Deferred', attempts: 1 },
        { recipient: 'uncertain@example.com', status: 'Uncertain', attempts: 1 },
      ],
    })).toMatchObject({
      total: 3,
      successful: 0,
      failed: 0,
      pending: 0,
      processing: 0,
      retrying: 1,
      deferred: 1,
      uncertain: 1,
      remaining: 2,
    });
  });

  it('counts cancelled and uncertain outcomes separately from remaining work', () => {
    expect(getJobProgress({
      channel: 'email',
      recipients: [
        { recipient: 'cancelled@example.com', status: 'Cancelled' },
        { recipient: 'uncertain@example.com', status: 'Uncertain' },
        { recipient: 'pending@example.com', status: 'Pending' },
      ],
    })).toMatchObject({
      total: 3,
      remaining: 1,
      pending: 1,
      uncertain: 1,
      cancelled: 1,
    });
  });

  it('emits SMS provider statuses to the independent SMS progress event', () => {
    const emitted = [];
    setSendingJobIo({
      to() {
        return {
          emit(event, data) {
            emitted.push({ event, data });
          },
        };
      },
    });

    const job = {
      _id: 'sms-job',
      userId: 'user-1',
      channel: 'sms',
      recipients: [{ recipient: '+12025550123', status: 'Submitted', providerMessageId: 'provider-1' }],
    };
    emitJobProgress(job, 'progress', job.recipients[0], {
      last: { providerMessageId: 'provider-1' },
    });

    expect(emitted[0].event).toBe('sms-send-progress');
    expect(emitted[0].data).toMatchObject({
      total: 1,
      successful: 1,
      failed: 0,
      remaining: 0,
      last: {
        recipient: '+12025550123',
        status: 'Submitted',
        success: true,
        providerMessageId: 'provider-1',
      },
    });
  });
});
