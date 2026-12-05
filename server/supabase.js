"use strict";

/**
 * Minimal Supabase client (Auth + PostgREST) built on Node's global fetch.
 *
 * Daymark has no npm dependencies on purpose, so this module talks to the
 * Supabase REST API directly instead of pulling in @supabase/supabase-js.
 *
 * Two kinds of credentials are used:
 *   - the publishable/anon key, sent as the `apikey` header on every request
 *   - the signed-in user's access token, sent as the `Authorization` header so
 *     that Postgres RLS sees `auth.uid()` and the row-level policies apply
 */

const TIMEOUT_MS = Number(process.env.SUPABASE_TIMEOUT_MS) || 15_000;

function settings() {
  return {
    url: String(process.env.SUPABASE_URL || "").trim().replace(/\/+$/, ""),
    key: String(process.env.SUPABASE_ANON_KEY || "").trim()
  };
}

function configured() {
  const { url, key } = settings();
  return Boolean(url && key);
}

class SupabaseError extends Error {
  constructor(message, { status = 0, code = null, detail = null, cause = null } = {}) {
    super(message);
    this.name = "SupabaseError";
    this.status = status;
    this.code = code;
    this.detail = detail;
    if (cause) this.cause = cause;
  }
}

/** Turn raw GoTrue / PostgREST failures into something a learner can act on. */
function friendlyAuthMessage(raw, code) {
  const text = String(raw || "").toLowerCase();
  if (code === "email_not_confirmed" || text.includes("email not confirmed")) {
    return "This email has not been confirmed yet. Check your inbox for the confirmation link.";
  }
  if (code === "invalid_credentials" || text.includes("invalid login credentials")) {
    return "That email and password do not match an account.";
  }
  if (code === "user_already_exists" || text.includes("already registered")) {
    return "An account with that email already exists. Try logging in instead.";
  }
  if (code === "weak_password" || text.includes("password should be")) {
    return "That password is too weak. Use at least 8 characters.";
  }
  if (code === "signup_disabled" || text.includes("signups not allowed")) {
    return "New sign-ups are disabled for this project.";
  }
  if (code === "over_email_send_rate_limit" || text.includes("rate limit")) {
    return "Too many emails sent recently. Please wait a few minutes and try again.";
  }
  if (code === "email_address_invalid" || text.includes("is invalid")) {
    return "Please enter a valid email address.";
  }
  return raw || "Supabase rejected that request.";
}

/** Explain the two SQL-side problems that block a fresh project. */
function friendlyDataMessage(status, payload) {
  const code = payload?.code;
  const message = payload?.message || "";
  if (status === 404 || code === "PGRST205" || /could not find the table/i.test(message)) {
    return {
      message:
        "The public.daymark_user_data table is missing in Supabase. Run the SQL from SUPABASE_SETUP.md in the Supabase SQL Editor.",
      code: "DAYMARK_TABLE_MISSING"
    };
  }
  if (code === "42501" || /permission denied/i.test(message)) {
    return {
      message:
        "Supabase refused access to public.daymark_user_data (missing table privileges). Run the GRANT statement from SUPABASE_SETUP.md in the Supabase SQL Editor.",
      code: "DAYMARK_TABLE_FORBIDDEN"
    };
  }
  if (code === "42P01") {
    return {
      message:
        "The public.daymark_user_data table does not exist in Supabase. Run the SQL from SUPABASE_SETUP.md first.",
      code: "DAYMARK_TABLE_MISSING"
    };
  }
  return { message: message || "Supabase request failed.", code: code || "SUPABASE_ERROR" };
}

