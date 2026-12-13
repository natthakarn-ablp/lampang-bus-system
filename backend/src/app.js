'use strict';

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const path = require('path');
const rateLimit = require('express-rate-limit');
const { routeLatencyMiddleware } = require('./services/routeLatency.service');

const env = require('./config/env');
const errorHandler = require('./middleware/errorHandler');
const { pool } = require('./config/database');
const { createUserKeyedLimiter, GLOBAL_API_BUDGET, REPORT_EXPORT_BUDGET } = require('./middleware/rateLimiters');
const { getBuildInfo, pingDatabaseWithTimeout, getEnvironment } = require('./utils/health');
const authRoutes   = require('./routes/auth.routes');
const driverRoutes = require('./routes/driver.routes');
const schoolRoutes      = require('./routes/school.routes');
const affiliationRoutes = require('./routes/affiliation.routes');
const provinceRoutes    = require('./routes/province.routes');
const reportRoutes      = require('./routes/report.routes');

const app = express();

const GLOBAL_API_LIMITED_PREFIXES = [
  '/api/driver',
  '/api/school',
  '/api/affiliation',
  '/api/province',
  '/api/transport',
  '/api/verification',
  '/api/certification',
  '/api/documents',
  '/api/admin',
  '/api/readiness',
  '/api/terms',
  '/api/eta',
  '/api/geofences',
  '/api/route-deviations',
  '/api/participation',
  '/api/policy-notices',
];

// ─── Proxy trust ────────────────────────────────────────────────────────────
// Production chain: client → Cloudflare → local nginx → loopback backend.
// nginx must resolve CF-Connecting-IP only from reviewed Cloudflare CIDRs and
// overwrite X-Forwarded-For with its verified $remote_addr (one address).
// Express trusts only the loopback socket peer; an accidentally exposed Node
// listener must not accept a remote client's self-supplied forwarding header.
app.set('trust proxy', 'loopback');

// ─── Security & parsing middleware ──────────────────────────────────────────
app.use(helmet());

// ─── CORS (Phase 10.12H) ─────────────────────────────────────────────────────
// Production: allow only the configured site origins (env CORS_ORIGINS).
// Non-production: reflect any origin for local dev. Requests without an Origin
// header (server-to-server: LINE webhook, health checks, monitors) always pass
// — CORS only governs what a browser may read cross-origin. Credentials are off
// (auth is a Bearer token in the Authorization header, never a cookie).
function isOriginAllowed(origin) {
  if (env.app.nodeEnv !== 'production') return true; // dev convenience
  if (!origin) return true;                          // non-browser / same-origin
  return env.app.corsOrigins.includes(origin);
}
app.use(cors({
  origin: (origin, cb) => cb(null, isOriginAllowed(origin)),
  credentials: false,
}));
app.use((req, res, next) => {
  // Skip JSON parsing for LINE webhook (needs raw body for signature verification)
  if (req.path === '/api/line/webhook') return next();
  express.json({ limit: '10mb' })(req, res, next);
});
app.use(express.urlencoded({ extended: true }));

// ─── Uploaded files are NOT served publicly (Phase 10.12F — closes H7) ───────
// Imported CSV/XLSX (student/parent PII) and driver photos live under
// ../uploads and must never be reachable without authorization. Block all
// direct /uploads access at the app layer and return a path-free 404.
// Defense-in-depth: in production nginx serves the SPA for this path and never
// proxies it to the backend; this also closes the exposure on a direct backend
// hit (e.g. 127.0.0.1:3000). A scoped, authenticated file-serving route can be
// added later if a feature needs it (e.g. driver photos).
app.use('/uploads', (_req, res) => {
  res.status(404).json({ success: false, message: 'Not found', errors: [], data: null });
});

// ─── Health check ────────────────────────────────────────────────────────────
// Phase 9.14 — enriched response: keeps existing { success, message, data:
// { uptime } } contract for old monitors, adds safe operational metadata
// (service, version, environment, node_version, commit, timestamp, and
// a bounded database-ping flag). Never exposes secrets, file paths, env
// values, or DB error details. HTTP 200 + success:true even when DB is
// down — caller probes data.database.connected for the DB signal.
app.get('/health', async (_req, res) => {
  const dbConnected = await pingDatabaseWithTimeout(1500);
  const build = getBuildInfo();
  res.json({
    success: true,
    message: 'OK',
    data: {
      service: build.service,
      version: build.version,
      environment: getEnvironment(),
      node_version: process.version,
      commit: build.commit,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      database: { connected: dbConnected },
    },
  });
});

