require('dotenv').config();

const path = require('path');
const fs = require('fs');
const { getUploadsDirectory } = require('./utils/storagePaths.js');
const emailRoutes = require('./routes/email.js');


const BACKEND_ROOT = __dirname;
const UPLOADS_DIR = getUploadsDirectory();

const CONFIG = {
    FRONTEND_URL: process.env.FRONTEND_URL || 'http://127.0.0.1:5500',

    GLOBAL_ADMIN_EMAIL: process.env.GLOBAL_ADMIN_EMAIL,
    GLOBAL_ADMIN_PASSWORD: process.env.GLOBAL_ADMIN_PASSWORD,
    GLOBAL_ADMIN_RESET_CODE: process.env.GLOBAL_ADMIN_RESET_CODE,

    JWT_SECRET: process.env.JWT_SECRET,

    MONGODB_URI: process.env.MONGODB_URI,

    NODE_ENV: process.env.NODE_ENV || 'development',

    PORT: process.env.PORT || '5000',

    RESEND_API_KEY: process.env.RESEND_API_KEY,

    EMAIL_FROM: process.env.EMAIL_FROM,

    CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
    CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
    CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET
};

// populate process.env for backward compatibility and local fallback
for (const [key, value] of Object.entries(CONFIG)) {
  if (typeof process.env[key] === 'undefined' || process.env[key] === null || process.env[key] === '') {
    process.env[key] = value;
  }
}

const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const { createServer } = require('http');
const net = require('net');
const { Server } = require('socket.io');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');

// Import routes
const authRoutes = require('./routes/auth.js');
// removed route modules for items, notifications, tickets, advertisements, escrow
const userRoutes = require('./routes/users.js');
const globalAdminRoutes = require('./routes/globalAdmin.js');
// globalAdminEscrow route removed along with escrow ticket model
const notesRoutes = require('./routes/notes.js')
const smsRoutes = require('./routes/sms.js');
const compositionRoutes = require('./routes/composition.js');
const { recoverQueuedJobs } = require('./services/sendingJobs.js');

// Import middleware
const { authenticateToken } = require('./middleware/auth.js');

const app = express();
const server = createServer(app);

// Allowed origins logic
// If FRONTEND_URL env var is set, prefer it (explicit allow).
// Otherwise accept any origin that is either file://, localhost (any port), 127.0.0.1 (any port),
// any RFC1918 local network address (10.x.x.x, 172.16.x.x - 172.31.x.x, 192.168.x.x) on any port,
// or any other origin (to support custom domains and production) when running in non-strict mode.
const explicitFrontendUrl = process.env.FRONTEND_URL || '';

const isLocalNetworkAddress = (hostname) => {
  if (!hostname) return false;
  // IPv4 local ranges
  if (hostname.startsWith('10.')) return true;
  if (hostname.startsWith('192.168.')) return true;
  // 172.16.0.0 - 172.31.255.255
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname)) return true;
  return false;
};

const isAllowedOrigin = (origin) => {
  // No origin (e.g., same-origin script or CURL) — allow
  if (!origin) return true;

  // Allow file protocol (packaged Electron)
  if (origin === 'null' || origin.startsWith('file://')) return true;

  try {
    const u = new URL(origin);
    const hostname = u.hostname;

    // Explicit FRONTEND_URL takes precedence
    if (explicitFrontendUrl && origin === explicitFrontendUrl) return true;

    // Allow localhost and 127.0.0.1 with any port
    if (hostname === 'localhost' || hostname === '127.0.0.1') return true;

    // Allow RFC1918 private network addresses
    if (isLocalNetworkAddress(hostname)) return true;

    // In production we accept other origins too (for custom domains)
    return true;
  } catch (e) {
    // If parsing fails, be conservative and allow (so packaged apps still work)
    return true;
  }
};

const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin)) return callback(null, true);
      return callback(new Error('CORS origin not allowed'));
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    credentials: true,
  },
});

// ✅ Trust proxy for secure deployments (supports Render/Vercel and other proxies)
app.set('trust proxy', 1);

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

