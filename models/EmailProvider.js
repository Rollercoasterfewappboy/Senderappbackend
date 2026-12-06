const mongoose = require('mongoose');

const EmailProviderSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  provider: { type: String, enum: ['smtp', 'aws', 'resend'], required: true },
  smtp: [{
    name: { type: String, required: true }, // Label for the SMTP config
    enabled: { type: Boolean, default: true },
    host: { type: String, required: true },
    port: { type: String, required: true },
    username: String,
    password: String,
    encryption: { type: String, enum: ['ssl', 'tls', 'none'], default: 'ssl' },
    requireAuth: { type: Boolean, default: true },
  }],
  aws: {
    username: String,
    password: String,
    region: String,
  },
  resend: {
    apiKey: String,
  },
  fromEmail: String,
  fromEmailSelectionMode: { type: String, enum: ['Manual', 'Preview'], default: 'Manual' },
  fromNameSelectionMode: { type: String, enum: ['Manual', 'Preview', 'Hidden'], default: 'Manual' },
  subjectMode: { type: String, enum: ['Manual', 'Preview', 'Hidden'], default: 'Manual' },
  senderIdentities: [{
    email: String,
    name: String,
    department: String,
    role: String,
    verified: { type: Boolean, default: true },
    isActive: { type: Boolean, default: true },
    default: { type: Boolean, default: false },
  }],
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

EmailProviderSchema.index({ userId: 1, provider: 1 }, { unique: true });

module.exports = mongoose.model('EmailProvider', EmailProviderSchema);



// import mongoose from 'mongoose';

// const EmailProviderSchema = new mongoose.Schema({
//   userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
//   provider: { type: String, enum: ['smtp', 'aws', 'resend'], required: true },
//   smtp: {
//     host: String,
//     port: String,
//     username: String,
//     password: String,
//     encryption: { type: String, enum: ['ssl', 'tls'] },
//   },
//   aws: {
//     username: String,
//     password: String,
//     region: String,
//   },
//   resend: {
//     apiKey: String,
//   },
//   fromEmail: String,
//   createdAt: { type: Date, default: Date.now },
//   updatedAt: { type: Date, default: Date.now },
// });

// EmailProviderSchema.index({ userId: 1, provider: 1 }, { unique: true });

// export default mongoose.model('EmailProvider', EmailProviderSchema);