// Public uptime probe: deliberately narrower than loopback /health. It exposes
// only release identity, DB reachability and migration ledger freshness.
const publicHealthLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  message: { status: 'rate_limited', commit: null, database: { connected: false }, migrations: { latest: null, pending: null } },
});
function publicHealthNoStore(_req, res, next) {
  res.set('Cache-Control', 'no-store');
  next();
}
app.get('/api/health', publicHealthNoStore, publicHealthLimiter, async (_req, res, next) => {
  try {
    const { getPublicHealth } = require('./services/publicHealth.service');
    const health = await getPublicHealth();
    return res.status(health.status === 'ok' ? 200 : 503).json(health);
  } catch (error) {
    return next(error);
  }
});

// Aggregate timing for operator API routes only. Labels come from registered
// route templates; raw URLs, params and response bodies are never retained.
app.use(routeLatencyMiddleware);

// ─── Global rate-limit floor (Medium fix) ───────────────────────────────────
// A single authenticated token should not be able to hammer any API endpoint
// unchecked. The per-route limiters (login/refresh/export/webhook) stay in
// place; this is a catch-all floor for /api/{school,affiliation,province,
// transport,admin}/* and related authenticated operator routes. Generous enough
// for normal UI usage, tight enough to prevent pool exhaustion (pool=10).
// Training-room fix (2026-11): keyed per USER (verified access-token sub), not
// per IP, so a school office / training room behind one NAT address doesn't
// share a single 120/min budget. Unauthenticated requests still key by IP.
const globalApiLimiter = createUserKeyedLimiter(GLOBAL_API_BUDGET); // 120/min per user

// Mount BEFORE the protected routers below. Keep it scoped so login, LINE
// webhook/LIFF parent endpoints, and report exports continue to use their own
// tighter/specialized limiters instead of sharing this generic UI floor.
app.use(GLOBAL_API_LIMITED_PREFIXES, globalApiLimiter);

// ─── API Routes ──────────────────────────────────────────────────────────────
app.use('/api/auth',   authRoutes);
app.use('/api/policy-notices', require('./routes/policyNotice.routes'));
app.use('/api/auth/recovery', require('./routes/adminPasswordRecovery.routes'));

// ─── Phase 10.14 — Driver-initiated vehicle registration (feature-flagged) ───
// Mounted BEFORE the broad /api/driver and /api/school routers so the more
// specific /api/{driver,school}/registrations paths match first (a fall-through
// would otherwise run authenticate twice). Dark by default — when
// FEATURE_DRIVER_REGISTRATION is off these paths 404 and the existing routers
// are byte-for-byte unchanged. Migration 044 must be applied before flipping on.
if (env.features.driverRegistration) {
  const { driverRouter, schoolRouter } = require('./routes/registration.routes');
  app.use('/api/driver/registrations', driverRouter);
  app.use('/api/school/registrations', schoolRouter);
  // Scoped document viewing (vehicle/driver evidence). Real /api route, so it is
  // NOT caught by the /uploads 404 wall below and nginx won't shadow it.
  app.use('/api/documents', require('./routes/documents.routes'));
}

app.use('/api/driver', driverRoutes);
app.use('/api/school/promotion', require('./routes/schoolPromotion.routes'));
app.use('/api/school',      schoolRoutes);
app.use('/api/affiliation', affiliationRoutes);
app.use('/api/province',    provinceRoutes);
// Audit 2026-06-18 (config-infra-dos): the report/export endpoints build full
// datasets in memory and were unthrottled. Cap them so a single authenticated
// user can't hammer expensive exports. Skipped under test.
const exportLimiter = createUserKeyedLimiter(REPORT_EXPORT_BUDGET); // 40 / 5 min per user
app.use('/api/reports',     exportLimiter, reportRoutes);

// ─── Phase 7+ routes ────────────────────────────────────────────────────────
app.use('/api/transport', require('./routes/transport.routes'));
app.use('/api/verification', require('./routes/verification.routes'));
// School transport certification (มพบ. 2564, migration 063). Every path 404s
// while FEATURE_SCHOOL_CERTIFICATION is off.
app.use('/api/certification', require('./routes/certification.routes'));
app.use('/api/parent',    require('./routes/parent.routes'));
app.use('/api/line',      require('./routes/line.routes'));
app.use('/api/admin/research-context', require('./routes/researchContext.routes')(pool));
app.use('/api/admin',     require('./routes/admin.routes'));

