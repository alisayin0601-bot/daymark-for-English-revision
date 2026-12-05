"use strict";

/**
 * Session handling for Supabase Auth.
 *
 * The browser gets a single HttpOnly cookie that is signed with HMAC-SHA256 and
 * carries the Supabase *refresh* token. Nothing about the session lives in
 * SQLite, which means:
 *
 *   - restarting the server keeps everybody logged in
 *   - an ephemeral disk (Render free tier) does not log anyone out
 *   - the same cookie works on any device once copied, but normally each
 *     device keeps its own after a fresh login
 *
 * Short-lived Supabase access tokens are cached in memory and refreshed on
 * demand. Supabase rotates refresh tokens, so the cookie is rewritten whenever
 * a refresh happens.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const dbModule = require("./db");
const { parseCookies, serializeCookie, isSecureRequest } = require("./http");
const supabase = require("./supabase");

const COOKIE_NAME = "daymark_session";
const SESSION_DAYS = 30;
const SESSION_SECONDS = SESSION_DAYS * 86_400;
const REFRESH_SKEW_MS = 60_000;
const ADMIN_EMAIL = String(process.env.DAYMARK_ADMIN_EMAIL || "alisayin0601@gmail.com").toLowerCase();

function db() {
  return dbModule.db;
}

// ---------------------------------------------------------------------------
// signing secret
// ---------------------------------------------------------------------------

let cachedSecret = null;

function sessionSecret() {
  if (cachedSecret) return cachedSecret;

  const fromEnv = String(process.env.DAYMARK_SESSION_SECRET || "").trim();
  if (fromEnv.length >= 16) {
    cachedSecret = Buffer.from(fromEnv, "utf8");
    return cachedSecret;
  }

  const keyPath =
    process.env.DAYMARK_SESSION_KEY_PATH || path.join(__dirname, "..", "data", ".session-key");
  try {
    if (fs.existsSync(keyPath)) {
      const stored = fs.readFileSync(keyPath, "utf8").trim();
      const decoded = Buffer.from(stored, "base64");
      if (decoded.length >= 32) {
        cachedSecret = decoded;
        return cachedSecret;
      }
    }
  } catch {
    /* fall through and generate a new key */
  }

  const fresh = crypto.randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, fresh.toString("base64"), { mode: 0o600 });
  } catch {
    // A read-only filesystem means sessions cannot survive a restart. That is
    // survivable: data still comes back from Supabase on the next login.
    console.warn("[session] could not persist the session key; users may need to log in again after a restart.");
  }
  cachedSecret = fresh;
  return cachedSecret;
}

// ---------------------------------------------------------------------------
// cookie encode / decode
// ---------------------------------------------------------------------------

function sign(body) {
  return crypto.createHmac("sha256", sessionSecret()).update(body).digest("base64url");
}

function encodeSession({ sub, refreshToken, issuedAt }) {
  return encodeRaw({
    sub,
    rt: refreshToken,
    iat: issuedAt || Date.now(),
    exp: Date.now() + SESSION_DAYS * 86_400_000
  });
}

function encodeRaw(data) {
  const body = Buffer.from(JSON.stringify(data), "utf8").toString("base64url");
  return `${body}.${sign(body)}`;
}

function decodeSession(token) {
  if (!token || typeof token !== "string") return null;
  const index = token.lastIndexOf(".");
  if (index <= 0) return null;
  const body = token.slice(0, index);
  const mac = token.slice(index + 1);
  const expected = sign(body);
  if (mac.length !== expected.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  } catch {
    return null;
  }
  let data;
  try {
    data = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!data || typeof data.sub !== "string") return null;
  if (data.exp && Number(data.exp) < Date.now()) return null;
  return data;
}

function writeCookie(req, res, value, maxAge = SESSION_SECONDS) {
  res.setHeader(
    "Set-Cookie",
    serializeCookie(COOKIE_NAME, value, {
      httpOnly: true,
      secure: isSecureRequest(req),
      sameSite: "Lax",
      maxAge
    })
  );
}

