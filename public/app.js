const KEY_STORAGE = 'wa_sender_api_key';
const POLL_INTERVAL_MS = 2000;
const MAX_TEXT_LENGTH = 4096;
const PHONE_CLEAN_RE = /[\s\-().]/g;
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

const $ = (id) => document.getElementById(id);

const els = {
  badge: $('status-badge'),
  statusLabel: $('status-label'),
  connectionBody: $('connection-body'),
  actions: $('actions'),
  restartBtn: $('restart-btn'),
  logoutBtn: $('logout-btn'),
  actionError: $('action-error'),
  form: $('send-form'),
  to: $('to'),
  toError: $('to-error'),
  message: $('message'),
  messageError: $('message-error'),
  charCount: $('char-count'),
  sendBtn: $('send-btn'),
  sendNote: $('send-note'),
  sendResult: $('send-result'),
  gate: $('key-gate'),
  keyForm: $('key-form'),
  apiKeyInput: $('api-key'),
  keyError: $('key-error'),
  changeKeyBtn: $('change-key-btn'),
};

let apiKey = '';
let snapshot = null;
let statusSeq = 0;
let pollTimer = null;
let pollInFlight = false;
let sending = false;
let busyAction = null; // 'restart' | 'logout' | null
let logoutArmed = false;
let logoutTimer = null;

// ------------------------------------------------------------------ helpers

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

function readStoredKey() {
  try {
    return window.localStorage.getItem(KEY_STORAGE) || '';
  } catch {
    return '';
  }
}

function writeStoredKey(value) {
  try {
    window.localStorage.setItem(KEY_STORAGE, value);
  } catch {
    /* storage unavailable; the key still works for this page view */
  }
}

function clearStoredKey() {
  try {
    window.localStorage.removeItem(KEY_STORAGE);
  } catch {
    /* ignore */
  }
}

function phoneDigitsFromJid(id) {
  if (!id) return '';
  const digits = String(id).split('@')[0].split(':')[0];
  return /^\d+$/.test(digits) ? digits : '';
}

function cleanName(name) {
  const value = String(name ?? '').trim();
  return value && value !== '~' ? value : '';
}

function initialsFor(name, digits) {
  const clean = cleanName(name);
  if (clean) {
    const letters = clean
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0])
      .join('');
    if (letters) return letters.toUpperCase();
  }
  return digits ? digits.slice(-2) : 'WA';
}

