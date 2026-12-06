import { describe, it, expect } from 'vitest';
import { normalizeFromNameSelectionMode, selectSenderIdentity } from '../utils/fromEmailSelection.js';
import { analyzeEmailContent, selectBestBodyPhrase } from '../utils/emailContentAnalysis.js';
import { generateProfessionalSubject, getSubjectModeFromString } from '../utils/subjectGenerator.js';

describe('from email selection', () => {
  it('normalizes supported from-name selection modes', () => {
    expect(normalizeFromNameSelectionMode('preview')).toBe('Preview');
    expect(normalizeFromNameSelectionMode('HIDDEN')).toBe('Hidden');
    expect(normalizeFromNameSelectionMode('manual')).toBe('Manual');
  });

  it('normalizes the hidden subject generation mode', () => {
    expect(getSubjectModeFromString('Hidden')).toBe('Hidden');
    expect(getSubjectModeFromString('hidden auto-generate')).toBe('Hidden');
  });
// hi
  it('selects a body-derived phrase from the shared content analysis pipeline', () => {
    const analysis = analyzeEmailContent({
      body: '<html><body><h1>Quarterly Report Ready</h1><p>Your quarterly report is now available for review.</p></body></html>',
      bodyPlainText: 'Your quarterly report is now available for review.',
      attachments: [],
      user: { businessInfo: { businessName: 'Example Co' } },
    });

    const phrase = selectBestBodyPhrase(analysis);
    expect(phrase).toBe('Quarterly Report Ready');
  });

  it('chooses a billing sender for invoice content', () => {
    const providerDoc = {
      senderIdentities: [
        { email: 'sales@business.com', name: 'Sales', department: 'Sales', verified: true, isActive: true },
        { email: 'billing@business.com', name: 'Billing', department: 'Finance', verified: true, isActive: true },
      ],
    };

    const selection = selectSenderIdentity({
      body: '<p>Please review the attached invoice.</p>',
      subject: 'Invoice 2026-001',
      attachments: [{ filename: 'Invoice_2026_001.pdf', contentType: 'application/pdf' }],
      user: { businessInfo: { businessName: 'Example Co' } },
      providerDoc,
    });

    expect(selection.fromEmail).toBe('billing@business.com');
    expect(selection.selectionReason).toContain('invoice');
  });

  it('falls back to a safe default when no matching sender exists', () => {
    const providerDoc = { senderIdentities: [] };

    const selection = selectSenderIdentity({
      subject: 'Hello there',
      body: 'Just saying hi.',
      user: { businessInfo: { businessName: 'Example Co' } },
      providerDoc,
    });

    expect(selection.fromEmail).toBeTruthy();
    expect(selection.fallbackUsed).toBe(true);
  });

  it('generates a support-focused subject from the final HTML body', () => {
    const subject = generateProfessionalSubject({
      body: '<html><body><h1>Support Request</h1><p>We received your request about the delayed shipment and need to follow up.</p><div><a href="https://example.com/reply">Reply to this message</a></div></body></html>',
      bodyPlainText: '',
      attachments: [{ filename: 'issue.txt', contentType: 'text/plain' }],
      ctaText: 'Contact Support',
      ctaLink: 'https://example.com/support',
      fromName: 'Example Co',
      fromEmail: 'support@example.com',
      businessInfo: { businessName: 'Example Co' },
    });

    expect(subject.toLowerCase()).toContain('support');
  });

  it('selects a support sender identity from HTML support content', () => {
    const providerDoc = {
      senderIdentities: [
        { email: 'support@business.com', name: 'Support Team', department: 'Support', verified: true, isActive: true },
        { email: 'sales@business.com', name: 'Sales', department: 'Sales', verified: true, isActive: true },
      ],
    };

    const selection = selectSenderIdentity({
      subject: 'Support Request',
      body: '<html><body><h1>Support Request</h1><p>We need help with the delayed shipment and order status.</p><p>Please contact us as soon as possible.</p></body></html>',
      bodyPlainText: '',
      attachments: [],
      user: { businessInfo: { businessName: 'Example Co' } },
      providerDoc,
    });

    expect(selection.fromEmail).toBe('support@business.com');
  });

  it('caps auto-generated subjects when the body analysis resolves a very long phrase', () => {
    const longText = 'Your invoice is ready for review and includes the complete billing details and payment instructions for this billing cycle as well as the attached statement and the follow-up reminder for the account team.';
    const subject = generateProfessionalSubject({
      body: `<html><body><p>${longText}</p></body></html>`,
      bodyPlainText: longText,
      attachments: [],
      ctaText: '',
      ctaLink: '',
      fromName: 'Example Co',
      fromEmail: 'billing@example.com',
      businessInfo: { businessName: 'Example Co' },
    });

    expect(subject.length).toBeLessThanOrEqual(180);
    expect(subject.length).toBeLessThan(2000);
  });

  it('uses a provided frontend analysis for subject generation', () => {
    const subject = generateProfessionalSubject({
      body: '<p>Just a friendly note.</p>',
      bodyPlainText: 'Just a friendly note.',
      attachments: [],
      ctaText: '',
      ctaLink: '',
      fromName: 'Example Co',
      fromEmail: 'hello@example.com',
      businessInfo: { businessName: 'Example Co' },
      analysis: {
        category: 'support',
        intent: 'support',
        businessName: 'Example Co',
        visibleText: 'Need help with the delayed shipment',
        subjectPhrase: 'Need help with the delayed shipment',
        selectionHints: { category: 'support', intent: 'support', businessName: 'Example Co' },
      },
    });

    expect(subject.toLowerCase()).toContain('need help');
  });

  it('uses a provided frontend analysis for sender selection', () => {
    const providerDoc = {
      senderIdentities: [
        { email: 'support@business.com', name: 'Support Team', department: 'Support', verified: true, isActive: true },
        { email: 'sales@business.com', name: 'Sales', department: 'Sales', verified: true, isActive: true },
      ],
    };

    const selection = selectSenderIdentity({
      subject: 'Quick question',
      body: '<p>Just a friendly note.</p>',
      bodyPlainText: 'Just a friendly note.',
      attachments: [],
      user: { businessInfo: { businessName: 'Example Co' } },
      providerDoc,
      analysis: {
        category: 'support',
        intent: 'support',
        businessName: 'Example Co',
        visibleText: 'Need help with the delayed shipment',
        selectionHints: { category: 'support', intent: 'support', businessName: 'Example Co' },
      },
    });

    expect(selection.fromEmail).toBe('support@business.com');
    expect(selection.selectionReason).toContain('support');
  });

  it('extracts a subject phrase from the email heading content', () => {
    const subject = generateProfessionalSubject({
      body: '<html><body><h1>Payroll Statement Available</h1><p>Your payroll statement for the current pay period is now available.</p></body></html>',
      bodyPlainText: '',
      attachments: [],
      ctaText: '',
      ctaLink: '',
      fromName: 'Example Co',
      fromEmail: 'payroll@example.com',
      businessInfo: { businessName: 'Example Co' },
    });

    expect(subject).toContain('Payroll Statement Available');
  });

  it('matches a payroll sender identity from the body content', () => {
    const providerDoc = {
      senderIdentities: [
        { email: 'payroll@business.com', name: 'Payroll Team', department: 'Payroll', verified: true, isActive: true },
        { email: 'support@business.com', name: 'Support Team', department: 'Support', verified: true, isActive: true },
      ],
    };

    const selection = selectSenderIdentity({
      subject: '',
      body: '<html><body><h1>Payroll Statement Available</h1><p>Your payroll statement for the current pay period is now available for review.</p></body></html>',
      bodyPlainText: 'Your payroll statement is available for review.',
      attachments: [],
      user: { businessInfo: { businessName: 'Example Co' } },
      providerDoc,
    });

    expect(selection.fromEmail).toBe('payroll@business.com');
  });

  it('uses a body-derived from name when no explicit sender is present', () => {
    const providerDoc = { senderIdentities: [] };

    const selection = selectSenderIdentity({
      subject: '',
      body: '<html><body><h1>Payroll Department</h1><p>Your payroll statement is now available for review.</p></body></html>',
      bodyPlainText: 'Your payroll statement is now available for review.',
      attachments: [],
      user: { businessInfo: { businessName: 'Example Co' } },
      providerDoc,
    });

    expect(selection.fromName).toBe('Payroll Department');
  });

  it('prefers explicit senderFrontend or senderBackend values over body-based inference', () => {
    const providerDoc = {
      senderIdentities: [
        { email: 'payroll@business.com', name: 'Payroll Team', department: 'Payroll', verified: true, isActive: true },
        { email: 'support@business.com', name: 'Support Team', department: 'Support', verified: true, isActive: true },
      ],
    };

    const selection = selectSenderIdentity({
      senderFrontend: 'ops@business.com',
      senderBackend: 'finance@business.com',
      subject: '',
      body: '<html><body><h1>Payroll Statement Available</h1><p>Your payroll statement is now available.</p></body></html>',
      bodyPlainText: 'Your payroll statement is available.',
      attachments: [],
      user: { businessInfo: { businessName: 'Example Co' } },
      providerDoc,
    });

    expect(selection.fromEmail).toBe('ops@business.com');
    expect(selection.selectionMethod).toBe('explicit');
  });
});
