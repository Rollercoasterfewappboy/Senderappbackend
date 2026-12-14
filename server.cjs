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
  'GLOBAL_ADMIN_EMAIL',
  'GLOBAL_ADMIN_PASSWORD',
];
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

const developmentPorts = new Set(['5173', '5174', '5175', '4173', '5500']);
if (process.env.VITE_PORT) developmentPorts.add(String(process.env.VITE_PORT));
if (process.env.NODE_ENV === 'development' && process.env.RENDER !== 'true') {
  for (const port of developmentPorts) {
    allowedOrigins.add(`http://127.0.0.1:${port}`);
    allowedOrigins.add(`http://localhost:${port}`);
  }
}

const isAllowedOrigin = (origin) => isAllowedSocketOrigin(origin, allowedOrigins);

const corsMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const corsOptions = {
  origin: (origin, callback) => {
    if (isAllowedOrigin(origin)) return callback(null, true);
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
  try {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('No token provided'));

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    socket.user = decoded; // attach user info
    next();
  } catch (err) {
    console.error('Socket auth error:', err.message);
    return next(new Error('Invalid token'));
  }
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

// Render requires the server to listen on all network interfaces.
const HOST = '0.0.0.0';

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
      jobsRecovered = true;
      try {
        await recoverQueuedJobs();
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