function formatClock(date) {
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

// ------------------------------------------------------------ state -> view

function connectingView(s) {
  return {
    label: 'Connecting…',
    tone: 'info',
    html: `
      <div class="state-panel state-panel--center">
        <span class="spinner spinner--lg" aria-hidden="true"></span>
        <p class="state-panel__title">Connecting to WhatsApp…</p>
        <p class="state-panel__text">${escapeHtml(s.lastError || 'A QR code appears here if this device needs to be paired.')}</p>
      </div>`,
  };
}

function bodyFor(s) {
  switch (s.state) {
    case 'starting':
      return {
        label: 'Starting…',
        tone: 'neutral',
        html: `
          <div class="state-panel state-panel--center">
            <span class="spinner spinner--lg" aria-hidden="true"></span>
            <p class="state-panel__title">Starting the WhatsApp session…</p>
            <p class="state-panel__text">Loading saved credentials from <code>data/auth.db</code>.</p>
          </div>`,
      };

    case 'connecting':
      return connectingView(s);

    case 'qr': {
      if (!s.qr) return connectingView(s);
      return {
        label: 'Waiting for scan',
        tone: 'warn',
        qr: s.qr,
        html: `
          <div class="qr-panel">
            <div class="qr-frame">
              <img id="qr-img" class="qr-img" alt="WhatsApp pairing QR code" width="232" height="232" decoding="async" />
            </div>
            <div class="qr-copy">
              <p class="state-panel__title">Scan to link this device</p>
              <ol class="steps">
                <li>Open WhatsApp on your phone.</li>
                <li>Go to <strong>Linked devices</strong> and tap <strong>Link a device</strong>.</li>
                <li>Point your phone at this code.</li>
              </ol>
              <p class="state-panel__text">This code refreshes on its own, and the page switches to Connected the moment pairing finishes.</p>
            </div>
          </div>`,
      };
    }

    case 'connected': {
      const user = s.user ?? {};
      const digits = phoneDigitsFromJid(user.id);
      const name = cleanName(user.name) || 'WhatsApp account';
      const phone = digits ? `+${digits}` : 'Linked device';
      const initials = initialsFor(user.name, digits);
      return {
        label: 'Connected',
        tone: 'ok',
        html: `
          <div class="identity">
            <span class="identity__avatar" aria-hidden="true">${escapeHtml(initials)}</span>
            <div class="identity__text">
              <p class="identity__name">${escapeHtml(name)}</p>
              <p class="identity__phone tabular">${escapeHtml(phone)}</p>
            </div>
          </div>
          <p class="state-panel__text">This session is saved in <code>data/auth.db</code>. After a server restart it reconnects automatically, with no QR code needed.</p>`,
      };
    }

    case 'disconnected':
      return {
        label: 'Disconnected',
        tone: 'danger',
        html: `
          <div class="state-panel">
            <p class="state-panel__title">Not connected</p>
            <p class="state-panel__text">${escapeHtml(s.lastError || 'The WhatsApp connection is closed.')}</p>
            <p class="state-panel__text state-panel__text--muted">The server keeps retrying on its own; press Reconnect to try again right now. If another client is using the same credentials, close it first.</p>
          </div>`,
      };

    default:
      return {
        label: 'Server unreachable',
        tone: 'danger',
        html: `
          <div class="state-panel">
            <p class="state-panel__title">Can't reach the server</p>
            <p class="state-panel__text">${escapeHtml(s.lastError || 'The request did not complete.')}</p>
            <p class="state-panel__text state-panel__text--muted">Make sure the server is running. This page keeps retrying every couple of seconds.</p>
          </div>`,
      };
  }
}

// ------------------------------------------------------------------ render

function render() {
  if (!snapshot) return;
  const view = bodyFor(snapshot);

  els.badge.className = `badge badge--${view.tone}`;
  els.statusLabel.textContent = view.label;

  els.connectionBody.innerHTML = view.html;
  if (view.qr) {
    const img = els.connectionBody.querySelector('#qr-img');
    if (img) img.src = view.qr;
  }

  refreshControls();
}

function refreshControls() {
  renderActions();
  updateSendControls();
}

function renderActions() {
  const s = snapshot;
  const state = s?.state ?? 'unreachable';
  const transient = ['starting', 'connecting', 'disconnected', 'unreachable'].includes(state);

  const showRestart = transient;
  const restartLabel =
    busyAction === 'restart'
      ? 'Restarting…'
      : state === 'starting' || state === 'connecting'
        ? 'Restart connection'
        : 'Reconnect';
  els.restartBtn.hidden = !showRestart;
  els.restartBtn.disabled = Boolean(busyAction);
  els.restartBtn.textContent = restartLabel;

  const showLogout = Boolean(s?.authenticated || s?.connected) && state !== 'unreachable';
  els.logoutBtn.hidden = !showLogout;
  els.logoutBtn.disabled = Boolean(busyAction);
  els.logoutBtn.textContent =
    busyAction === 'logout' ? 'Logging out…' : logoutArmed ? 'Tap again to log out' : 'Log out';
  els.logoutBtn.classList.toggle('is-armed', logoutArmed && busyAction !== 'logout');

  els.actions.hidden = !showRestart && !showLogout;
}

function updateSendControls() {
  const connected = Boolean(snapshot?.connected);
  const canSend = connected && !sending;

  els.sendBtn.disabled = !canSend;
  els.sendBtn.innerHTML = sending
    ? '<span class="spinner spinner--sm" aria-hidden="true"></span><span>Sending…</span>'
    : 'Send message';

  if (sending) els.sendNote.textContent = 'Sending through the paired WhatsApp account…';
  else if (connected) els.sendNote.textContent = 'Messages are sent from the paired WhatsApp account.';
  else els.sendNote.textContent = 'Sending is disabled until WhatsApp is connected.';

  els.form.setAttribute('aria-busy', sending ? 'true' : 'false');
}

// -------------------------------------------------------------- api + poll

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'x-api-key': apiKey };
  const init = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(path, init);
  } catch {
    const err = new Error('The server could not be reached.');
    err.network = true;
    throw err;
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    /* non-JSON response */
  }

  if (response.status === 401) {
    const err = new Error(data?.error || 'Your API key was rejected.');
    err.unauthorized = true;
    throw err;
  }
  if (!response.ok) {
    throw new Error(data?.error || `Request failed (HTTP ${response.status}).`);
  }
  return data;
}

