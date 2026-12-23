import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useSqliteAuthState,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import { HttpError } from './http-error.js';

const MIN_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 30000;
const FRESH_RESTART_DELAY_MS = 250;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function normalizePhone(input) {
  if (typeof input !== 'string' && typeof input !== 'number') {
    throw new HttpError(400, 'Phone number is required');
  }
  const digits = String(input)
    .trim()
    .replace(/[\s\-().]/g, '')
    .replace(/^\+/, '');
  if (!/^\d{7,15}$/.test(digits)) {
    throw new HttpError(
      400,
      'Enter a valid phone number including the country code (7 to 15 digits), for example 6281234567890',
    );
  }
  return digits;
}

/**
 * Owns the single Baileys socket. All lifecycle work (start, reconnect, logout,
 * wipe) is serialized through one promise queue so events from an old socket
 * can never race a new one.
 */
export class WhatsAppSession {
  #dbPath;
  #logger;
  #sock = null;
  #auth = null;
  #state = 'starting';
  #qr = null;
  #qrSeq = 0;
  #lastError = null;
  #backoffMs = MIN_BACKOFF_MS;
  #retryTimer = null;
  #generation = 0;
  #queue = Promise.resolve();
  #stopped = false;

  constructor({ dbPath, logger }) {
    this.#dbPath = path.resolve(dbPath);
    this.#logger = logger;
  }

  // ---------------------------------------------------------------- public

  async start() {
    await this.#enqueue(() => this.#startSocket({ fresh: false }));
  }

  /**
   * Ensures a session is running. Without `force`, does nothing while a socket
   * is already alive. With `force`, tears the current socket down and starts over.
   */
  async restart({ force = false } = {}) {
    this.#backoffMs = MIN_BACKOFF_MS;
    await this.#enqueue(async () => {
      if (!force && ['connected', 'connecting', 'qr', 'starting'].includes(this.#state)) {
        return;
      }
      await this.#startSocket({ fresh: false });
    }).catch((err) => this.#logger.error({ err }, 'manual restart failed'));
    return this.getStatus();
  }

  /** Unlinks the device, wipes stored credentials and waits for the new QR. */
  async logout() {
    this.#backoffMs = MIN_BACKOFF_MS;
    const sock = this.#sock;
    const previousQr = this.#qr;

    if (!sock) {
      await this.#enqueue(() => this.#startSocket({ fresh: true }));
      return this.#waitForQr(previousQr);
    }

    const closed = this.#waitForSocketClose(sock, 4000);
    let failed = false;
    try {
      await sock.logout();
    } catch (err) {
      failed = true;
      this.#logger.warn({ err }, 'logout request failed; resetting the local session instead');
    }

    if (failed) {
      await this.#enqueue(() => this.#startSocket({ fresh: true }));
      return this.#waitForQr(previousQr);
    }

    // Normally the close handler sees loggedOut and schedules a fresh start.
    // If the close event never arrives, force a fresh start ourselves.
    const closedInTime = await closed;
    if (!closedInTime) {
      await this.#enqueue(() => this.#startSocket({ fresh: true }));
    }
    return this.#waitForQr(previousQr);
  }

  async sendText(to, text) {
    const sock = this.#sock;
    if (!sock || this.#state !== 'connected') {
      throw new HttpError(409, 'WhatsApp is not connected. Pair the device or wait for it to reconnect.');
    }
    const digits = normalizePhone(to);
    const jid = `${digits}@s.whatsapp.net`;

    let message;
    try {
      message = await sock.sendMessage(jid, { text });
    } catch (err) {
      this.#logger.error({ err, jid }, 'failed to send message');
      const statusCode = Number(err?.output?.statusCode ?? err?.statusCode) || 0;
      const detail = err?.message || 'unknown error';
      if (statusCode === 400) {
        throw new HttpError(400, `WhatsApp rejected the message: ${detail}`);
      }
      throw new HttpError(502, `Failed to send message: ${detail}`);
    }

    if (!message?.key?.id) {
      throw new HttpError(502, 'WhatsApp did not acknowledge the message');
    }
    return { id: message.key.id, to: jid };
  }

  getStatus() {
    const creds = this.#auth?.state?.creds;
    const me = creds?.me;
    return {
      state: this.#state,
      authenticated: Boolean(creds?.registered),
      connected: this.#state === 'connected',
      qr: this.#state === 'qr' ? this.#qr : null,
      user: this.#state === 'connected' && me ? { id: me.id ?? null, name: me.name ?? null } : null,
      lastError: this.#lastError,
    };
  }

  async shutdown() {
    this.#stopped = true;
    this.#generation += 1;
    this.#clearRetry();
    await this.#enqueue(() => this.#teardown());
  }

  // -------------------------------------------------------------- lifecycle

