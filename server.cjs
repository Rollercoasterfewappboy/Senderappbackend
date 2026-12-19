const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: path.join(__dirname, '.env') });

const fs = require('fs');
const { getUploadsDirectory } = require('./utils/storagePaths.js');
const emailRoutes = require('./routes/email.js');

const BACKEND_ROOT = __dirname;
const UPLOADS_DIR = getUploadsDirectory();

const requiredEnvironmentVariables = [
  'MONGODB_URI',
  'JWT_SECRET',
];
if (process.env.ELECTRON_IS_PACKAGED !== '1') {
  requiredEnvironmentVariables.push('GLOBAL_ADMIN_EMAIL', 'GLOBAL_ADMIN_PASSWORD');
}
const missingEnvironmentVariables = requiredEnvironmentVariables.filter(
  (key) => !process.env[key]?.trim()
);
if (missingEnvironmentVariables.length > 0) {
  throw new Error(`Missing required environment variables: ${missingEnvironmentVariables.join(', ')}`);
}

const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const { createServer } = require('http');
const { Server } = require('socket.io');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const AuthSession = require('./models/AuthSession.js');

// Import routes
const authRoutes = require('./routes/auth.js');
// removed route modules for items, notifications, tickets, advertisements, escrow
const userRoutes = require('./routes/users.js');
const globalAdminRoutes = require('./routes/globalAdmin.js');
const globalLicenseRoutes = require('./routes/globalLicense.js');
// globalAdminEscrow route removed along with escrow ticket model
const notesRoutes = require('./routes/notes.js')
const smsRoutes = require('./routes/sms.js');
const compositionRoutes = require('./routes/composition.js');
const sorterRoutes = require('./routes/sorter.js');
const emailVerifierRoutes = require('./routes/emailVerifier.js');
const senderLicenseRoutes = require('./routes/senderLicense.js');
const { recoverQueuedJobs, setSendingJobIo } = require('./services/sendingJobs.js');
const { migrateLegacyEmailJobs } = require('./services/sendingRecipients.js');
const { recoverSorterJobs } = require('./services/sorterJobs.js');
const { recoverEmailVerificationJobs } = require('./services/emailVerificationJobs.js');
const { closeSmtpTransports } = require('./utils/emailSenders.js');
const { isAllowedSocketOrigin } = require('./utils/socketOriginPolicy.js');

// Import middleware
const { authenticateToken } = require('./middleware/auth.js');

const app = express();
const server = createServer(app);

const allowedOrigins = new Set();
const addAllowedOrigin = (value) => {
  if (!value || value === 'null') return;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      allowedOrigins.add(parsed.origin);
    }
  } catch (error) {
    console.warn('[CORS] Ignoring invalid configured frontend origin');
  }
};

String(process.env.FRONTEND_URL || '').split(',').forEach(addAllowedOrigin);
String(process.env.CLIENT_URL || '').split(',').forEach(addAllowedOrigin);
[
  'https://inboxguaranteed.xyz',
  'https://www.inboxguaranteed.xyz',
].forEach(addAllowedOrigin);

[
  'http://127.0.0.1:5173',
  'http://localhost:5173',
].forEach((origin) => allowedOrigins.add(origin));

const isAllowedOrigin = (origin) => isAllowedSocketOrigin(origin, allowedOrigins);
const isAllowedHttpOrigin = (origin) => (
  !origin
  || origin === 'file://'
  || allowedOrigins.has(origin)
);

const corsMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const corsOptions = {
  origin: (origin, callback) => {
    if (isAllowedHttpOrigin(origin)) return callback(null, true);
    return callback(new Error('CORS origin not allowed'));
  },
  methods: corsMethods,
  allowedHeaders: ['Content-Type', 'Authorization', 'X-User-Public-IP'],
  credentials: true,
  optionsSuccessStatus: 200,
};

const io = new Server(server, {
  cors: corsOptions,
  allowRequest: (req, callback) => {
    callback(null, isAllowedOrigin(req.headers.origin));
  },
});
setSendingJobIo(io);

// ✅ Trust proxy for secure deployments (supports Render/Vercel and other proxies)
app.set('trust proxy', false);

// Middleware
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    contentSecurityPolicy: false, // Frontend handles CSP via meta tags for Electron
  })
);

// Ensure a permissive CSP is always present (explicit override for packaged/Electron runtime)
app.use((req, res, next) => {
  const permissiveCSP = "default-src *; connect-src * data: blob:; script-src * 'unsafe-inline' 'unsafe-eval'; style-src * 'unsafe-inline'; font-src * data:; img-src * data: blob:; media-src *; frame-src *;";
  try {
    res.setHeader('Content-Security-Policy', permissiveCSP);
  } catch (err) {
    // ignore header errors
  }
  next();
});

// ✅ IP handling is now managed through GlobalAdmin authorized IP system
// Use real client IPs - no longer using hardcoded TEST_PUBLIC_IP mock

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // limit each IP
  // Disable trust proxy for rate limiting to prevent bypass
  trustProxy: false,
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false,  // Disable the `X-RateLimit-*` headers
  handler: (req, res /*, next */) => {
    return res.status(429).json({
      message: 'Too many requests from this IP, please try again later.'
    })
  }
});
app.use('/api/', limiter);

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Serve static files from uploads directory with the same origin policy as the API.
app.use('/uploads', cors(corsOptions), (req, res, next) => {
  // Allow uploads to be accessed without CSP restrictions
  res.removeHeader('Content-Security-Policy');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});
app.use('/uploads', express.static(UPLOADS_DIR, {
  maxAge: '1d',
  etag: false
}));

// ---------------------
// Socket.IO with JWT auth
// ---------------------
io.use((socket, next) => {
  (async () => {
  try {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('No token provided'));

    const preliminary = jwt.decode(token);
    const decoded = process.env.CENTRAL_AUTH_VALIDATE_URL && preliminary?.sid
      ? preliminary
      : jwt.verify(token, process.env.JWT_SECRET);
    if (!decoded.sid) return next(new Error('Session credentials required'));
    if (process.env.CENTRAL_AUTH_VALIDATE_URL) {
      const response = await fetch(process.env.CENTRAL_AUTH_VALIDATE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ sessionId: decoded.sid }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return next(new Error('Central authentication session is inactive'));
    } else {
      const session = await AuthSession.findOne({ sessionId: decoded.sid, userId: decoded.userId, status: 'Active' });
      if (!session || session.expiresAt <= new Date()) return next(new Error('Session is inactive'));
    }
    socket.user = decoded; // attach user info
    next();
  } catch (err) {
    console.error('Socket auth error:', err.message);
    return next(new Error('Invalid token'));
  }
  })();
});

io.on('connection', (socket) => {
  console.log('User connected:', socket.id, 'UserID:', socket.user?.userId || socket.user?._id || 'unknown');

  socket.on('join-room', (userId) => {
    socket.join(userId);
    console.log(`User ${userId} joined room`);
  });

  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
  });
});

// Make io available in routes
app.set('io', io);

// ---------------------
// Routes
// ---------------------
app.use('/api/auth', authRoutes);
// Legacy mount for compatibility with older frontends that call '/auth/*'
app.use('/auth', authRoutes);

// Users routes contain public endpoints (register, verify) and protected endpoints.
// Protect protected endpoints inside users.js
app.use('/api/users', userRoutes);

// Register email and SMS routes with both API and legacy root prefixes.
app.use('/api/email', emailRoutes);
app.use('/email', emailRoutes);
app.use('/api/sms', smsRoutes);
app.use('/sms', smsRoutes);
app.use('/api/composition', compositionRoutes);
app.use('/composition', compositionRoutes);
app.use('/api/sorter', sorterRoutes);
app.use('/sorter', sorterRoutes);
app.use('/api/email-verifier', emailVerifierRoutes);
app.use('/email-verifier', emailVerifierRoutes);
app.use('/api/sender-license', senderLicenseRoutes);
app.use('/sender-license', senderLicenseRoutes);
app.use('/api/global-license', globalLicenseRoutes);
app.use('/global-license', globalLicenseRoutes);
app.use('/api/notes', authenticateToken, notesRoutes);
app.use('/notes', authenticateToken, notesRoutes);

// Global admin routes (must appear after /api/users since auth middleware uses it)
app.use('/api/global-admin', globalAdminRoutes);
app.use('/global-admin', globalAdminRoutes);

