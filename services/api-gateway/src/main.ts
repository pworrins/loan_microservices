 import express, { Request, Response } from 'express';
import bodyParser from 'body-parser';
import cors from 'cors';
import axios from 'axios';
import rateLimit from 'express-rate-limit';

// ==============================
// CONFIG
// ==============================
const LOAN_CORE_SERVERS = (
  process.env.LOAN_CORE_SERVERS ||
  'http://localhost:3001,http://localhost:3002'
).split(',');

const AUDIT_URL = process.env.AUDIT_URL || 'http://localhost:3010';
const PORT = Number(process.env.PORT || 3000);

// ==============================
// RATE LIMITING CONFIG
// ==============================
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000); // 15 minutes
const RATE_LIMIT_MAX_REQUESTS = Number(process.env.RATE_LIMIT_MAX_REQUESTS || 100); // max requests per window
const RATE_LIMIT_LOAN_MAX = Number(process.env.RATE_LIMIT_LOAN_MAX || 10); // stricter limit for loans endpoint

// Global rate limiter (all endpoints)
const globalLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX_REQUESTS,
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
  skip: (req) => req.path === '/health', // Skip rate limiting for health checks
});

// Stricter rate limiter for loan apply endpoint
const loanLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_LOAN_MAX,
  message: 'Too many loan requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req, res) => {
    // Rate limit by IP address
    return req.ip || 'unknown';
  },
});

// ==============================
// APP INIT
// ==============================
const app = express();
app.use(cors());
app.use(bodyParser.json());
app.use(globalLimiter); // Apply global rate limiter to all routes

// ==============================
// SIMPLE LOGGER
// ==============================
const log = (msg: string, meta?: any) => {
  console.log(JSON.stringify({
    time: new Date().toISOString(),
    service: 'api-gateway',
    message: msg,
    ...meta
  }));
};

// ==============================
// LOAD BALANCER (ROUND ROBIN)
// ==============================
let loanIndex = 0;

function getLoanService() {
  const url = LOAN_CORE_SERVERS[loanIndex];
  loanIndex = (loanIndex + 1) % LOAN_CORE_SERVERS.length;
  return url;
}

// ==============================
// HEALTH CHECK (MULTI INSTANCE)
// ==============================
app.get('/health', async (_req, res) => {
  try {
    const loanChecks = await Promise.all(
      LOAN_CORE_SERVERS.map(url =>
        axios.get(url + '/loans/health', { timeout: 2000 })
          .then(r => ({ url, status: r.data }))
          .catch(() => ({ url, status: 'down' }))
      )
    );

    const audit = await axios
      .get(AUDIT_URL + '/health', { timeout: 2000 })
      .catch(() => null);

    res.json({
      status: 'ok',
      loanInstances: loanChecks,
      audit: audit?.data || 'unavailable'
    });

  } catch (err) {
    res.status(500).json({ status: 'error', error: String(err) });
  }
});

// ==============================
// LOAN APPLY (WITH LOAD BALANCING)
// ==============================
app.post('/api/loans/apply', loanLimiter, async (req: Request, res: Response) => {
  const payload = req.body;
  const target = getLoanService();

  try {
    log('Forwarding loan request', { target });

    const r = await axios.post(
      target + '/loans/apply',
      payload,
      { timeout: 60000 }
    );

    res.json(r.data);

  } catch (err: any) {
    log('Loan service error', { target, error: err?.toString() });

    res.status(500).json({
      error: err?.toString(),
      target,
      details: err?.response?.data || null
    });
  }
});

// ==============================
// AUDIT SERVICE (NO LB)
// ==============================
app.get('/api/audit/:id', async (req, res) => {
  const id = req.params.id;

  try {
    const r = await axios.get(
      `${AUDIT_URL}/audit/${encodeURIComponent(id)}`,
      { timeout: 5000 }
    );

    res.json(r.data);

  } catch (err: any) {
    if (err.response?.status === 404) {
      return res.status(404).json({ error: 'not found' });
    }

    res.status(500).json({ error: String(err) });
  }
});

// ==============================
// START SERVER
// ==============================
const server = app.listen(PORT, () => {
  log('API Gateway started', {
    port: PORT,
    loanServices: LOAN_CORE_SERVERS,
    auditService: AUDIT_URL,
    rateLimiting: {
      global: {
        windowMs: `${RATE_LIMIT_WINDOW_MS / 1000}s`,
        maxRequests: RATE_LIMIT_MAX_REQUESTS
      },
      loans: {
        windowMs: `${RATE_LIMIT_WINDOW_MS / 1000}s`,
        maxRequests: RATE_LIMIT_LOAN_MAX
      }
    }
  });
});

// ==============================
// HANDLE STARTUP ERROR
// ==============================
server.on('error', (err) => {
  log('Startup error', { error: err });
  process.exit(1);
});

// ==============================
// GRACEFUL SHUTDOWN
// ==============================
const shutdown = (signal: string) => {
  log('Shutdown signal received', { signal });

  server.close(() => {
    log('Server closed gracefully');
    process.exit(0);
  });

  setTimeout(() => {
    log('Force shutdown');
    process.exit(1);
  }, 5000);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);