// `/api/visits/track` is public and unauthenticated by design (aggregate
// counter, no PII, deduped per browser session by the frontend). That also made
// it the only completely unlimited write path in the API: a curl loop could
// inflate daily_visits without bound and write a row per request against a
// single 2 GB instance. It gets its own limiter rather than joining the
// operator floor, so anonymous public traffic and authenticated operator
// traffic from one NAT'd school do not share a bucket. The UI fires this about
// once per browser session, so 30/min per IP is far above real usage.
const visitsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  message: { success: false, message: 'คำขอถี่เกินไป กรุณารอสักครู่', errors: [], data: null },
});
app.use('/api/visits', visitsLimiter, require('./routes/visits.routes'));
app.use('/api/readiness', require('./routes/readiness.routes'));
app.use('/api/terms',     require('./routes/terms.routes'));

// ─── Participatory administration (feature-flagged; dark by default) ─────────
// One router and one inbox rather than a menu entry per action: the role-menu
// audit found the system already has too many entry points, and a page per
// metric is what made the admin area unusable.
if (env.features.participationCases) {
  app.use('/api/participation', require('./routes/participation.routes'));
}

// ─── Vehicle QR + consent (feature-flagged; dark by default) ─────────────────
// Mounted ONLY when FEATURE_VEHICLE_QR=true. When off, these paths 404 and the
// existing system is byte-for-byte unchanged (true dark launch).
if (env.features.vehicleQr) {
  app.use('/api/qr',      require('./routes/qr.routes'));
  // Every parent-facing consent request costs an outbound LINE id_token
  // verification, so an unlimited consent router would let anyone spend the
  // channel's quota. `qr.routes.js` already carries its own limiter; consent
  // shipped without one and must not stay that way when Phase 7 turns the flag
  // on. Sized for a real parent session (grant, withdraw, re-read), not a loop.
  const consentLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
    message: { success: false, message: 'คำขอถี่เกินไป กรุณารอสักครู่', errors: [], data: null },
  });
  app.use('/api/consent', consentLimiter, require('./routes/consent.routes'));
}

// ─── Phase 11A — Intelligent Tracking Layer (2026-06-23) ─────────────────────
// Three feature-flagged routers: ETA predictions, geofencing, and route
// deviation detection. Each flag is independent so operators can roll out
// one capability at a time. Migration 040 must be applied before flipping
// any of these on (index.js asserts this at boot). When a flag is off the
// corresponding paths 404 and the per-ping hooks in driver.routes.js skip
// the relevant check, so the existing system is byte-for-byte unchanged.
if (env.features.eta) {
  app.use('/api/eta', require('./routes/eta.routes'));
}
if (env.features.geofence) {
  app.use('/api/geofences', require('./routes/geofence.routes'));
}
if (env.features.routeDeviation) {
  app.use('/api/route-deviations', require('./routes/routeDeviation.routes'));
}

// Unknown API paths must remain API responses in production. Without this
// boundary, the SPA catch-all below returns index.html with HTTP 200 for a
// misspelled /api URL, which hides client and monitoring failures.
function apiNotFound(_req, res) {
  return res.status(404).json({
    success: false,
    message: 'Route not found',
    errors: [],
    data: null,
  });
}
app.use('/api', apiNotFound);

// ─── Serve frontend build in production ──────────────────────────────────────
if (process.env.NODE_ENV === 'production') {
  const frontendDist = path.join(__dirname, '../../frontend/dist');
  app.use(express.static(frontendDist));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
} else {
  // ─── 404 fallback (dev only — frontend has its own dev server) ─────────
  app.use((_req, res) => {
    res.status(404).json({ success: false, message: 'Route not found', errors: [], data: null });
  });
}

// ─── Global error handler (must be last) ────────────────────────────────────
app.use(errorHandler);

module.exports = app;
// Exposed for unit testing the CORS allow-list.
module.exports.isOriginAllowed = isOriginAllowed;
module.exports.GLOBAL_API_LIMITED_PREFIXES = GLOBAL_API_LIMITED_PREFIXES;
module.exports.apiNotFound = apiNotFound;
module.exports.publicHealthLimiter = publicHealthLimiter;
module.exports.globalApiLimiter = globalApiLimiter;
module.exports.exportLimiter = exportLimiter;
module.exports.publicHealthNoStore = publicHealthNoStore;