  #enqueue(task) {
    const result = this.#queue.then(task);
    this.#queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #startSocket({ fresh = false } = {}) {
    if (this.#stopped) return;
    this.#generation += 1;
    const generation = this.#generation;
    this.#clearRetry();
    await this.#teardown();

    if (fresh) await this.#wipeAuthFiles();
    if (generation !== this.#generation || this.#stopped) return;

    this.#state = 'connecting';
    this.#qr = null;
    this.#qrSeq += 1;
    this.#lastError = null;

    try {
      await mkdir(path.dirname(this.#dbPath), { recursive: true });
      const auth = await useSqliteAuthState({ dbPath: this.#dbPath, driver: 'node:sqlite' });
      if (generation !== this.#generation || this.#stopped) {
        try {
          auth.close();
        } catch {
          /* already gone */
        }
        return;
      }
      this.#auth = auth;

      let version;
      try {
        ({ version } = await fetchLatestBaileysVersion());
      } catch (err) {
        this.#logger.warn({ err }, 'could not fetch the latest WhatsApp Web version; using the Baileys default');
      }
      if (generation !== this.#generation || this.#stopped) return;

      const sock = makeWASocket({
        auth: auth.state,
        logger: this.#logger,
        browser: Browsers.macOS('Chrome'),
        ...(version ? { version } : {}),
      });
      this.#sock = sock;

      sock.ev.on('creds.update', () => {
        if (this.#sock !== sock) return;
        auth.saveCreds().catch((err) => this.#logger.error({ err }, 'failed to persist credentials'));
      });

      sock.ev.on('connection.update', (update) => {
        if (this.#sock !== sock) return;
        this.#handleConnectionUpdate(sock, update);
      });
    } catch (err) {
      this.#logger.error({ err }, 'failed to start the WhatsApp session');
      if (generation !== this.#generation || this.#stopped) return;
      this.#state = 'disconnected';
      this.#lastError = `Failed to start the WhatsApp session: ${err?.message ?? err}`;
      this.#scheduleRestart({ delayMs: 5000 });
    }
  }

  async #teardown() {
    const sock = this.#sock;
    this.#sock = null;
    if (sock) {
      try {
        await sock.end();
      } catch (err) {
        this.#logger.debug({ err }, 'error while closing socket');
      }
    }
    this.#closeAuth();
  }

  #closeAuth() {
    const auth = this.#auth;
    this.#auth = null;
    if (auth) {
      try {
        auth.close();
      } catch (err) {
        this.#logger.warn({ err }, 'failed to close the auth database');
      }
    }
  }

  async #wipeAuthFiles() {
    const files = [
      this.#dbPath,
      `${this.#dbPath}-wal`,
      `${this.#dbPath}-shm`,
      `${this.#dbPath}-journal`,
    ];
    await Promise.all(files.map((file) => rm(file, { force: true })));
  }

  // ----------------------------------------------------------------- events

  #handleConnectionUpdate(sock, update) {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      const seq = ++this.#qrSeq;
      QRCode.toDataURL(qr, { width: 320, margin: 1, errorCorrectionLevel: 'M' })
        .then((dataUrl) => {
          if (this.#sock !== sock || this.#stopped || seq !== this.#qrSeq) return;
          this.#qr = dataUrl;
          this.#state = 'qr';
          this.#lastError = null;
        })
        .catch((err) => this.#logger.error({ err }, 'failed to render QR code'));
    }

    if (connection === 'connecting') {
      if (this.#state !== 'qr') {
        this.#state = 'connecting';
        this.#qr = null;
      }
    } else if (connection === 'open') {
      this.#state = 'connected';
      this.#qr = null;
      this.#qrSeq += 1;
      this.#lastError = null;
      this.#backoffMs = MIN_BACKOFF_MS;
      this.#clearRetry();
      this.#logger.info('WhatsApp connection opened');
    } else if (connection === 'close') {
      this.#handleClose(sock, lastDisconnect?.error);
    }
  }

  #handleClose(sock, error) {
    if (this.#sock !== sock) return;
    this.#sock = null;
    this.#qr = null;
    this.#qrSeq += 1;

    if (this.#stopped) {
      this.#state = 'disconnected';
      return;
    }

    const statusCode = Number(error?.output?.statusCode) || 0;

    if (statusCode === DisconnectReason.loggedOut || statusCode === DisconnectReason.forbidden) {
      this.#state = 'disconnected';
      this.#lastError = 'Logged out. Preparing a new QR code…';
      this.#backoffMs = MIN_BACKOFF_MS;
      this.#scheduleRestart({ fresh: true, delayMs: FRESH_RESTART_DELAY_MS });
    } else if (statusCode === DisconnectReason.connectionReplaced) {
      // Another client is using these credentials; reconnecting would just fight it.
      this.#state = 'disconnected';
      this.#lastError =
        'This session was replaced by another login using the same credentials. Press Reconnect to start a new connection.';
    } else if (statusCode === DisconnectReason.restartRequired) {
      this.#state = 'connecting';
      this.#scheduleRestart({ delayMs: 0 });
    } else {
      this.#state = 'disconnected';
      this.#lastError = `Connection closed (code ${statusCode || 'unknown'}). Reconnecting…`;
      this.#scheduleRestart({ delayMs: this.#backoffMs });
      this.#backoffMs = Math.min(this.#backoffMs * 2, MAX_BACKOFF_MS);
    }
  }

  #scheduleRestart({ delayMs, fresh = false }) {
    this.#clearRetry();
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#enqueue(() => this.#startSocket({ fresh })).catch((err) => {
        this.#logger.error({ err }, 'scheduled restart failed');
      });
    }, delayMs);
  }

  #clearRetry() {
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
    }
  }

  /** Resolves true once the socket emits its final close event, false on timeout. */
  #waitForSocketClose(sock, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (closedInTime) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          sock.ev.off('connection.update', onUpdate);
        } catch {
          /* listeners already removed by the socket */
        }
        resolve(closedInTime);
      };
      const onUpdate = (update) => {
        if (update.connection === 'close') finish(true);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      sock.ev.on('connection.update', onUpdate);
    });
  }

  /** Waits until a QR other than `differentFrom` has been rendered. */
  async #waitForQr(differentFrom = null, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.#state === 'qr' && this.#qr && this.#qr !== differentFrom) break;
      await delay(100);
    }
    return this.getStatus();
  }
}