const corsOptions = {
  origin: (origin, callback) => {
    if (isAllowedOrigin(origin)) return callback(null, true);
    return callback(new Error('CORS origin not allowed'));
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  credentials: true,
  optionsSuccessStatus: 200,
};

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

// Serve static files from uploads directory with CORS headers
app.use('/uploads', (req, res, next) => {
  // Allow all origins to access static files (logos, images, etc.)
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.removeHeader('Access-Control-Allow-Credentials');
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
app.use('/api/notes', authenticateToken, notesRoutes);
app.use('/notes', authenticateToken, notesRoutes);

// Global admin routes (must appear after /api/users since auth middleware uses it)
app.use('/api/global-admin', globalAdminRoutes);
app.use('/global-admin', globalAdminRoutes);

// ---------------------
// Health check
// ---------------------
app.get('/api/health', (req, res) => {
  res.json({
    status: 'OK',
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
  res.status(500).json({
    message: 'Something went wrong!',
    error: process.env.NODE_ENV === 'development' ? err.message : undefined,
  });
});

// 404 handler
app.use('*', (req, res) => {
  res.status(404).json({ message: 'Route not found' });
});

const DEFAULT_PORT = 5000;
let PORT = Number(process.env.PORT) || DEFAULT_PORT;

// Bank encryption support has been retired. The old validation function
// is kept for reference but no longer performs any checks or requires
// an environment variable. The application will function without
// a BANK_ENCRYPTION_KEY.
function validateEncryptionKeyOnStartup() {
  // no-op
}

async function findAvailablePort(startPort = DEFAULT_PORT, maxAttempts = 50) {
  for (let i = 0; i < maxAttempts; i++) {
    const candidatePort = startPort + i;
    const available = await new Promise((resolve) => {
      const tester = net.createServer();
      tester.once('error', () => {
        resolve(false);
      });
      tester.once('listening', () => {
        tester.close(() => resolve(true));
      });
      tester.listen(candidatePort, '127.0.0.1');
    });

    if (available) {
      return candidatePort;
    }
  }

  throw new Error(`No available ports found starting at ${startPort}`);
}

async function startServer() {
  try {
    validateEncryptionKeyOnStartup();

    console.log('Connecting to MongoDB...');
    const dbConnectPromise = mongoose.connect(
      process.env.MONGODB_URI || 'mongodb://localhost:27017/marketbook-solution'
    );

    // Start listening before DB connectivity completes so the app can open quickly
    const requestedPort = Number(process.env.PORT) || DEFAULT_PORT;
    const chosenPort = await findAvailablePort(requestedPort, 50);
    PORT = chosenPort;
    process.env.PORT = String(PORT);

    const serverReadyPromise = new Promise((resolve, reject) => {
      server.once('error', (err) => {
        reject(err);
      });

      server.listen(PORT, '0.0.0.0', () => {
        console.log(`Server running on port ${PORT}`);
        console.log(`Frontend URL: ${process.env.FRONTEND_URL || 'http://localhost:5173'}`);
        resolve();
      });
    });

    await Promise.all([serverReadyPromise, dbConnectPromise]);
    console.log('Connected to MongoDB successfully');
    try {
      await recoverQueuedJobs();
      console.log('Recovered queued and interrupted sending jobs');
    } catch (recoveryError) {
      console.error('Failed to recover sending jobs:', recoveryError.message);
    }

    // Start the email reminder job
    // email reminder job removed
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
    throw error;
  }
}

// ---------------------
// MongoDB events
// ---------------------
mongoose.connection.on('error', (error) => {
  console.error('MongoDB connection error:', error);
});

mongoose.connection.on('disconnected', () => {
  console.log('MongoDB disconnected');
});

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('Shutting down gracefully...');
  try {
    await mongoose.connection.close();
    console.log('MongoDB connection closed');
    server.close(() => {
      console.log('Server closed');
      process.exit(0);
    });
  } catch (error) {
    console.error('Error during shutdown:', error);
    process.exit(1);
  }
});

startServer();

module.exports = { io };


