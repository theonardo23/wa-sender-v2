import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import pino from 'pino';
import { HttpError } from './http-error.js';
import { WhatsAppSession } from './whatsapp.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

// Load <project>/.env when present. Variables already set in the process
// environment (for example by PM2) take precedence over values in the file.
const ENV_FILE = path.join(ROOT_DIR, '.env');
if (existsSync(ENV_FILE)) {
  try {
    process.loadEnvFile(ENV_FILE);
  } catch (err) {
    console.error(`Could not load ${ENV_FILE}: ${err.message}`);
  }
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const AUTH_DB_PATH = process.env.AUTH_DB_PATH
  ? path.resolve(process.env.AUTH_DB_PATH)
  : path.join(ROOT_DIR, 'data', 'auth.db');
const LOG_LEVEL = process.env.LOG_LEVEL || 'warn';
const MAX_TEXT_LENGTH = 4096;

const logger = pino({ level: LOG_LEVEL, name: 'server' });

let apiKey = (process.env.API_KEY ?? '').trim();
let generatedKey = false;
if (!apiKey) {
  apiKey = randomBytes(24).toString('base64url');
  generatedKey = true;
}
const sha256 = (value) => createHash('sha256').update(value).digest();
const expectedKeyDigest = sha256(apiKey);

const session = new WhatsAppSession({ dbPath: AUTH_DB_PATH, logger });

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

const route = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

app.use('/api', (req, res, next) => {
  const provided = req.get('x-api-key') ?? '';
  const digest = sha256(provided);
  if (!timingSafeEqual(digest, expectedKeyDigest)) {
    return res.status(401).json({ error: 'Invalid or missing API key (send it in the x-api-key header)' });
  }
  next();
});

app.get('/api/status', (req, res) => {
  res.json(session.getStatus());
});

app.post(
  '/api/qr',
  route(async (req, res) => {
    const force =
      req.body?.force === true || req.query.force === '1' || req.query.force === 'true';
    res.json(await session.restart({ force }));
  }),
);

app.post(
  '/api/send',
  route(async (req, res) => {
    const { to, text } = req.body ?? {};
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new HttpError(400, 'Message text is required');
    }
    if (text.length > MAX_TEXT_LENGTH) {
      throw new HttpError(400, `Message text must be at most ${MAX_TEXT_LENGTH} characters`);
    }
    const result = await session.sendText(to, text);
    res.json({ ok: true, ...result });
  }),
);

app.post(
  '/api/logout',
  route(async (req, res) => {
    res.json(await session.logout());
  }),
);

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use(express.static(path.join(ROOT_DIR, 'public')));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  let status = 500;
  let message = 'Internal server error';
  let expose = false;

  if (err instanceof HttpError) {
    status = err.statusCode;
    message = err.message;
    expose = true;
  } else if (err?.type === 'entity.parse.failed') {
    status = 400;
    message = 'Request body must be valid JSON';
    expose = true;
  } else if (err?.type === 'entity.too.large') {
    status = 413;
    message = 'Request body is too large';
    expose = true;
  } else if (err?.isBoom) {
    status = Number(err.output?.statusCode) || 500;
    message = err.output?.payload?.message || err.message;
    expose = status < 500;
  }

  if (status < 400 || status > 599) status = 500;
  if (status >= 500) {
    logger.error({ err, method: req.method, path: req.path }, 'request failed');
    if (!expose) message = 'Internal server error';
  }
  res.status(status).json({ error: message });
});

const server = app.listen(PORT, HOST, () => {
  const shownHost = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST;
  console.log(`WhatsApp sender running at http://${shownHost}:${PORT}`);
  console.log(`Session database: ${AUTH_DB_PATH}`);
  if (generatedKey) {
    console.log(`API_KEY was not set. Generated key for this run: ${apiKey}`);
  }
  logger.info({ host: HOST, port: PORT, dbPath: AUTH_DB_PATH }, 'server listening');
});

server.on('error', (err) => {
  console.error(`Failed to start server on ${HOST}:${PORT}: ${err.message}`);
  process.exit(1);
});

session.start().catch((err) => logger.error({ err }, 'initial session start failed'));

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  server.close();
  const forceExit = setTimeout(() => process.exit(1), 8000);
  forceExit.unref();
  try {
    await session.shutdown();
  } catch (err) {
    logger.error({ err }, 'error while shutting down the session');
  }
  clearTimeout(forceExit);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