function clearCookie(req, res) {
  writeCookie(req, res, "", 0);
}

function createSession(req, res, { sbUserId, refreshToken }) {
  if (!sbUserId || !refreshToken) {
    throw Object.assign(new Error("Cannot start a session without Supabase credentials."), {
      status: 500
    });
  }
  tokenCache.set(sbUserId, {
    accessToken: null,
    refreshToken,
    expiresAt: 0
  });
  writeCookie(req, res, encodeSession({ sub: sbUserId, refreshToken }));
}

function destroySession(req, res) {
  const token = parseCookies(req)[COOKIE_NAME];
  const data = decodeSession(token);
  if (data?.sub) tokenCache.delete(data.sub);
  clearCookie(req, res);
}

// ---------------------------------------------------------------------------
// token cache
// ---------------------------------------------------------------------------

const tokenCache = new Map(); // sbUserId -> { accessToken, refreshToken, expiresAt }
const refreshing = new Map(); // sbUserId -> Promise

function seedTokens(sbUserId, session) {
  if (!sbUserId || !session) return;
  tokenCache.set(sbUserId, {
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    expiresAt: session.expiresAt
  });
}

/** Get a usable access token, refreshing once and rewriting the cookie. */
async function ensureAccessToken(req, res, { sub, refreshToken }) {
  const cached = tokenCache.get(sub);
  if (cached?.accessToken && cached.expiresAt - REFRESH_SKEW_MS > Date.now()) {
    return cached.accessToken;
  }

  if (refreshing.has(sub)) return refreshing.get(sub);

  const refreshTokenToUse = cached?.refreshToken || refreshToken;
  if (!refreshTokenToUse) {
    const error = Object.assign(new Error("Your session expired. Please log in again."), {
      status: 401,
      code: "SESSION_EXPIRED"
    });
    throw error;
  }

  const task = (async () => {
    try {
      const result = await supabase.refresh(refreshTokenToUse);
      tokenCache.set(sub, {
        accessToken: result.session.accessToken,
        refreshToken: result.session.refreshToken,
        expiresAt: result.session.expiresAt
      });
      // Supabase rotates refresh tokens: keep the cookie in step.
      if (res && !res.writableEnded) {
        writeCookie(req, res, encodeSession({ sub, refreshToken: result.session.refreshToken }));
      }
      return result.session.accessToken;
    } catch (error) {
      tokenCache.delete(sub);
      if (res && !res.writableEnded) clearCookie(req, res);
      throw error;
    } finally {
      refreshing.delete(sub);
    }
  })();

  refreshing.set(sub, task);
  return task;
}

/** Drop a cached token (used when Supabase rejects it). */
function invalidateTokens(sbUserId) {
  if (sbUserId) tokenCache.delete(sbUserId);
}

// ---------------------------------------------------------------------------
// local user rows
// ---------------------------------------------------------------------------

const USER_COLUMNS =
  "id, name, email, level, is_guest, streak_count, last_active_date, created_at, updated_at, " +
  "memory_mode, memory_words, memory_mistakes, points, daily_goal, active_reading_article_id, sb_user_id";

function findBySupabaseId(sbUserId) {
  return db().prepare(`SELECT ${USER_COLUMNS} FROM users WHERE sb_user_id = ?`).get(sbUserId);
}

/**
 * Make sure a local mirror row exists for a Supabase user.
 *
 * A returning user on a wiped disk simply gets their row rebuilt; their real
 * progress is then pulled back from Supabase.
 */