function unreachableSnapshot(message) {
  return {
    state: 'unreachable',
    authenticated: false,
    connected: false,
    qr: null,
    user: null,
    lastError: message || 'The server could not be reached.',
  };
}

function setSnapshot(next) {
  const changed = !snapshot || JSON.stringify(snapshot) !== JSON.stringify(next);
  snapshot = next;
  if (changed) render();
}

/** Applies a response from an explicit action and invalidates in-flight polls. */
function applySnapshot(next) {
  statusSeq += 1;
  setSnapshot(next);
}

async function poll() {
  if (!apiKey || pollInFlight) return;
  pollInFlight = true;
  const seq = ++statusSeq;
  try {
    const next = await api('/api/status');
    if (seq === statusSeq) setSnapshot(next);
  } catch (err) {
    if (err.unauthorized) {
      handleUnauthorized(err);
      return;
    }
    if (seq === statusSeq) setSnapshot(unreachableSnapshot(err.message));
  } finally {
    pollInFlight = false;
    queuePoll();
  }
}

function queuePoll(delayMs = POLL_INTERVAL_MS) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (!apiKey) return;
    if (document.hidden) {
      queuePoll(1500);
      return;
    }
    poll();
  }, delayMs);
}

function startPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
  poll();
}

// ---------------------------------------------------------------- key gate

function showGate(message = '') {
  clearTimeout(pollTimer);
  pollTimer = null;
  els.gate.hidden = false;
  els.apiKeyInput.value = '';
  els.keyError.textContent = message;
  els.keyError.hidden = !message;
  els.changeKeyBtn.hidden = true;
  requestAnimationFrame(() => els.apiKeyInput.focus());
}

function hideGate() {
  els.gate.hidden = true;
  els.keyError.textContent = '';
  els.keyError.hidden = true;
  els.changeKeyBtn.hidden = false;
}

function handleUnauthorized(err) {
  apiKey = '';
  clearStoredKey();
  snapshot = null;
  busyAction = null;
  sending = false;
  logoutArmed = false;
  els.actionError.hidden = true;
  showGate(err?.message || 'Your API key was rejected. Check API_KEY on the server and try again.');
}

els.keyForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const value = els.apiKeyInput.value.trim();
  if (!value) {
    els.keyError.textContent = 'Enter the API key to continue.';
    els.keyError.hidden = false;
    els.apiKeyInput.focus();
    return;
  }
  apiKey = value;
  writeStoredKey(value);
  hideGate();
  startPolling();
});

els.changeKeyBtn.addEventListener('click', () => {
  apiKey = '';
  clearStoredKey();
  snapshot = null;
  busyAction = null;
  showGate();
});

// ---------------------------------------------------------- session actions

els.restartBtn.addEventListener('click', async () => {
  if (busyAction) return;
  els.actionError.hidden = true;
  busyAction = 'restart';
  renderActions();
  try {
    const next = await api('/api/qr', { method: 'POST', body: { force: true } });
    applySnapshot(next);
  } catch (err) {
    if (err.unauthorized) {
      handleUnauthorized(err);
      return;
    }
    const prev = snapshot ?? {};
    applySnapshot({
      state: 'disconnected',
      authenticated: Boolean(prev.authenticated),
      connected: false,
      qr: null,
      user: null,
      lastError: `Could not restart the connection: ${err.message}`,
    });
  } finally {
    busyAction = null;
    refreshControls();
  }
});

