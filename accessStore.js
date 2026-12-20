import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = process.env.DATA_DIR || './data';
const STORE_PATH = path.join(DATA_DIR, 'access.json');
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24h

let state = {
  users: {},    // key: telegramUserId -> { code, username, name, createdAt, updatedAt }
  codes: {},    // key: code -> telegramUserId
  sessions: {}, // key: token -> { userId, code, createdAt, expiresAt }
};

let saveTimer = null;
let initialized = false;

function ensureDir() {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
}

function load() {
  ensureDir();
  if (!fs.existsSync(STORE_PATH)) return;
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    state = {
      users: parsed.users || {},
      codes: parsed.codes || {},
      sessions: parsed.sessions || {},
    };
  } catch (err) {
    console.warn('⚠️ Could not load access store, starting fresh:', err?.message || err);
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      ensureDir();
      fs.writeFileSync(STORE_PATH, JSON.stringify(state, null, 2), 'utf8');
    } catch (err) {
      console.warn('⚠️ Could not save access store:', err?.message || err);
    }
  }, 150);
}

export function initAccessStore() {
  if (initialized) return;
  initialized = true;
  load();
  pruneExpiredSessions(false);
}

function pruneExpiredSessions(doSave = true) {
  const now = Date.now();
  let changed = false;
  for (const [token, session] of Object.entries(state.sessions)) {
    if (!session || session.expiresAt < now) {
      delete state.sessions[token];
      changed = true;
    }
  }
  if (changed && doSave) scheduleSave();
}

export function generateCode() {
  const bytes = crypto.randomBytes(4);
  const hex = bytes.toString('hex').toUpperCase(); // 8 hex chars
  const part1 = hex.slice(0, 4);
  const part2 = hex.slice(4, 8);
  return `XTX-${part1}-${part2}`;
}

export function getOrCreateUserCode(user) {
  if (!user || !user.id) throw new Error('User is required to generate code');
  const uid = String(user.id);

  const existing = state.users[uid];
  if (existing && existing.code && state.codes[existing.code] === uid) {
    return {
      code: existing.code,
      userId: uid,
      created: false,
    };
  }

  let code = generateCode();
  let attempts = 0;
  while (state.codes[code] && attempts < 10) {
    code = generateCode();
    attempts++;
  }

  const now = new Date().toISOString();
  state.users[uid] = {
    code,
    username: user.username || null,
    name: [user.first_name, user.last_name].filter(Boolean).join(' ') || null,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
  state.codes[code] = uid;
  scheduleSave();

  return { code, userId: uid, created: true };
}

export function revokeUserCode(userId) {
  const uid = String(userId);
  const existing = state.users[uid];
  if (!existing) return false;
  delete state.codes[existing.code];
  delete state.users[uid];
  // Also revoke sessions for this user
  for (const [token, s] of Object.entries(state.sessions)) {
    if (s.userId === uid) delete state.sessions[token];
  }
  scheduleSave();
  return true;
}

export function verifyCode(inputCode) {
  const clean = String(inputCode || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!clean) return { ok: false, reason: 'Missing code' };

  // Optional shared channel master code from env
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

  const uid = state.codes[clean];
  if (!uid) return { ok: false, reason: 'Invalid code' };

  const user = state.users[uid];
  return {
    ok: true,
    userId: uid,
    code: clean,
    isMaster: false,
    user,
  };
}

export function createSession({ userId, code }) {
  pruneExpiredSessions(false);
  const token = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  state.sessions[token] = {
    userId: String(userId),
    code: String(code || ''),
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  };
  scheduleSave();
  return {
    token,
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
  };
}

export function verifySession(token) {
  const t = String(token || '').trim();
  if (!t) return { ok: false, reason: 'Missing token' };
  pruneExpiredSessions(false);
  const session = state.sessions[t];
  if (!session) return { ok: false, reason: 'Invalid or expired session' };
  if (session.expiresAt < Date.now()) {
    delete state.sessions[t];
    scheduleSave();
    return { ok: false, reason: 'Session expired' };
  }
  return { ok: true, session };
}

export function revokeSession(token) {
  const t = String(token || '').trim();
  if (!t || !state.sessions[t]) return false;
  delete state.sessions[t];
  scheduleSave();
  return true;
}

export function getAccessStats() {
  return {
    userCodes: Object.keys(state.users).length,
    activeSessions: Object.keys(state.sessions).length,
  };
}