async function rawRequest(path, { method = "GET", body, token, key, headers = {}, search } = {}) {
  const { url, key: anonKey } = settings();
  if (!url || !anonKey) {
    throw new SupabaseError("Supabase is not configured on the server.", {
      code: "SUPABASE_NOT_CONFIGURED"
    });
  }
  const target = new URL(`${url}${path}`);
  if (search) {
    for (const [name, value] of Object.entries(search)) {
      if (value !== undefined && value !== null) target.searchParams.set(name, value);
    }
  }
  let response;
  try {
    response = await fetch(target, {
      method,
      headers: {
        apikey: key || anonKey,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (error) {
    throw new SupabaseError(
      "We could not reach Supabase. Check the connection and the SUPABASE_URL setting.",
      { code: "SUPABASE_UNREACHABLE", cause: error }
    );
  }

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const raw = payload?.msg || payload?.message || payload?.error_description || payload?.error || text;
    throw new SupabaseError(raw || `Supabase returned ${response.status}.`, {
      status: response.status,
      code: payload?.error_code || payload?.code || null,
      detail: payload
    });
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Auth (GoTrue)
// ---------------------------------------------------------------------------

function normalizeSession(payload, { passwordEmail } = {}) {
  const session = payload?.session || (payload?.access_token ? payload : null);
  const user = payload?.user || (payload?.id ? payload : null);
  return {
    user: user
      ? {
          id: user.id,
          email: user.email || passwordEmail || null,
          name:
            user.user_metadata?.name ||
            String(user.email || passwordEmail || "").split("@")[0] ||
            "Learner",
          level: user.user_metadata?.level || "6-7",
          metadata: user.user_metadata || {},
          emailConfirmedAt: user.email_confirmed_at || null
        }
      : null,
    session: session
      ? {
          accessToken: session.access_token,
          refreshToken: session.refresh_token,
          expiresAt: session.expires_at
            ? Number(session.expires_at) * 1000
            : Date.now() + Number(session.expires_in || 3600) * 1000
        }
      : null
  };
}

async function signUp({ email, password, name, level, emailRedirectTo }) {
  let payload;
  try {
    payload = await rawRequest("/auth/v1/signup", {
      method: "POST",
      body: {
        email,
        password,
        data: { name, level },
        ...(emailRedirectTo ? { email_redirect_to: emailRedirectTo } : {})
      }
    });
  } catch (error) {
    throw new SupabaseError(friendlyAuthMessage(error.message, error.code), {
      status: error.status,
      code: error.code,
      detail: error.detail
    });
  }
  const result = normalizeSession(payload, { passwordEmail: email });
  // With "Confirm email" enabled GoTrue returns the user but no session.
  return { ...result, needsConfirmation: !result.session };
}

async function signIn({ email, password }) {
  let payload;
  try {
    payload = await rawRequest("/auth/v1/token", {
      method: "POST",
      search: { grant_type: "password" },
      body: { email, password }
    });
  } catch (error) {
    throw new SupabaseError(friendlyAuthMessage(error.message, error.code), {
      status: error.status === 401 ? 401 : error.status,
      code: error.code,
      detail: error.detail
    });
  }
  const result = normalizeSession(payload, { passwordEmail: email });
  if (!result.session) {
    throw new SupabaseError("Supabase did not return a session. Try again in a moment.", {
      code: "SUPABASE_NO_SESSION"
    });
  }
  return result;
}

async function refresh(refreshToken) {
  let payload;
  try {
    payload = await rawRequest("/auth/v1/token", {
      method: "POST",
      search: { grant_type: "refresh_token" },
      body: { refresh_token: refreshToken }
    });
  } catch (error) {
    throw new SupabaseError("Your session expired. Please log in again.", {
      status: 401,
      code: "SESSION_EXPIRED",
      cause: error
    });
  }
  const result = normalizeSession(payload);
  if (!result.session) {
    throw new SupabaseError("Your session expired. Please log in again.", {
      status: 401,
      code: "SESSION_EXPIRED"
    });
  }
  return result;
}

async function getUser(accessToken) {
  const payload = await rawRequest("/auth/v1/user", { token: accessToken });
  return normalizeSession(payload).user;
}

async function updateUser(accessToken, data) {
  const payload = await rawRequest("/auth/v1/user", {
    method: "PUT",
    token: accessToken,
    body: { data }
  });
  return normalizeSession(payload).user;
}

// ---------------------------------------------------------------------------
// Data (PostgREST) — public.daymark_user_data
// ---------------------------------------------------------------------------

const TABLE = "daymark_user_data";

async function fetchDocuments(accessToken, userId) {
  let payload;
  try {
    payload = await rawRequest(`/rest/v1/${TABLE}`, {
      token: accessToken,
      search: {
        select: "data_key,payload,updated_at",
        user_id: `eq.${userId}`
      }
    });
  } catch (error) {
    const { message, code } = friendlyDataMessage(error.status, error.detail);
    throw new SupabaseError(message, { status: error.status, code });
  }
  if (!Array.isArray(payload)) return [];
  return payload.map((row) => ({
    key: row.data_key,
    payload: row.payload && typeof row.payload === "object" ? row.payload : {},
    updatedAt: row.updated_at || null
  }));
}

/**
 * Upsert one or more documents. A single batched request keeps the round-trip
 * count at one per sync, no matter how many modules changed.
 */
async function upsertDocuments(accessToken, userId, documents) {
  const rows = documents
    .filter((doc) => doc && doc.key)
    .map((doc) => ({
      user_id: userId,
      data_key: doc.key,
      payload: doc.payload ?? {},
      updated_at: new Date().toISOString()
    }));
  if (!rows.length) return { written: 0 };

  try {
    await rawRequest(`/rest/v1/${TABLE}`, {
      method: "POST",
      token: accessToken,
      search: { on_conflict: "user_id,data_key" },
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: rows
    });
  } catch (error) {
    const { message, code } = friendlyDataMessage(error.status, error.detail);
    throw new SupabaseError(message, { status: error.status, code });
  }
  return { written: rows.length };
}

/**
 * Fetch every row whose data_key starts with a prefix.
 *
 * Used by the feedback inbox: RLS decides what comes back, so a normal user
 * only sees their own submissions while the admin sees everybody's.
 */
async function fetchDocumentsByPrefix(accessToken, prefix) {
  let payload;
  try {
    payload = await rawRequest(`/rest/v1/${TABLE}`, {
      token: accessToken,
      search: {
        select: "data_key,payload,updated_at,user_id",
        data_key: `like.${prefix}*`,
        order: "updated_at.desc"
      }
    });
  } catch (error) {
    const { message, code } = friendlyDataMessage(error.status, error.detail);
    throw new SupabaseError(message, { status: error.status, code });
  }
  if (!Array.isArray(payload)) return [];
  return payload.map((row) => ({
    key: row.data_key,
    userId: row.user_id,
    payload: row.payload && typeof row.payload === "object" ? row.payload : {},
    updatedAt: row.updated_at || null
  }));
}

/** Delete one document by key (admin cleanup, feedback retraction). */
async function deleteDocument(accessToken, userId, key) {
  try {
    await rawRequest(`/rest/v1/${TABLE}`, {
      method: "DELETE",
      token: accessToken,
      search: { user_id: `eq.${userId}`, data_key: `eq.${key}` }
    });
  } catch (error) {
    const { message, code } = friendlyDataMessage(error.status, error.detail);
    throw new SupabaseError(message, { status: error.status, code });
  }
  return { deleted: true };
}

module.exports = {
  SupabaseError,
  configured,
  settings,
  signUp,
  signIn,
  refresh,
  getUser,
  updateUser,
  fetchDocuments,
  fetchDocumentsByPrefix,
  deleteDocument,
  upsertDocuments,
  TABLE
};
