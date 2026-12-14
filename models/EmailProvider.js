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
    multithreadingEnabled: { type: Boolean, default: false },
    threadCount: { type: Number, min: 1, max: 30, default: 5 },
    maxConcurrentConnections: { type: Number, min: 1, max: 30, default: 5 },
    connectionTimeout: { type: Number, min: 1000, max: 120000, default: 30000 },
    autoAdjustThreads: { type: Boolean, default: false },
    sendingDelayEnabled: { type: Boolean, default: false },
    sendingDelay: { type: Number, min: 0, max: 3600000, default: 0 },
    sendingDelayUnit: { type: String, enum: ['seconds', 'milliseconds'], default: 'seconds' },
    delayScope: { type: String, enum: ['global', 'per-thread'], default: 'global' },
    randomizedDelayEnabled: { type: Boolean, default: false },
    minimumDelay: { type: Number, min: 0, max: 3600000, default: 0 },
    maximumDelay: { type: Number, min: 0, max: 3600000, default: 0 },
    retryEnabled: { type: Boolean, default: false },
    maxRetryAttempts: { type: Number, min: 0, max: 10, default: 3 },
    lastSubmissionAt: Date,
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