function ensureLocalUser(remoteUser) {
  if (!remoteUser?.id) return null;
  const existing = findBySupabaseId(remoteUser.id);
  if (existing) {
    // Keep the mirror in step with user_metadata (name / level).
    const name = remoteUser.name || existing.name;
    const level = remoteUser.level || existing.level;
    if (name !== existing.name || level !== existing.level) {
      db().prepare("UPDATE users SET name = ?, level = ?, updated_at = ? WHERE id = ?").run(
        name,
        level,
        Date.now(),
        existing.id
      );
      return db().prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(existing.id);
    }
    return existing;
  }

  const email = remoteUser.email || null;
  if (email) {
    // Adopt a pre-Supabase local account that used the same email address.
    const legacy = db()
      .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE email = ? COLLATE NOCASE`)
      .get(email);
    if (legacy && !legacy.sb_user_id) {
      db().prepare("UPDATE users SET sb_user_id = ?, name = ?, level = ?, updated_at = ? WHERE id = ?").run(
        remoteUser.id,
        remoteUser.name || legacy.name,
        remoteUser.level || legacy.level,
        Date.now(),
        legacy.id
      );
      return db().prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(legacy.id);
    }
    if (legacy && legacy.sb_user_id && legacy.sb_user_id !== remoteUser.id) {
      // Email already belongs to another Supabase identity: do not hijack it.
      return null;
    }
  }

  const now = Date.now();
  const result = db()
    .prepare(
      `INSERT INTO users (name, email, password_hash, level, is_guest, streak_count, last_active_date, created_at, updated_at, sb_user_id)
       VALUES (?, ?, NULL, ?, 0, 0, NULL, ?, ?, ?)`
    )
    .run(remoteUser.name || "Learner", email, remoteUser.level || "6-7", now, now, remoteUser.id);
  return db()
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`)
    .get(Number(result.lastInsertRowid));
}

// ---------------------------------------------------------------------------
// request -> session
// ---------------------------------------------------------------------------

/**
 * Resolve the signed-in user for a request.
 *
 * Returns `{ user, sb: { userId, accessToken } }` or `null`. Never throws: an
 * expired or revoked session simply looks like "logged out".
 */
async function resolveSession(req, res) {
  const token = parseCookies(req)[COOKIE_NAME];
  const data = decodeSession(token);
  if (!data) return null;

  let user = findBySupabaseId(data.sub);

  let accessToken;
  try {
    accessToken = await ensureAccessToken(req, res, { sub: data.sub, refreshToken: data.rt });
  } catch (error) {
    if (error?.code === "SESSION_EXPIRED" || error?.status === 401) {
      if (res && !res.writableEnded) clearCookie(req, res);
      return null;
    }
    // Supabase unreachable: keep the session but let data routes report it.
    console.warn("[session] token refresh failed:", error?.message || error);
    if (user) return { user, sb: { userId: data.sub, accessToken: null } };
    return null;
  }

  if (!user) {
    const remote = await supabase.getUser(accessToken).catch((error) => {
      console.warn("[session] could not load the Supabase user:", error?.message || error);
      return null;
    });
    if (!remote) return null;
    user = ensureLocalUser(remote);
    if (!user) return null;
  }

  return { user, sb: { userId: data.sub, accessToken } };
}

// ---------------------------------------------------------------------------
// public shape
// ---------------------------------------------------------------------------

function publicUser(row, { includeEmail = false } = {}) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    ...(includeEmail && !row.is_guest ? { email: row.email } : {}),
    level: row.level,
    streak: Number(row.streak_count) || 0,
    lastActiveDate: row.last_active_date || null,
    createdAt: row.created_at,
    // Only a boolean leaves the server; the admin address itself never does.
    isAdmin: Boolean(row.email) && String(row.email).toLowerCase() === ADMIN_EMAIL,
    joinedLabel: new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric" }).format(
      new Date(row.created_at)
    )
  };
}

/** Kept for the hourly timer in server.js; the cookie store has nothing to purge. */
function cleanupSessions() {
  const now = Date.now();
  for (const [sub, entry] of tokenCache) {
    if (entry.expiresAt && entry.expiresAt < now - 86_400_000) tokenCache.delete(sub);
  }
}

module.exports = {
  COOKIE_NAME,
  createSession,
  destroySession,
  resolveSession,
  publicUser,
  cleanupSessions,
  ensureAccessToken,
  ensureLocalUser,
  invalidateTokens,
  seedTokens,
  findBySupabaseId
};
