import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SECRET =
  process.env.CODE_SECRET ||
  process.env.TELEGRAM_BOT_TOKEN ||
  'fetch-bot-secret-change-me';

const DATA_DIR = process.env.DATA_DIR || './data';
const STATS_PATH = path.join(DATA_DIR, 'access-stats.json');
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

let stats = {
  codesIssued: 0,
  sessionsCreated: 0,
  lastCodeAt: null,
  lastSessionAt: null,
};

let saveTimer = null;
let initialized = false;

function hmacHex(input) {
  return crypto
    .createHmac('sha256', SECRET)
    .update(String(input))
    .digest('hex')
    .toUpperCase();
}

function loadStats() {
  try {
    if (!fs.existsSync(STATS_PATH)) return;
    const parsed = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
    stats = {
      ...stats,
      ...parsed,
    };
  } catch {
    // ignore
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(STATS_PATH), { recursive: true });
      fs.writeFileSync(STATS_PATH, JSON.stringify(stats, null, 2), 'utf8');
    } catch {
      // ignore
    }
  }, 150);
}

export function initAccessStore() {
  if (initialized) return;
  initialized = true;
  loadStats();
}

export function generateCodeForUser(userId) {
  const uidB36 = Number(userId).toString(36).toUpperCase();
  const sig = hmacHex(`code:${userId}`).slice(0, 8);
  const code = `XTX-${uidB36}-${sig}`;

  stats.codesIssued += 1;
  stats.lastCodeAt = new Date().toISOString();
  scheduleSave();

  return code;
}

export function getOrCreateUserCode(user) {
  if (!user || !user.id) throw new Error('User is required to generate code');
  const code = generateCodeForUser(user.id);
  return {
    code,
    userId: String(user.id),
    created: true,
  };
}

export function verifyCode(inputCode) {
  const clean = String(inputCode || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');

  if (!clean) return { ok: false, reason: 'Missing code' };

  const master = String(process.env.CHANNEL_ACCESS_CODE || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');

  if (master && clean === master) {
    return {
      ok: true,
      userId: 'channel-master',
      code: master,
      isMaster: true,
    };
  }

  const m = clean.match(/^XTX-([0-9A-Z]+)-([0-9A-F]{8})$/);
  if (!m) return { ok: false, reason: 'Invalid code format' };

  const uidB36 = m[1];
  const sig = m[2];
  const userId = parseInt(uidB36, 36);

  if (!Number.isFinite(userId) || userId <= 0) {
    return { ok: false, reason: 'Invalid code' };
  }

  const expected = hmacHex(`code:${userId}`).slice(0, 8);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'Invalid code' };
  }

  return {
    ok: true,
    userId: String(userId),
    code: clean,
    isMaster: false,
  };
}

export function createSession({ userId, code }) {
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const uidB36 =
    userId === 'channel-master'
      ? 'MASTER'
      : Number(userId).toString(36).toUpperCase();
  const nonce = crypto.randomBytes(6).toString('hex').toUpperCase();
  const payload = `${uidB36}.${expiresAt}.${nonce}`;
  const sig = hmacHex(`session:${payload}`).slice(0, 16);
  const token = `${payload}.${sig}`;

  stats.sessionsCreated += 1;
  stats.lastSessionAt = new Date().toISOString();
  scheduleSave();

  return {
    token,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

export function verifySession(token) {
  const t = String(token || '').trim();
  if (!t) return { ok: false, reason: 'Missing token' };

  const parts = t.split('.');
  if (parts.length !== 4) {
    return { ok: false, reason: 'Invalid session' };
  }

  const [uidB36, expStr, nonce, sig] = parts;
  const expiresAt = Number(expStr);

  if (!Number.isFinite(expiresAt)) {
    return { ok: false, reason: 'Invalid session' };
  }

  if (Date.now() > expiresAt) {
    return { ok: false, reason: 'Session expired' };
  }

  const payload = `${uidB36}.${expStr}.${nonce}`;
  const expected = hmacHex(`session:${payload}`).slice(0, 16);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'Invalid session' };
  }

  const userId =
    uidB36 === 'MASTER'
      ? 'channel-master'
      : String(parseInt(uidB36, 36));

  return {
    ok: true,
    session: {
      userId,
      createdAt: expiresAt - SESSION_TTL_MS,
      expiresAt,
    },
  };
}

export function revokeSession() {
  // Stateless sessions expire naturally; no server-side store to revoke.
  return true;
}

export function getAccessStats() {
  return {
    codesIssued: stats.codesIssued,
    sessionsCreated: stats.sessionsCreated,
    mode: 'stateless-hmac',
  };
}