// ---------------------
// Health check
// ---------------------
app.get('/api/health', (req, res) => {
  const databaseReady = mongoose.connection.readyState === 1;
  res.status(databaseReady ? 200 : 503).json({
    status: databaseReady ? 'OK' : 'STARTING',
    database: databaseReady ? 'connected' : 'connecting',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

// Email configuration diagnostic endpoint
// ---------------------
app.get('/api/admin/email-config', authenticateToken, (req, res) => {
  // Only admins can check email config
  if (!req.user?.adminConfig?.isAdmin) {
    return res.status(403).json({ message: 'Admin access required' })
  }

  const emailConfig = {
    hasResendApiKey: !!process.env.RESEND_API_KEY,
    resendApiKeyLength: process.env.RESEND_API_KEY?.length || 0,
    emailFrom: process.env.EMAIL_FROM,
    frontendUrl: process.env.FRONTEND_URL,
    nodeEnv: process.env.NODE_ENV,
    timestamp: new Date().toISOString()
  }
  
  res.json(emailConfig)
});

// Test email endpoint for debugging
// ---------------------
app.post('/api/admin/test-email', authenticateToken, async (req, res) => {
  // Only admins can test emails
  if (!req.user?.adminConfig?.isAdmin) {
    return res.status(403).json({ message: 'Admin access required' })
  }

  try {
    const { testEmail } = req.body
    
    if (!testEmail) {
      return res.status(400).json({ message: 'Test email address required' })
    }

    const { sendNoteReminderEmail } = require('./utils/email.js')
    
    console.log(`\n📧 [TEST] Sending test reminder email to: ${testEmail}`)
    console.log(`📧 [TEST] Using EMAIL_FROM: ${process.env.EMAIL_FROM}`)
    console.log(`📧 [TEST] Resend API Key configured: ${!!process.env.RESEND_API_KEY}`)

    const result = await sendNoteReminderEmail(
      testEmail,
      'Test User',
      'Test Scheduled Note',
      'This is a test note to verify email delivery is working correctly.',
      'Jan 31, 2026',
      '14:30',
      req.user.preferredTimezone || 'UTC'
    )

    console.log(`✅ [TEST] Email test successful. Response:`, result)

    return res.json({
      success: true,
      message: 'Test email sent successfully',
      emailTo: testEmail,
      resendResponse: result,
      timestamp: new Date().toISOString()
    })
  } catch (error) {
    console.error(`❌ [TEST] Email test failed:`, error)
    
    return res.status(500).json({
      success: false,
      message: 'Test email failed',
      error: error.message,
      fullError: error.toString(),
      timestamp: new Date().toISOString()
    })
  }
});

// ---------------------
// Error handling
// ---------------------
app.use((err, req, res, next) => {
  console.error(err.stack);
  const isCorsRejection = err.message === 'CORS origin not allowed';
  res.status(isCorsRejection ? 403 : 500).json({
    message: isCorsRejection ? 'Origin not allowed' : 'Something went wrong!',
    error: process.env.NODE_ENV === 'development' ? err.message : undefined,
  });
});

// 404 handler
app.use('*', (req, res) => {
  res.status(404).json({ message: 'Route not found' });
});

const PORT = Number(process.env.PORT || 5000);
const HOST =  '0.0.0.0';

// Bank encryption support has been retired. The old validation function
// is kept for reference but no longer performs any checks or requires
// an environment variable. The application will function without
// a BANK_ENCRYPTION_KEY.
function validateEncryptionKeyOnStartup() {
  // no-op
}

let mongoConnectPromise = null;
let mongoRetryTimer = null;
let jobsRecovered = false;

async function connectToMongo() {
  if (mongoose.connection.readyState === 1) return;
  if (mongoConnectPromise) return mongoConnectPromise;

  mongoConnectPromise = mongoose.connect(
    process.env.MONGODB_URI,
    {
      serverSelectionTimeoutMS: 30000,
      connectTimeoutMS: 20000,
      socketTimeoutMS: 60000,
      family: 4,
      retryReads: true,
      retryWrites: true,
    }
  ).then(async () => {
    console.log('Connected to MongoDB successfully');
    if (!jobsRecovered) {
      try {
        const migration = await migrateLegacyEmailJobs();
        console.log(`Migrated ${migration.migratedRecipients} legacy email recipient(s) across ${migration.migratedJobs} job(s)`);
        await recoverQueuedJobs();
        jobsRecovered = true;
        console.log('Recovered queued and interrupted sending jobs');
        const sorterJobsRecovered = await recoverSorterJobs();
        console.log(`Recovered ${sorterJobsRecovered} interrupted Email Sorter task(s) as paused`);
        const verifierJobsRecovered = await recoverEmailVerificationJobs();
        console.log(`Recovered ${verifierJobsRecovered} interrupted Email Verifier task(s) as paused`);
      } catch (recoveryError) {
        jobsRecovered = false;
        console.error('Failed to recover sending jobs:', recoveryError.message);
      }
    }
  }).catch((error) => {
    console.error(`MongoDB connection unavailable: ${error.message}`);
    throw error;
  }).finally(() => {
    mongoConnectPromise = null;
  });

  return mongoConnectPromise;
}

function scheduleMongoRetry() {
  if (mongoRetryTimer) return;
  mongoRetryTimer = setTimeout(() => {
    mongoRetryTimer = null;
    connectToMongo().catch(() => {});
  }, 15000);
}

async function startServer() {
  try {
    validateEncryptionKeyOnStartup();

    const serverReadyPromise = new Promise((resolve, reject) => {
      server.once('error', (err) => {
        reject(err);
      });

      server.listen(PORT, HOST, () => {
        process.env.PORT = String(PORT);
        console.log(`Server running on http://${HOST}:${PORT}`);
        console.log(`Frontend origin: ${process.env.FRONTEND_URL || 'file:// (Electron)'}`);
        resolve();
      });
    });
    await serverReadyPromise;

    console.log('Starting MongoDB connection...');
    connectToMongo().catch((error) => {
        console.error('Initial MongoDB connection failed; automatic retry will continue:', error.message);
    });
    return true;
  } catch (error) {
    console.error('Failed to start server:', error.message);
    console.error('Error details:', error);
    try {
      server.close(() => {
        console.log('Server closed after failed startup');
      });
    } catch (closeError) {
      console.warn('Error closing server after failed startup:', closeError.message);
    }
    return false;
  }
}

// ---------------------
// MongoDB events
// ---------------------
mongoose.connection.on('error', (error) => {
  console.error('MongoDB connection error:', error);
  scheduleMongoRetry();
});

mongoose.connection.on('connected', () => {
  if (mongoRetryTimer) {
    clearTimeout(mongoRetryTimer);
    mongoRetryTimer = null;
  }
});

mongoose.connection.on('disconnected', () => {
  console.log('MongoDB disconnected');
  scheduleMongoRetry();
});

async function stopServer() {
  if (mongoRetryTimer) {
    clearTimeout(mongoRetryTimer);
    mongoRetryTimer = null;
  }

  try {
    closeSmtpTransports();
    await mongoose.connection.close();
    console.log('MongoDB connection closed');
    await new Promise((resolve, reject) => {
      if (!server.listening) return resolve();
      server.close((error) => {
        if (error) return reject(error);
        resolve();
      });
    });
    console.log('Server closed');
  } catch (error) {
    console.error('Error during shutdown:', error);
    throw error;
  }
}

// Graceful shutdown
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    console.log('Shutting down gracefully...');
    try {
      await stopServer();
      process.exit(0);
    } catch (error) {
      process.exit(1);
    }
  });
}

const serverStartup = startServer();

module.exports = { io, stopServer, serverStartup };









// import emailRoutes from './routes/email.js';
// import dotenv from 'dotenv';
// dotenv.config();

// import express from 'express';
// import cors from 'cors';
// import mongoose from 'mongoose';
// import { createServer } from 'http';
// import { Server } from 'socket.io';
// import helmet from 'helmet';
// import rateLimit from 'express-rate-limit';
// import jwt from 'jsonwebtoken';

// // Import routes
// import authRoutes from './routes/auth.js';
// // removed route modules for items, notifications, tickets, advertisements, escrow
// import userRoutes from './routes/users.js';
// import globalAdminRoutes from './routes/globalAdmin.js';
// // globalAdminEscrow route removed along with escrow ticket model
// import notesRoutes from './routes/notes.js'
// import smsRoutes from './routes/sms.js';

// // Import middleware
// import { authenticateToken } from './middleware/auth.js';

// const app = express();
// const server = createServer(app);

// const io = new Server(server, {
//   cors: {
//     origin: process.env.FRONTEND_URL || 'http://localhost:5173',
//     methods: ['GET', 'POST', 'PUT', 'DELETE'],
//     credentials: true,
//   },
// });

// // ✅ Trust proxy for secure deployments
// app.set('trust proxy', 1);

// // Middleware
// app.use(
//   helmet({
//     crossOriginResourcePolicy: { policy: "cross-origin" }
//   })
// );


// app.use(
//   cors({
//     origin: process.env.FRONTEND_URL || 'http://localhost:5173',
//     credentials: true,
//   })
// );

// const limiter = rateLimit({
//   windowMs: 15 * 60 * 1000, // 15 minutes
//   max: 1000, // limit each IP
// });
// app.use('/api/', limiter);

// app.use(express.json({ limit: '50mb' }));
// app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// // Serve static files from uploads directory with CORS headers
// app.use('/uploads', (req, res, next) => {
//   // Allow all origins to access static files (logos, images, etc.)
//   res.header('Access-Control-Allow-Origin', '*');
//   res.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
//   res.header('Access-Control-Allow-Headers', 'Content-Type');
//   res.removeHeader('Access-Control-Allow-Credentials');
//   if (req.method === 'OPTIONS') {
//     return res.sendStatus(200);
//   }
//   next();
// });
// app.use('/uploads', express.static('uploads', {
//   maxAge: '1d',
//   etag: false
// }));

// // ---------------------
// // Socket.IO with JWT auth
// // ---------------------
// io.use((socket, next) => {
//   try {
//     const token = socket.handshake.auth?.token;
//     if (!token) return next(new Error('No token provided'));

//     const decoded = jwt.verify(token, process.env.JWT_SECRET);
//     socket.user = decoded; // attach user info
//     next();
//   } catch (err) {
//     console.error('Socket auth error:', err.message);
//     return next(new Error('Invalid token'));
//   }
// });

// io.on('connection', (socket) => {
//   console.log('User connected:', socket.id, 'UserID:', socket.user?._id);

//   socket.on('join-room', (userId) => {
//     socket.join(userId);
//     console.log(`User ${userId} joined room`);
//   });

//   socket.on('disconnect', () => {
//     console.log('User disconnected:', socket.id);
//   });
// });

// // Make io available in routes
// app.set('io', io);

// // ---------------------
// // Routes
// // ---------------------
// app.use('/api/auth', authRoutes);

// // Users routes contain public endpoints (register, verify) and protected endpoints.
// // Protect protected endpoints inside users.js
// app.use('/api/users', userRoutes);

// // Register email routes
// app.use('/api/email', emailRoutes);
// app.use('/api/sms', smsRoutes);
// app.use('/api/notes', authenticateToken, notesRoutes);

// // Global admin routes (must appear after /api/users since auth middleware uses it)
// app.use('/api/global-admin', globalAdminRoutes);

// // ---------------------
// // Health check
// // ---------------------
// app.get('/api/health', (req, res) => {
//   res.json({
//     status: 'OK',
//     timestamp: new Date().toISOString(),
//     uptime: process.uptime(),
//   });
// });

// // Email configuration diagnostic endpoint
// // ---------------------
// app.get('/api/admin/email-config', authenticateToken, (req, res) => {
//   // Only admins can check email config
//   if (!req.user?.adminConfig?.isAdmin) {
//     return res.status(403).json({ message: 'Admin access required' })
//   }

//   const emailConfig = {
//     hasResendApiKey: !!process.env.RESEND_API_KEY,
//     resendApiKeyLength: process.env.RESEND_API_KEY?.length || 0,
//     emailFrom: process.env.EMAIL_FROM,
//     frontendUrl: process.env.FRONTEND_URL,
//     nodeEnv: process.env.NODE_ENV,
//     timestamp: new Date().toISOString()
//   }
  
//   res.json(emailConfig)
// });

// // Test email endpoint for debugging
// // ---------------------
// app.post('/api/admin/test-email', authenticateToken, async (req, res) => {
//   // Only admins can test emails
//   if (!req.user?.adminConfig?.isAdmin) {
//     return res.status(403).json({ message: 'Admin access required' })
//   }

//   try {
//     const { testEmail } = req.body
    
//     if (!testEmail) {
//       return res.status(400).json({ message: 'Test email address required' })
//     }

//     const { sendNoteReminderEmail } = await import('./utils/email.js')
    
//     console.log(`\n📧 [TEST] Sending test reminder email to: ${testEmail}`)
//     console.log(`📧 [TEST] Using EMAIL_FROM: ${process.env.EMAIL_FROM}`)
//     console.log(`📧 [TEST] Resend API Key configured: ${!!process.env.RESEND_API_KEY}`)

//     const result = await sendNoteReminderEmail(
//       testEmail,
//       'Test User',
//       'Test Scheduled Note',
//       'This is a test note to verify email delivery is working correctly.',
//       'Jan 31, 2026',
//       '14:30',
//       req.user.preferredTimezone || 'UTC'
//     )

//     console.log(`✅ [TEST] Email test successful. Response:`, result)

//     return res.json({
//       success: true,
//       message: 'Test email sent successfully',
//       emailTo: testEmail,
//       resendResponse: result,
//       timestamp: new Date().toISOString()
//     })
//   } catch (error) {
//     console.error(`❌ [TEST] Email test failed:`, error)
    
//     return res.status(500).json({
//       success: false,
//       message: 'Test email failed',
//       error: error.message,
//       fullError: error.toString(),
//       timestamp: new Date().toISOString()
//     })
//   }
// });

// // ---------------------
// // Error handling
// // ---------------------
// app.use((err, req, res, next) => {
//   console.error(err.stack);
//   res.status(500).json({
//     message: 'Something went wrong!',
//     error: process.env.NODE_ENV === 'development' ? err.message : undefined,
//   });
// });

// // 404 handler
// app.use('*', (req, res) => {
//   res.status(404).json({ message: 'Route not found' });
// });

// const PORT = process.env.PORT || 5000;

// // Validate encryption configuration on startup
// function validateEncryptionKeyOnStartup() {
//   const raw = process.env.BANK_ENCRYPTION_KEY
//   if (!raw) {
//     console.warn('⚠️ Warning: BANK_ENCRYPTION_KEY not set. Bank detail encryption will be unavailable.')
//     return
//   }

//   // Attempt base64 decode
//   let buf
//   try {
//     buf = Buffer.from(raw, 'base64')
//   } catch (err) {
//     console.error('Invalid BANK_ENCRYPTION_KEY: not valid base64')
//     process.exit(1)
//   }

//   if (buf.length !== 32) {
//     console.warn(`⚠️ Warning: BANK_ENCRYPTION_KEY is ${buf.length} bytes instead of 32. Using as-is.`)
//     return
//   }

//   console.log('✅ Bank encryption key validated')
// }

// // ---------------------
// // Start server
// // ---------------------
// async function startServer() {
//   try {
//     validateEncryptionKeyOnStartup()

//     console.log('Connecting to MongoDB...');
//     await mongoose.connect(
//       process.env.MONGODB_URI || 'mongodb://localhost:27017/marketbook-solution',
//       {
//         useNewUrlParser: true,
//         useUnifiedTopology: true,
//       }
//     );
//     console.log('Connected to MongoDB successfully');

//     // Start the email reminder job
//     console.log('Initializing scheduled note reminder job...')
//     // email reminder job removed

//     server.listen(PORT, () => {
//       console.log(`Server running on port ${PORT}`);
//       console.log(`Frontend URL: ${process.env.FRONTEND_URL || 'http://localhost:5173'}`);
//     });
//   } catch (error) {
//     console.error('Failed to start server:', error.message);
//     console.error('Error details:', error);
//     process.exit(1);
//   }
// }

// // ---------------------
// // MongoDB events
// // ---------------------
// mongoose.connection.on('error', (error) => {
//   console.error('MongoDB connection error:', error);
// });

// mongoose.connection.on('disconnected', () => {
//   console.log('MongoDB disconnected');
// });

// // Graceful shutdown
// process.on('SIGINT', async () => {
//   console.log('Shutting down gracefully...');
//   try {
//     await mongoose.connection.close();
//     console.log('MongoDB connection closed');
//     server.close(() => {
//       console.log('Server closed');
//       process.exit(0);
//     });
//   } catch (error) {
//     console.error('Error during shutdown:', error);
//     process.exit(1);
//   }
// });

// startServer();

// export { io };







// import emailRoutes from './routes/email.js';
// import dotenv from 'dotenv';
// dotenv.config();

// import express from 'express';
// import cors from 'cors';
// import mongoose from 'mongoose';
// import { createServer } from 'http';
// import { Server } from 'socket.io';
// import helmet from 'helmet';
// import rateLimit from 'express-rate-limit';
// import jwt from 'jsonwebtoken';

// // Import routes
// import authRoutes from './routes/auth.js';
// // removed route modules for items, notifications, tickets, advertisements, escrow
// import userRoutes from './routes/users.js';
// import globalAdminRoutes from './routes/globalAdmin.js';
// // globalAdminEscrow route removed along with escrow ticket model
// import notesRoutes from './routes/notes.js'
// import smsRoutes from './routes/sms.js';

// // Import middleware
// import { authenticateToken } from './middleware/auth.js';

// const app = express();
// const server = createServer(app);

// const io = new Server(server, {
//   cors: {
//     origin: process.env.FRONTEND_URL || 'http://localhost:5173',
//     methods: ['GET', 'POST', 'PUT', 'DELETE'],
//     credentials: true,
//   },
// });

// // ✅ Trust proxy for secure deployments
// app.set('trust proxy', 1);

// // Middleware
// app.use(
//   helmet({
//     crossOriginResourcePolicy: { policy: "cross-origin" }
//   })
// );


// app.use(
//   cors({
//     origin: process.env.FRONTEND_URL || 'http://localhost:5173',
//     credentials: true,
//   })
// );

// const limiter = rateLimit({
//   windowMs: 15 * 60 * 1000, // 15 minutes
//   max: 1000, // limit each IP
// });
// app.use('/api/', limiter);

// app.use(express.json({ limit: '50mb' }));
// app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// // Serve static files from uploads directory with CORS headers
// app.use('/uploads', (req, res, next) => {
//   // Allow all origins to access static files (logos, images, etc.)
//   res.header('Access-Control-Allow-Origin', '*');
//   res.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
//   res.header('Access-Control-Allow-Headers', 'Content-Type');
//   res.removeHeader('Access-Control-Allow-Credentials');
//   if (req.method === 'OPTIONS') {
//     return res.sendStatus(200);
//   }
//   next();
// });
// app.use('/uploads', express.static('uploads', {
//   maxAge: '1d',
//   etag: false
// }));

// // ---------------------
// // Socket.IO with JWT auth
// // ---------------------
// io.use((socket, next) => {
//   try {
//     const token = socket.handshake.auth?.token;
//     if (!token) return next(new Error('No token provided'));

//     const decoded = jwt.verify(token, process.env.JWT_SECRET);
//     socket.user = decoded; // attach user info
//     next();
//   } catch (err) {
//     console.error('Socket auth error:', err.message);
//     return next(new Error('Invalid token'));
//   }
// });

// io.on('connection', (socket) => {
//   console.log('User connected:', socket.id, 'UserID:', socket.user?._id);

//   socket.on('join-room', (userId) => {
//     socket.join(userId);
//     console.log(`User ${userId} joined room`);
//   });

//   socket.on('disconnect', () => {
//     console.log('User disconnected:', socket.id);
//   });
// });

// // Make io available in routes
// app.set('io', io);

// // ---------------------
// // Routes
// // ---------------------
// app.use('/api/auth', authRoutes);

// // Users routes contain public endpoints (register, verify) and protected endpoints.
// // Protect protected endpoints inside users.js
// app.use('/api/users', userRoutes);

// // Register email routes
// app.use('/api/email', emailRoutes);
// app.use('/api/sms', smsRoutes);
// app.use('/api/notes', authenticateToken, notesRoutes);

// // ---------------------
// // Health check
// // ---------------------
// app.get('/api/health', (req, res) => {
//   res.json({
//     status: 'OK',
//     timestamp: new Date().toISOString(),
//     uptime: process.uptime(),
//   });
// });

// // Email configuration diagnostic endpoint
// // ---------------------
// app.get('/api/admin/email-config', authenticateToken, (req, res) => {
//   // Only admins can check email config
//   if (!req.user?.adminConfig?.isAdmin) {
//     return res.status(403).json({ message: 'Admin access required' })
//   }

//   const emailConfig = {
//     hasResendApiKey: !!process.env.RESEND_API_KEY,
//     resendApiKeyLength: process.env.RESEND_API_KEY?.length || 0,
//     emailFrom: process.env.EMAIL_FROM,
//     frontendUrl: process.env.FRONTEND_URL,
//     nodeEnv: process.env.NODE_ENV,
//     timestamp: new Date().toISOString()
//   }
  
//   res.json(emailConfig)
// });

// // Test email endpoint for debugging
// // ---------------------
// app.post('/api/admin/test-email', authenticateToken, async (req, res) => {
//   // Only admins can test emails
//   if (!req.user?.adminConfig?.isAdmin) {
//     return res.status(403).json({ message: 'Admin access required' })
//   }

//   try {
//     const { testEmail } = req.body
    
//     if (!testEmail) {
//       return res.status(400).json({ message: 'Test email address required' })
//     }

//     const { sendNoteReminderEmail } = await import('./utils/email.js')
    
//     console.log(`\n📧 [TEST] Sending test reminder email to: ${testEmail}`)
//     console.log(`📧 [TEST] Using EMAIL_FROM: ${process.env.EMAIL_FROM}`)
//     console.log(`📧 [TEST] Resend API Key configured: ${!!process.env.RESEND_API_KEY}`)

//     const result = await sendNoteReminderEmail(
//       testEmail,
//       'Test User',
//       'Test Scheduled Note',
//       'This is a test note to verify email delivery is working correctly.',
//       'Jan 31, 2026',
//       '14:30',
//       req.user.preferredTimezone || 'UTC'
//     )

//     console.log(`✅ [TEST] Email test successful. Response:`, result)

//     return res.json({
//       success: true,
//       message: 'Test email sent successfully',
//       emailTo: testEmail,
//       resendResponse: result,
//       timestamp: new Date().toISOString()
//     })
//   } catch (error) {
//     console.error(`❌ [TEST] Email test failed:`, error)
    
//     return res.status(500).json({
//       success: false,
//       message: 'Test email failed',
//       error: error.message,
//       fullError: error.toString(),
//       timestamp: new Date().toISOString()
//     })
//   }
// });

// // ---------------------
// // Error handling
// // ---------------------
// app.use((err, req, res, next) => {
//   console.error(err.stack);
//   res.status(500).json({
//     message: 'Something went wrong!',
//     error: process.env.NODE_ENV === 'development' ? err.message : undefined,
//   });
// });

// // 404 handler
// app.use('*', (req, res) => {
//   res.status(404).json({ message: 'Route not found' });
// });

// const PORT = process.env.PORT || 5000;

// // Validate encryption configuration on startup
// function validateEncryptionKeyOnStartup() {
//   const raw = process.env.BANK_ENCRYPTION_KEY
//   if (!raw) {
//     console.warn('⚠️ Warning: BANK_ENCRYPTION_KEY not set. Bank detail encryption will be unavailable.')
//     return
//   }

//   // Attempt base64 decode
//   let buf
//   try {
//     buf = Buffer.from(raw, 'base64')
//   } catch (err) {
//     console.error('Invalid BANK_ENCRYPTION_KEY: not valid base64')
//     process.exit(1)
//   }

//   if (buf.length !== 32) {
//     console.warn(`⚠️ Warning: BANK_ENCRYPTION_KEY is ${buf.length} bytes instead of 32. Using as-is.`)
//     return
//   }

//   console.log('✅ Bank encryption key validated')
// }

// // ---------------------
// // Start server
// // ---------------------
// async function startServer() {
//   try {
//     validateEncryptionKeyOnStartup()

//     console.log('Connecting to MongoDB...');
//     await mongoose.connect(
//       process.env.MONGODB_URI || 'mongodb://localhost:27017/marketbook-solution',
//       {
//         useNewUrlParser: true,
//         useUnifiedTopology: true,
//       }
//     );
//     console.log('Connected to MongoDB successfully');

//     // Start the email reminder job
//     console.log('Initializing scheduled note reminder job...')
//     // email reminder job removed

//     server.listen(PORT, () => {
//       console.log(`Server running on port ${PORT}`);
//       console.log(`Frontend URL: ${process.env.FRONTEND_URL || 'http://localhost:5173'}`);
//     });
//   } catch (error) {
//     console.error('Failed to start server:', error.message);
//     console.error('Error details:', error);
//     process.exit(1);
//   }
// }

// // ---------------------
// // MongoDB events
// // ---------------------
// mongoose.connection.on('error', (error) => {
//   console.error('MongoDB connection error:', error);
// });

// mongoose.connection.on('disconnected', () => {
//   console.log('MongoDB disconnected');
// });

// // Graceful shutdown
// process.on('SIGINT', async () => {
//   console.log('Shutting down gracefully...');
//   try {
//     await mongoose.connection.close();
//     console.log('MongoDB connection closed');
//     server.close(() => {
//       console.log('Server closed');
//       process.exit(0);
//     });
//   } catch (error) {
//     console.error('Error during shutdown:', error);
//     process.exit(1);
//   }
// });

// startServer();

// export { io };












// import dotenv from 'dotenv';
// dotenv.config();

// import express from 'express';
// import cors from 'cors';
// import mongoose from 'mongoose';
// import { createServer } from 'http';
// import { Server } from 'socket.io';
// import helmet from 'helmet';
// import rateLimit from 'express-rate-limit';
// import jwt from 'jsonwebtoken';

// // Import routes
// import authRoutes from './routes/auth.js';
// import itemRoutes from './routes/items.js';
// import userRoutes from './routes/users.js';
// import adminRoutes from './routes/admin.js';
// import globalAdminRoutes from './routes/globalAdmin.js';
// import notificationRoutes from './routes/notifications.js';
// import ticketRoutes from './routes/tickets.js';
// import advertisementRoutes from './routes/advertisements.js';
// import escrowRoutes from './routes/escrow.js';
// import globalAdminEscrowRoutes from './routes/globalAdminEscrow.js';
// import notesRoutes from './routes/notes.js'
// import remindersRoutes from './routes/reminders.js'
// import websiteRoutes from './routes/websites.js';
// import websiteSectionRoutes from './routes/websiteSections.js';
// import publicWebsiteRoutes from './routes/publicWebsites.js';
// import globalAdminWebsiteRoutes from './routes/globalAdminWebsites.js';
// import paymentsRoutes from './routes/payments.js';
// import publicWebsitePaymentsRoutes from './routes/publicWebsitePayments.js';
// import productsRoutes from './routes/products.js';
// import websitePaymentConfigRoutes from './routes/websitePaymentConfig.js';
// import contactMessagesRoutes from './routes/contactMessages.js';
// import reviewsRoutes from './routes/reviews.js';
// import fixturesRoutes from './routes/fixtures.js';
// import resumesRoutes from './routes/resumes.js';
// import { scheduleEmailReminderJob } from './jobs/emailReminderJob.js';

// // Import middleware
// import { authenticateToken } from './middleware/auth.js';

// const app = express();
// const server = createServer(app);

// const io = new Server(server, {
//   cors: {
//     origin: process.env.FRONTEND_URL || 'http://localhost:5173',
//     methods: ['GET', 'POST', 'PUT', 'DELETE'],
//     credentials: true,
//   },
// });

// // ✅ Trust proxy for secure deployments
// app.set('trust proxy', 1);

// // Middleware
// app.use(helmet());
// app.use(
//   cors({
//     origin: process.env.FRONTEND_URL || 'http://localhost:5173',
//     credentials: true,
//   })
// );

// const limiter = rateLimit({
//   windowMs: 15 * 60 * 1000, // 15 minutes
//   max: 1000, // limit each IP
// });
// app.use('/api/', limiter);

// app.use(express.json({ limit: '50mb' }));
// app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// // Serve static files from uploads directory with CORS headers
// app.use('/uploads', (req, res, next) => {
//   res.header('Access-Control-Allow-Origin', process.env.FRONTEND_URL || 'http://localhost:5173');
//   res.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
//   res.header('Access-Control-Allow-Headers', 'Content-Type');
//   res.header('Access-Control-Allow-Credentials', 'true');
//   if (req.method === 'OPTIONS') {
//     return res.sendStatus(200);
//   }
//   next();
// });
// app.use('/uploads', express.static('uploads'));

// // ---------------------
// // Socket.IO with JWT auth
// // ---------------------
// io.use((socket, next) => {
//   try {
//     const token = socket.handshake.auth?.token;
//     if (!token) return next(new Error('No token provided'));

//     const decoded = jwt.verify(token, process.env.JWT_SECRET);
//     socket.user = decoded; // attach user info
//     next();
//   } catch (err) {
//     console.error('Socket auth error:', err.message);
//     return next(new Error('Invalid token'));
//   }
// });

// io.on('connection', (socket) => {
//   console.log('User connected:', socket.id, 'UserID:', socket.user?._id);

//   socket.on('join-room', (userId) => {
//     socket.join(userId);
//     console.log(`User ${userId} joined room`);
//   });

//   socket.on('disconnect', () => {
//     console.log('User disconnected:', socket.id);
//   });
// });

// // Make io available in routes
// app.set('io', io);

// // ---------------------
// // Routes
// // ---------------------
// app.use('/api/auth', authRoutes);
// app.use('/api/items', authenticateToken, itemRoutes);

// // Users routes contain public endpoints (register, verify) and protected endpoints.
// // Protect protected endpoints inside users.js
// app.use('/api/users', userRoutes);

// app.use('/api/admin', authenticateToken, adminRoutes);
// app.use('/api/global-admin', globalAdminRoutes);
// app.use('/api/notifications', authenticateToken, notificationRoutes);
// app.use('/api/tickets', authenticateToken, ticketRoutes);
// app.use('/api/notes', authenticateToken, notesRoutes);
// app.use('/api/reminders', authenticateToken, remindersRoutes);
// app.use('/api/websites', authenticateToken, websiteRoutes);
// app.use('/api/website-sections', authenticateToken, websiteSectionRoutes);
// app.use('/api/websites-public', publicWebsiteRoutes);
// app.use('/api/payments', paymentsRoutes);
// app.use('/api/store-payments', publicWebsitePaymentsRoutes);
// app.use('/api/products', authenticateToken, productsRoutes);
// app.use('/api/website-payment-config', authenticateToken, websitePaymentConfigRoutes);
// app.use('/api/contact-messages', contactMessagesRoutes);
// app.use('/api/reviews', reviewsRoutes);
// app.use('/api/fixtures', fixturesRoutes);
// app.use('/api/resumes', resumesRoutes);
// app.use('/api/global-admin/websites', globalAdminWebsiteRoutes);
// app.use('/api/advertisements', advertisementRoutes);
// app.use('/api/escrow', authenticateToken, escrowRoutes);
// app.use('/api/global-admin/escrow', globalAdminEscrowRoutes);

// // ---------------------
// // Health check
// // ---------------------
// app.get('/api/health', (req, res) => {
//   res.json({
//     status: 'OK',
//     timestamp: new Date().toISOString(),
//     uptime: process.uptime(),
//   });
// });

// // Email configuration diagnostic endpoint
// // ---------------------
// app.get('/api/admin/email-config', authenticateToken, (req, res) => {
//   // Only admins can check email config
//   if (!req.user?.adminConfig?.isAdmin) {
//     return res.status(403).json({ message: 'Admin access required' })
//   }

//   const emailConfig = {
//     hasResendApiKey: !!process.env.RESEND_API_KEY,
//     resendApiKeyLength: process.env.RESEND_API_KEY?.length || 0,
//     emailFrom: process.env.EMAIL_FROM,
//     frontendUrl: process.env.FRONTEND_URL,
//     nodeEnv: process.env.NODE_ENV,
//     timestamp: new Date().toISOString()
//   }
  
//   res.json(emailConfig)
// });

// // Test email endpoint for debugging
// // ---------------------
// app.post('/api/admin/test-email', authenticateToken, async (req, res) => {
//   // Only admins can test emails
//   if (!req.user?.adminConfig?.isAdmin) {
//     return res.status(403).json({ message: 'Admin access required' })
//   }

//   try {
//     const { testEmail } = req.body
    
//     if (!testEmail) {
//       return res.status(400).json({ message: 'Test email address required' })
//     }

//     const { sendNoteReminderEmail } = await import('./utils/email.js')
    
//     console.log(`\n📧 [TEST] Sending test reminder email to: ${testEmail}`)
//     console.log(`📧 [TEST] Using EMAIL_FROM: ${process.env.EMAIL_FROM}`)
//     console.log(`📧 [TEST] Resend API Key configured: ${!!process.env.RESEND_API_KEY}`)

//     const result = await sendNoteReminderEmail(
//       testEmail,
//       'Test User',
//       'Test Scheduled Note',
//       'This is a test note to verify email delivery is working correctly.',
//       'Jan 31, 2026',
//       '14:30',
//       req.user.preferredTimezone || 'UTC'
//     )

//     console.log(`✅ [TEST] Email test successful. Response:`, result)

//     return res.json({
//       success: true,
//       message: 'Test email sent successfully',
//       emailTo: testEmail,
//       resendResponse: result,
//       timestamp: new Date().toISOString()
//     })
//   } catch (error) {
//     console.error(`❌ [TEST] Email test failed:`, error)
    
//     return res.status(500).json({
//       success: false,
//       message: 'Test email failed',
//       error: error.message,
//       fullError: error.toString(),
//       timestamp: new Date().toISOString()
//     })
//   }
// });

// // ---------------------
// // Error handling
// // ---------------------
// app.use((err, req, res, next) => {
//   console.error(err.stack);
//   res.status(500).json({
//     message: 'Something went wrong!',
//     error: process.env.NODE_ENV === 'development' ? err.message : undefined,
//   });
// });

// // 404 handler
// app.use('*', (req, res) => {
//   res.status(404).json({ message: 'Route not found' });
// });

// const PORT = process.env.PORT || 5000;

// // Validate encryption configuration on startup
// function validateEncryptionKeyOnStartup() {
//   const raw = process.env.BANK_ENCRYPTION_KEY
//   if (!raw) {
//     console.warn('⚠️ Warning: BANK_ENCRYPTION_KEY not set. Bank detail encryption will be unavailable.')
//     return
//   }

//   // Attempt base64 decode
//   let buf
//   try {
//     buf = Buffer.from(raw, 'base64')
//   } catch (err) {
//     console.error('Invalid BANK_ENCRYPTION_KEY: not valid base64')
//     process.exit(1)
//   }

//   if (buf.length !== 32) {
//     console.warn(`⚠️ Warning: BANK_ENCRYPTION_KEY is ${buf.length} bytes instead of 32. Using as-is.`)
//     return
//   }

//   console.log('✅ Bank encryption key validated')
// }

// // ---------------------
// // Start server
// // ---------------------
// async function startServer() {
//   try {
//     validateEncryptionKeyOnStartup()

//     console.log('Connecting to MongoDB...');
//     await mongoose.connect(
//       process.env.MONGODB_URI || 'mongodb://localhost:27017/marketbook-solution',
//       {
//         useNewUrlParser: true,
//         useUnifiedTopology: true,
//       }
//     );
//     console.log('Connected to MongoDB successfully');

//     // Start the email reminder job
//     console.log('Initializing scheduled note reminder job...')
//     scheduleEmailReminderJob(5 * 60 * 1000) // Run every 5 minutes

//     server.listen(PORT, () => {
//       console.log(`Server running on port ${PORT}`);
//       console.log(`Frontend URL: ${process.env.FRONTEND_URL || 'http://localhost:5173'}`);
//     });
//   } catch (error) {
//     console.error('Failed to start server:', error.message);
//     console.error('Error details:', error);
//     process.exit(1);
//   }
// }

// // ---------------------
// // MongoDB events
// // ---------------------
// mongoose.connection.on('error', (error) => {
//   console.error('MongoDB connection error:', error);
// });

// mongoose.connection.on('disconnected', () => {
//   console.log('MongoDB disconnected');
// });

// // Graceful shutdown
// process.on('SIGINT', async () => {
//   console.log('Shutting down gracefully...');
//   try {
//     await mongoose.connection.close();
//     console.log('MongoDB connection closed');
//     server.close(() => {
//       console.log('Server closed');
//       process.exit(0);
//     });
//   } catch (error) {
//     console.error('Error during shutdown:', error);
//     process.exit(1);
//   }
// });

// startServer();

// export { io };


















// import dotenv from 'dotenv';
// dotenv.config();

// import express from 'express';
// import cors from 'cors';
// import mongoose from 'mongoose';
// import { createServer } from 'http';
// import { Server } from 'socket.io';
// import helmet from 'helmet';
// import rateLimit from 'express-rate-limit';
// import jwt from 'jsonwebtoken';

// // Import routes
// import authRoutes from './routes/auth.js';
// import itemRoutes from './routes/items.js';
// import userRoutes from './routes/users.js';
// import adminRoutes from './routes/admin.js';
// import globalAdminRoutes from './routes/globalAdmin.js';
// import notificationRoutes from './routes/notifications.js';
// import ticketRoutes from './routes/tickets.js';
// import advertisementRoutes from './routes/advertisements.js';
// import escrowRoutes from './routes/escrow.js';
// import globalAdminEscrowRoutes from './routes/globalAdminEscrow.js';
// import notesRoutes from './routes/notes.js'
// import remindersRoutes from './routes/reminders.js'
// import websiteRoutes from './routes/websites.js';
// import websiteSectionRoutes from './routes/websiteSections.js';
// import publicWebsiteRoutes from './routes/publicWebsites.js';
// import globalAdminWebsiteRoutes from './routes/globalAdminWebsites.js';
// import paymentsRoutes from './routes/payments.js';
// import publicWebsitePaymentsRoutes from './routes/publicWebsitePayments.js';
// import productsRoutes from './routes/products.js';
// import websitePaymentConfigRoutes from './routes/websitePaymentConfig.js';
// import contactMessagesRoutes from './routes/contactMessages.js';
// import reviewsRoutes from './routes/reviews.js';
// import fixturesRoutes from './routes/fixtures.js';
// import resumesRoutes from './routes/resumes.js';
// import { scheduleEmailReminderJob } from './jobs/emailReminderJob.js';

// // Import middleware
// import { authenticateToken } from './middleware/auth.js';

// const app = express();
// const server = createServer(app);

// const io = new Server(server, {
//   cors: {
//     origin: process.env.FRONTEND_URL || 'http://localhost:5173',
//     methods: ['GET', 'POST', 'PUT', 'DELETE'],
//     credentials: true,
//   },
// });

// // ✅ Trust proxy for secure deployments
// app.set('trust proxy', 1);

// // Middleware
// app.use(helmet());
// app.use(
//   cors({
//     origin: process.env.FRONTEND_URL || 'http://localhost:5173',
//     credentials: true,
//   })
// );

// const limiter = rateLimit({
//   windowMs: 15 * 60 * 1000, // 15 minutes
//   max: 1000, // limit each IP
// });
// app.use('/api/', limiter);

// app.use(express.json({ limit: '50mb' }));
// app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// // Serve static files from uploads directory
// app.use('/uploads', express.static('uploads'));

// // ---------------------
// // Socket.IO with JWT auth
// // ---------------------
// io.use((socket, next) => {
//   try {
//     const token = socket.handshake.auth?.token;
//     if (!token) return next(new Error('No token provided'));

//     const decoded = jwt.verify(token, process.env.JWT_SECRET);
//     socket.user = decoded; // attach user info
//     next();
//   } catch (err) {
//     console.error('Socket auth error:', err.message);
//     return next(new Error('Invalid token'));
//   }
// });

// io.on('connection', (socket) => {
//   console.log('User connected:', socket.id, 'UserID:', socket.user?._id);

//   socket.on('join-room', (userId) => {
//     socket.join(userId);
//     console.log(`User ${userId} joined room`);
//   });

//   socket.on('disconnect', () => {
//     console.log('User disconnected:', socket.id);
//   });
// });

// // Make io available in routes
// app.set('io', io);

// // ---------------------
// // Routes
// // ---------------------
// app.use('/api/auth', authRoutes);
// app.use('/api/items', authenticateToken, itemRoutes);

// // Users routes contain public endpoints (register, verify) and protected endpoints.
// // Protect protected endpoints inside users.js
// app.use('/api/users', userRoutes);

// app.use('/api/admin', authenticateToken, adminRoutes);
// app.use('/api/global-admin', globalAdminRoutes);
// app.use('/api/notifications', authenticateToken, notificationRoutes);
// app.use('/api/tickets', authenticateToken, ticketRoutes);
// app.use('/api/notes', authenticateToken, notesRoutes);
// app.use('/api/reminders', authenticateToken, remindersRoutes);
// app.use('/api/websites', authenticateToken, websiteRoutes);
// app.use('/api/website-sections', authenticateToken, websiteSectionRoutes);
// app.use('/api/websites-public', publicWebsiteRoutes);
// app.use('/api/payments', paymentsRoutes);
// app.use('/api/store-payments', publicWebsitePaymentsRoutes);
// app.use('/api/products', authenticateToken, productsRoutes);
// app.use('/api/website-payment-config', authenticateToken, websitePaymentConfigRoutes);
// app.use('/api/contact-messages', contactMessagesRoutes);
// app.use('/api/reviews', reviewsRoutes);
// app.use('/api/fixtures', fixturesRoutes);
// app.use('/api/resumes', resumesRoutes);
// app.use('/api/global-admin/websites', globalAdminWebsiteRoutes);
// app.use('/api/advertisements', advertisementRoutes);
// app.use('/api/escrow', authenticateToken, escrowRoutes);
// app.use('/api/global-admin/escrow', globalAdminEscrowRoutes);

// // ---------------------
// // Health check
// // ---------------------
// app.get('/api/health', (req, res) => {
//   res.json({
//     status: 'OK',
//     timestamp: new Date().toISOString(),
//     uptime: process.uptime(),
//   });
// });

// // Email configuration diagnostic endpoint
// // ---------------------
// app.get('/api/admin/email-config', authenticateToken, (req, res) => {
//   // Only admins can check email config
//   if (!req.user?.adminConfig?.isAdmin) {
//     return res.status(403).json({ message: 'Admin access required' })
//   }

//   const emailConfig = {
//     hasResendApiKey: !!process.env.RESEND_API_KEY,
//     resendApiKeyLength: process.env.RESEND_API_KEY?.length || 0,
//     emailFrom: process.env.EMAIL_FROM,
//     frontendUrl: process.env.FRONTEND_URL,
//     nodeEnv: process.env.NODE_ENV,
//     timestamp: new Date().toISOString()
//   }
  
//   res.json(emailConfig)
// });

// // Test email endpoint for debugging
// // ---------------------
// app.post('/api/admin/test-email', authenticateToken, async (req, res) => {
//   // Only admins can test emails
//   if (!req.user?.adminConfig?.isAdmin) {
//     return res.status(403).json({ message: 'Admin access required' })
//   }

//   try {
//     const { testEmail } = req.body
    
//     if (!testEmail) {
//       return res.status(400).json({ message: 'Test email address required' })
//     }

//     const { sendNoteReminderEmail } = await import('./utils/email.js')
    
//     console.log(`\n📧 [TEST] Sending test reminder email to: ${testEmail}`)
//     console.log(`📧 [TEST] Using EMAIL_FROM: ${process.env.EMAIL_FROM}`)
//     console.log(`📧 [TEST] Resend API Key configured: ${!!process.env.RESEND_API_KEY}`)

//     const result = await sendNoteReminderEmail(
//       testEmail,
//       'Test User',
//       'Test Scheduled Note',
//       'This is a test note to verify email delivery is working correctly.',
//       'Jan 31, 2026',
//       '14:30',
//       req.user.preferredTimezone || 'UTC'
//     )

//     console.log(`✅ [TEST] Email test successful. Response:`, result)

//     return res.json({
//       success: true,
//       message: 'Test email sent successfully',
//       emailTo: testEmail,
//       resendResponse: result,
//       timestamp: new Date().toISOString()
//     })
//   } catch (error) {
//     console.error(`❌ [TEST] Email test failed:`, error)
    
//     return res.status(500).json({
//       success: false,
//       message: 'Test email failed',
//       error: error.message,
//       fullError: error.toString(),
//       timestamp: new Date().toISOString()
//     })
//   }
// });

// // ---------------------
// // Error handling
// // ---------------------
// app.use((err, req, res, next) => {
//   console.error(err.stack);
//   res.status(500).json({
//     message: 'Something went wrong!',
//     error: process.env.NODE_ENV === 'development' ? err.message : undefined,
//   });
// });

// // 404 handler
// app.use('*', (req, res) => {
//   res.status(404).json({ message: 'Route not found' });
// });

// const PORT = process.env.PORT || 5000;

// // Validate encryption configuration on startup
// function validateEncryptionKeyOnStartup() {
//   const raw = process.env.BANK_ENCRYPTION_KEY
//   if (!raw) {
//     console.warn('⚠️ Warning: BANK_ENCRYPTION_KEY not set. Bank detail encryption will be unavailable.')
//     return
//   }

//   // Attempt base64 decode
//   let buf
//   try {
//     buf = Buffer.from(raw, 'base64')
//   } catch (err) {
//     console.error('Invalid BANK_ENCRYPTION_KEY: not valid base64')
//     process.exit(1)
//   }

//   if (buf.length !== 32) {
//     console.warn(`⚠️ Warning: BANK_ENCRYPTION_KEY is ${buf.length} bytes instead of 32. Using as-is.`)
//     return
//   }

//   console.log('✅ Bank encryption key validated')
// }

// // ---------------------
// // Start server
// // ---------------------
// async function startServer() {
//   try {
//     validateEncryptionKeyOnStartup()

//     console.log('Connecting to MongoDB...');
//     await mongoose.connect(
//       process.env.MONGODB_URI || 'mongodb://localhost:27017/marketbook-solution',
//       {
//         useNewUrlParser: true,
//         useUnifiedTopology: true,
//       }
//     );
//     console.log('Connected to MongoDB successfully');

//     // Start the email reminder job
//     console.log('Initializing scheduled note reminder job...')
//     scheduleEmailReminderJob(5 * 60 * 1000) // Run every 5 minutes

//     server.listen(PORT, () => {
//       console.log(`Server running on port ${PORT}`);
//       console.log(`Frontend URL: ${process.env.FRONTEND_URL || 'http://localhost:5173'}`);
//     });
//   } catch (error) {
//     console.error('Failed to start server:', error.message);
//     console.error('Error details:', error);
//     process.exit(1);
//   }
// }

// // ---------------------
// // MongoDB events
// // ---------------------
// mongoose.connection.on('error', (error) => {
//   console.error('MongoDB connection error:', error);
// });

// mongoose.connection.on('disconnected', () => {
//   console.log('MongoDB disconnected');
// });

// // Graceful shutdown
// process.on('SIGINT', async () => {
//   console.log('Shutting down gracefully...');
//   try {
//     await mongoose.connection.close();
//     console.log('MongoDB connection closed');
//     server.close(() => {
//       console.log('Server closed');
//       process.exit(0);
//     });
//   } catch (error) {
//     console.error('Error during shutdown:', error);
//     process.exit(1);
//   }
// });

// startServer();

// export { io };


// import dotenv from 'dotenv';
// dotenv.config();

// import express from 'express'
// import cors from 'cors'
// import mongoose from 'mongoose'
// import { createServer } from 'http'
// import { Server } from 'socket.io'
// import helmet from 'helmet'
// import rateLimit from 'express-rate-limit'

// // Import routes
// import authRoutes from './routes/auth.js'
// import itemRoutes from './routes/items.js'
// import userRoutes from './routes/users.js'
// import adminRoutes from './routes/admin.js'
// import globalAdminRoutes from './routes/globalAdmin.js'
// import notificationRoutes from './routes/notifications.js'
// import ticketRoutes from './routes/tickets.js'
// import advertisementRoutes from './routes/advertisements.js'
// import escrowRoutes from './routes/escrow.js'
// import globalAdminEscrowRoutes from './routes/globalAdminEscrow.js'

// // Import middleware
// import { authenticateToken } from './middleware/auth.js'

// const app = express()
// const server = createServer(app)
// const io = new Server(server, {
//   cors: {
//     origin: process.env.FRONTEND_URL || 'http://localhost:5173',
//     methods: ["GET", "POST", "PUT", "DELETE"],
//     credentials: true
//   }
// })

// // ✅ Secure fix: trust only one proxy (Render, Heroku, NGINX, etc.)
// app.set('trust proxy', 1)

// // Middleware
// app.use(helmet())
// app.use(cors({
//   origin: process.env.FRONTEND_URL || 'http://localhost:5173',
//   credentials: true
// }))

// const limiter = rateLimit({
//   windowMs: 15 * 60 * 1000, // 15 minutes
//   max: 1000 // limit each IP to 1000 requests per window
// })
// app.use('/api/', limiter)

// app.use(express.json({ limit: '50mb' }))
// app.use(express.urlencoded({ extended: true, limit: '50mb' }))

// // Socket.io setup
// io.on('connection', (socket) => {
//   console.log('User connected:', socket.id)

//   socket.on('join-room', (userId) => {
//     socket.join(userId)
//     console.log(`User ${userId} joined room`)
//   })

//   socket.on('disconnect', () => {
//     console.log('User disconnected:', socket.id)
//   })
// })

// // Make io available to routes
// app.set('io', io)

// // Routes
// app.use('/api/auth', authRoutes)
// app.use('/api/items', authenticateToken, itemRoutes)

// // IMPORTANT: users routes contain public endpoints (register, verify) and protected endpoints.
// // Mount WITHOUT global authenticateToken. Protect protected endpoints inside routes/users.js
// app.use('/api/users', userRoutes)

// app.use('/api/admin', authenticateToken, adminRoutes)
// app.use('/api/global-admin', globalAdminRoutes)
// app.use('/api/notifications', authenticateToken, notificationRoutes)
// app.use('/api/tickets', authenticateToken, ticketRoutes)
// app.use('/api/advertisements', advertisementRoutes)
// app.use('/api/escrow', authenticateToken, escrowRoutes)
// app.use('/api/global-admin/escrow', globalAdminEscrowRoutes)

// // Health check endpoint
// app.get('/api/health', (req, res) => {
//   res.json({
//     status: 'OK',
//     timestamp: new Date().toISOString(),
//     uptime: process.uptime()
//   })
// })

// // Error handling middleware
// app.use((err, req, res, next) => {
//   console.error(err.stack)
//   res.status(500).json({
//     message: 'Something went wrong!',
//     error: process.env.NODE_ENV === 'development' ? err.message : undefined
//   })
// })

// // 404 handler
// app.use('*', (req, res) => {
//   res.status(404).json({ message: 'Route not found' })
// })

// const PORT = process.env.PORT || 5000

// // Async function to start the server
// async function startServer() {
//   try {
//     console.log('Connecting to MongoDB...')
//     await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/marketbook-solution', {
//       useNewUrlParser: true,
//       useUnifiedTopology: true
//     })

//     console.log('Connected to MongoDB successfully')

//     server.listen(PORT, () => {
//       console.log(`Server running on port ${PORT}`)
//       console.log(`Frontend URL: ${process.env.FRONTEND_URL || 'http://localhost:5173'}`)
//     })

//   } catch (error) {
//     console.error('Failed to start server:', error.message)
//     console.error('Error details:', error)
//     process.exit(1)
//   }
// }

// mongoose.connection.on('error', (error) => {
//   console.error('MongoDB connection error:', error)
// })

// mongoose.connection.on('disconnected', () => {
//   console.log('MongoDB disconnected')
// })

// process.on('SIGINT', async () => {
//   console.log('Shutting down gracefully...')
//   try {
//     await mongoose.connection.close()
//     console.log('MongoDB connection closed')
//     server.close(() => {
//       console.log('Server closed')
//       process.exit(0)
//     })
//   } catch (error) {
//     console.error('Error during shutdown:', error)
//     process.exit(1)
//   }
// })

// startServer()

// export { io }















// import dotenv from 'dotenv';
// dotenv.config();

// import express from 'express'
// import cors from 'cors'
// // import dotenv from 'dotenv'
// import mongoose from 'mongoose'
// import { createServer } from 'http'
// import { Server } from 'socket.io'
// import helmet from 'helmet'
// import rateLimit from 'express-rate-limit'

// // Import routes
// import authRoutes from './routes/auth.js'
// import itemRoutes from './routes/items.js'
// import userRoutes from './routes/users.js'
// import adminRoutes from './routes/admin.js'
// import globalAdminRoutes from './routes/globalAdmin.js'
// import notificationRoutes from './routes/notifications.js'
// import ticketRoutes from './routes/tickets.js'
// import advertisementRoutes from './routes/advertisements.js'
// import escrowRoutes from './routes/escrow.js'
// import globalAdminEscrowRoutes from './routes/globalAdminEscrow.js'

// // Import middleware
// import { authenticateToken } from './middleware/auth.js'

// // dotenv.config()

// const app = express()
// const server = createServer(app)
// const io = new Server(server, {
//   cors: {
//     origin: "http://localhost:5173",
//     methods: ["GET", "POST"]
//   }
// })

// // ✅ Secure fix: trust only one proxy (Render, Heroku, NGINX, etc.)
// app.set('trust proxy', 1)

// // Middleware
// app.use(helmet())
// app.use(cors({
//   origin: process.env.FRONTEND_URL || 'http://localhost:5173',
//   credentials: true
// }))

// const limiter = rateLimit({
//   windowMs: 15 * 60 * 1000, // 15 minutes
//   max: 1000 // limit each IP to 1000 requests per window
// })
// app.use('/api/', limiter)

// app.use(express.json({ limit: '50mb' }))
// app.use(express.urlencoded({ extended: true, limit: '50mb' }))

// // Socket.io setup
// io.on('connection', (socket) => {
//   console.log('User connected:', socket.id)

//   socket.on('join-room', (userId) => {
//     socket.join(userId)
//     console.log(`User ${userId} joined room`)
//   })

//   socket.on('disconnect', () => {
//     console.log('User disconnected:', socket.id)
//   })
// })

// // Make io available to routes
// app.set('io', io)

// // Routes
// app.use('/api/auth', authRoutes)
// app.use('/api/items', authenticateToken, itemRoutes)
// app.use('/api/users', authenticateToken, userRoutes)
// app.use('/api/admin', authenticateToken, adminRoutes)
// app.use('/api/global-admin', globalAdminRoutes)
// app.use('/api/notifications', authenticateToken, notificationRoutes)
// app.use('/api/tickets', authenticateToken, ticketRoutes)
// app.use('/api/advertisements', advertisementRoutes)
// app.use('/api/escrow', authenticateToken, escrowRoutes)
// app.use('/api/global-admin/escrow', globalAdminEscrowRoutes)

// // Health check endpoint
// app.get('/api/health', (req, res) => {
//   res.json({ 
//     status: 'OK', 
//     timestamp: new Date().toISOString(),
//     uptime: process.uptime()
//   })
// })

// // Error handling middleware
// app.use((err, req, res, next) => {
//   console.error(err.stack)
//   res.status(500).json({ 
//     message: 'Something went wrong!',
//     error: process.env.NODE_ENV === 'development' ? err.message : undefined
//   })
// })

// // 404 handler
// app.use('*', (req, res) => {
//   res.status(404).json({ message: 'Route not found' })
// })

// const PORT = process.env.PORT || 5000

// // Async function to start the server
// async function startServer() {
//   try {
//     console.log('Connecting to MongoDB...')
//     await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/marketbook-solution')
    
//     console.log('Connected to MongoDB successfully')
    
//     server.listen(PORT, () => {
//       console.log(`Server running on port ${PORT}`)
//       console.log(`Frontend URL: ${process.env.FRONTEND_URL || 'http://localhost:5173'}`)
//     })
    
//   } catch (error) {
//     console.error('Failed to start server:', error.message)
//     console.error('Error details:', error)
//     process.exit(1)
//   }
// }

// mongoose.connection.on('error', (error) => {
//   console.error('MongoDB connection error:', error)
// })

// mongoose.connection.on('disconnected', () => {
//   console.log('MongoDB disconnected')
// })

// process.on('SIGINT', async () => {
//   console.log('Shutting down gracefully...')
//   try {
//     await mongoose.connection.close()
//     console.log('MongoDB connection closed')
//     server.close(() => {
//       console.log('Server closed')
//       process.exit(0)
//     })
//   } catch (error) {
//     console.error('Error during shutdown:', error)
//     process.exit(1)
//   }
// })

// startServer()

// export { io }