els.logoutBtn.addEventListener('click', async () => {
  if (busyAction) return;
  els.actionError.hidden = true;

  if (!logoutArmed) {
    logoutArmed = true;
    renderActions();
    clearTimeout(logoutTimer);
    logoutTimer = setTimeout(() => {
      logoutArmed = false;
      renderActions();
    }, 5000);
    return;
  }

  clearTimeout(logoutTimer);
  logoutArmed = false;
  busyAction = 'logout';
  renderActions();
  try {
    const next = await api('/api/logout', { method: 'POST', body: {} });
    applySnapshot(next);
  } catch (err) {
    if (err.unauthorized) {
      handleUnauthorized(err);
      return;
    }
    els.actionError.textContent = `Log out failed: ${err.message}`;
    els.actionError.hidden = false;
  } finally {
    busyAction = null;
    refreshControls();
  }
});

// --------------------------------------------------------------------- send

function setFieldError(field, message) {
  const input = field === 'to' ? els.to : els.message;
  const errorEl = field === 'to' ? els.toError : els.messageError;
  const hasError = Boolean(message);
  errorEl.textContent = message || '';
  errorEl.hidden = !hasError;
  if (hasError) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

function validateSendForm(to, text) {
  const errors = {};
  const raw = String(to ?? '').trim();
  const digits = raw.replace(PHONE_CLEAN_RE, '').replace(/^\+/, '');

  if (!raw) {
    errors.to = 'Enter the recipient phone number.';
  } else if (!/^\d{7,15}$/.test(digits)) {
    errors.to = 'Enter 7 to 15 digits including the country code, for example 6281234567890.';
  }

  if (!text || text.trim().length === 0) {
    errors.message = 'Write a message to send.';
  } else if (text.length > MAX_TEXT_LENGTH) {
    errors.message = `Keep the message to ${MAX_TEXT_LENGTH} characters or fewer.`;
  }
  return errors;
}

function updateCharCount() {
  els.charCount.textContent = `${els.message.value.length} / ${MAX_TEXT_LENGTH}`;
}

function showSendSuccess(result) {
  const digits = String(result?.to ?? '').split('@')[0].split(':')[0];
  els.sendResult.className = 'result result--success';
  els.sendResult.innerHTML = `
    <p class="result__title">Message accepted by WhatsApp</p>
    <dl class="result__meta">
      <div><dt>To</dt><dd class="tabular">+${escapeHtml(digits)}</dd></div>
      <div><dt>Message ID</dt><dd class="mono break">${escapeHtml(result?.id)}</dd></div>
      <div><dt>Sent at</dt><dd class="tabular">${escapeHtml(formatClock(new Date()))}</dd></div>
    </dl>`;
  els.sendResult.hidden = false;
}

function showSendError(message) {
  els.sendResult.className = 'result result--error';
  els.sendResult.innerHTML = `
    <p class="result__title">Message not sent</p>
    <p>${escapeHtml(message)}</p>`;
  els.sendResult.hidden = false;
}

els.to.addEventListener('input', () => setFieldError('to', ''));
els.message.addEventListener('input', () => {
  setFieldError('message', '');
  updateCharCount();
});

els.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (sending) return;

  const toValue = els.to.value;
  const textValue = els.message.value;
  const errors = validateSendForm(toValue, textValue);
  setFieldError('to', errors.to);
  setFieldError('message', errors.message);

  if (errors.to) {
    els.to.focus();
    return;
  }
  if (errors.message) {
    els.message.focus();
    return;
  }
  if (!snapshot?.connected) {
    refreshControls();
    return;
  }

  sending = true;
  els.sendResult.hidden = true;
  els.sendResult.innerHTML = '';
  refreshControls();

  try {
    const result = await api('/api/send', {
      method: 'POST',
      body: { to: toValue.trim(), text: textValue },
    });
    showSendSuccess(result);
  } catch (err) {
    if (err.unauthorized) {
      handleUnauthorized(err);
      return;
    }
    showSendError(err.message);
  } finally {
    sending = false;
    refreshControls();
  }
});

// --------------------------------------------------------------------- init

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && apiKey) startPolling();
});

function init() {
  apiKey = readStoredKey();
  updateCharCount();
  updateSendControls();
  if (apiKey) startPolling();
  else showGate();
}

init();
