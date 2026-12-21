const mongoose = require('mongoose');

const EmailLogSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  to: [String],
  bcc: [String],
  subject: String,
  body: String, // HTML version
  bodyPlainText: String, // Plain text version (optional, auto-generated if missing)
  ctaText: String, // Call-to-Action text (optional)
  ctaLink: String, // Call-to-Action link (optional)
  attachments: [String], // file paths or URLs
  replyTo: String,
  fromName: String,
  provider: String,
  providerMessageId: String,
  smtpUsed: String,
  fromEmail: String,
  senderSelectionMethod: { type: String, enum: ['Manual', 'Preview', 'Fallback'], default: 'Manual' },
  status: { type: String, enum: ['Pending','Queued','Processing','Accepted','Success','Failed','Deferred','Cancelled','Unknown','Uncertain'], default: 'Success' },
  error: String,
  subjectGenerationMethod: { type: String, enum: ['Manual', 'Preview'], default: 'Manual' },
  sentAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model('EmailLog', EmailLogSchema);
