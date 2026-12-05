"use strict";

/**
 * Document sync between Daymark's local SQLite working store and the single
 * Supabase table `public.daymark_user_data` (user_id, data_key, payload jsonb).
 *
 * Why it works this way
 * ---------------------
 * Daymark's server logic is built around ~18 relational tables and 60+ routes.
 * Rewriting all of that against a key/value store would risk every screen, so
 * instead SQLite stays as the *working* store and this module mirrors each
 * module's rows into one JSON document per data_key.
 *
 *   pullUser()  Supabase -> SQLite   (runs on login / page bootstrap)
 *   pushUser()  SQLite   -> Supabase (runs shortly after every mutation)
 *
 * Because the remote copy is authoritative on pull, data survives a restart,
 * a wiped Render disk, or a different device.
 *
 * Primary keys are NOT trusted across devices: SQLite AUTOINCREMENT ids are
 * local. Rows are re-inserted with fresh ids on import and foreign keys are
 * remapped, so nothing depends on two databases agreeing on numeric ids.
 */

const crypto = require("node:crypto");
const dbModule = require("./db");
const supabase = require("./supabase");

const FORMAT = 1;

/** data_key -> tables that make up that module. */
const MODULE_TABLES = {
  vocabulary: ["word_books", "vocabulary", "vocab_reviews"],
  reading: ["reading_books", "passages", "reading_attempts", "reading_articles"],
  writing: ["writing_submissions"],
  speaking: ["speaking_submissions"],
  listening: ["listening_exercises", "listening_attempts"],
  mistakes: ["mistakes"],
  grammar: ["grammar_progress"],
  today: ["daily_task_days", "daily_tasks"],
  activity: ["activity_events"],
  // Added after the initial release; existing documents are unaffected.
  reminder: ["reminder_prefs"],
  grammar_custom: ["grammar_custom_topics", "grammar_custom_questions"]
};

/** Columns that hold JSON text in SQLite but real JSON in the Supabase payload. */
const JSON_COLUMNS = {
  passages: ["content_json"],
  reading_attempts: ["answers_json"],
  mistakes: ["options_json"],
  writing_submissions: ["feedback_json"],
  speaking_submissions: ["feedback_json"],
  listening_exercises: ["questions_json"],
  listening_attempts: ["answers_json"],
  grammar_custom_topics: ["examples_json"],
  grammar_custom_questions: ["options_json"]
};

/** child column -> parent table, used to remap ids on import. */
const FOREIGN_KEYS = {
  vocabulary: { book_id: "word_books" },
  vocab_reviews: { vocab_id: "vocabulary" },
  reading_articles: { book_id: "reading_books", source_reading_id: "passages" },
  reading_attempts: { passage_id: "passages" },
  listening_attempts: { exercise_id: "listening_exercises" },
  grammar_custom_questions: { topic_id: "grammar_custom_topics" }
};

/** Insert order: parents before children. */
const IMPORT_ORDER = [
  "word_books",
  "vocabulary",
  "vocab_reviews",
  "reading_books",
  "passages",
  "reading_attempts",
  "reading_articles",
  "listening_exercises",
  "listening_attempts",
  "writing_submissions",
  "speaking_submissions",
  "mistakes",
  "grammar_progress",
  "daily_task_days",
  "daily_tasks",
  "activity_events",
  "reminder_prefs",
  "grammar_custom_topics",
  "grammar_custom_questions"
];

const PROFILE_COLUMNS = [
  "name",
  "level",
  "streak_count",
  "last_active_date",
  "points",
  "daily_goal",
  "active_reading_article_id",
  "created_at"
];

const MEMORY_COLUMNS = ["memory_mode", "memory_words", "memory_mistakes"];

function db() {
  return dbModule.db;
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

const columnCache = new Map();

function columnsOf(table) {
  if (columnCache.has(table)) return columnCache.get(table);
  let list = [];
  try {
    list = db()
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => row.name);
  } catch {
    list = [];
  }
  columnCache.set(table, list);
  return list;
}

function hashDoc(doc) {
  return crypto.createHash("sha1").update(JSON.stringify(doc)).digest("hex");
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

// ---------------------------------------------------------------------------
// export: SQLite -> documents
// ---------------------------------------------------------------------------

function exportProfile(userId) {
  const row = db()
    .prepare(`SELECT ${PROFILE_COLUMNS.join(", ")} FROM users WHERE id = ?`)
    .get(userId);
  const memory = db()
    .prepare(`SELECT ${MEMORY_COLUMNS.join(", ")} FROM users WHERE id = ?`)
    .get(userId);
  return {
    profile: {
      format: FORMAT,
      profile: row ? { ...row } : {},
      memory: memory ? { ...memory } : {}
    }
  };
}

function exportModule(moduleKey, userId) {
  const tables = MODULE_TABLES[moduleKey] || [];
  const rows = {};
  for (const table of tables) {
    const jsonColumns = JSON_COLUMNS[table] || [];
    const records = db().prepare(`SELECT * FROM ${table} WHERE user_id = ?`).all(userId);
    rows[table] = records.map((record) => {
      const copy = { ...record };
      for (const column of jsonColumns) {
        if (typeof copy[column] === "string" && copy[column]) {
          try {
            copy[column] = JSON.parse(copy[column]);
          } catch {
            /* keep the raw string when it is not valid JSON */
          }
        }
      }
      return copy;
    });
  }
  return { format: FORMAT, tables: rows };
}

/** Build the full { data_key: payload } map for one user. */
function exportAll(userId) {
  const docs = {
    profile: exportProfile(userId).profile
  };
  for (const moduleKey of Object.keys(MODULE_TABLES)) {
    docs[moduleKey] = exportModule(moduleKey, userId);
  }
  return docs;
}

// ---------------------------------------------------------------------------
// import: documents -> SQLite
// ---------------------------------------------------------------------------

function insertRow(table, row) {
  const known = columnsOf(table);
  if (!known.length) return null;
  const jsonColumns = JSON_COLUMNS[table] || [];
  const record = {};
  for (const column of known) {
    if (column === "id") continue;
    if (!hasOwn(row, column)) continue;
    let value = row[column];
    if (jsonColumns.includes(column) && value && typeof value === "object") {
      value = JSON.stringify(value);
    }
    if (value === undefined) value = null;
    record[column] = value;
  }
  const names = Object.keys(record);
  if (!names.length) return null;
  try {
    const info = db()
      .prepare(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
      .run(...names.map((name) => record[name]));
    return Number(info.lastInsertRowid);
  } catch (error) {
    console.warn(`[sync] skipped a ${table} row:`, error?.message || error);
    return null;
  }
}

/** Insert the rows for one table, remapping foreign keys through idMaps. */
function importTable(table, rows, idMaps) {
  const map = new Map();
  if (!Array.isArray(rows) || !rows.length) {
    idMaps[table] = map;
    return 0;
  }
  const fkColumns = FOREIGN_KEYS[table] || {};
  let written = 0;

  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const row = { ...raw };
    let drop = false;

    for (const [column, parentTable] of Object.entries(fkColumns)) {
      if (row[column] === null || row[column] === undefined) continue;
      const parentMap = idMaps[parentTable];
      const mapped = parentMap?.get(Number(row[column]));
      if (mapped === undefined) {
        // Parent vanished; null it out when nullable, otherwise drop the row.
        if (isNullable(table, column)) row[column] = null;
        else drop = true;
      } else {
        row[column] = mapped;
      }
      if (drop) break;
    }
    if (drop) continue;

    const oldId = Number(raw.id);
    const newId = insertRow(table, row);
    if (newId) {
      written += 1;
      if (Number.isFinite(oldId)) map.set(oldId, newId);
    }
  }
  idMaps[table] = map;
  return written;
}

const notNullCache = new Map();

function isNullable(table, column) {
  const key = `${table}.${column}`;
  if (notNullCache.has(key)) return notNullCache.get(key);
  let nullable = true;
  try {
    const info = db()
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .find((row) => row.name === column);
    nullable = info ? Number(info.notnull) === 0 : true;
  } catch {
    nullable = true;
  }
  notNullCache.set(key, nullable);
  return nullable;
}

function applyProfile(userId, doc, idMaps) {
  if (!doc || typeof doc !== "object") return;
  const profile = doc.profile && typeof doc.profile === "object" ? doc.profile : {};
  const memory = doc.memory && typeof doc.memory === "object" ? doc.memory : {};
  const known = columnsOf("users");
  const sets = [];
  const values = [];

  for (const column of PROFILE_COLUMNS) {
    if (!hasOwn(profile, column)) continue;
    if (!known.includes(column)) continue;
    let value = profile[column];
    if (column === "active_reading_article_id") {
      const mapped = idMaps?.reading_articles?.get(Number(value));
      value = mapped ?? null;
    }
    sets.push(`${column} = ?`);
    values.push(value ?? null);
  }
  for (const column of MEMORY_COLUMNS) {
    if (!hasOwn(memory, column)) continue;
    sets.push(`${column} = ?`);
    values.push(memory[column] ?? null);
  }
  if (!sets.length) return;
  sets.push("updated_at = ?");
  values.push(Date.now());
  values.push(userId);
  db().prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(...values);
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

const lastHashes = new Map(); // localUserId -> Map<dataKey, hash>
const pendingPush = new Map(); // localUserId -> timeout handle
const pullState = new Map(); // localUserId -> { at, ok }

const PULL_FRESH_MS = 30_000;
const PULL_RETRY_MS = 10_000;

function needsPull(localUserId) {
  const state = pullState.get(localUserId);
  if (!state) return true;
  const ttl = state.ok ? PULL_FRESH_MS : PULL_RETRY_MS;
  return Date.now() - state.at > ttl;
}

/** True only after a successful pull: pushing before that could wipe remote data. */
function isSynced(localUserId) {
  return pullState.get(localUserId)?.ok === true;
}

function markPullResult(localUserId, ok) {
  pullState.set(localUserId, { at: Date.now(), ok });
}

/** True while a debounced push for this user is queued. */
function isPushPending(localUserId) {
  return pendingPush.has(localUserId);
}

/**
 * True when local rows differ from the last snapshot we sent or received.
 * Used to block a pull that would overwrite unsent local edits.
 */
function hasLocalChanges(localUserId) {
  if (!isSynced(localUserId)) return false;
  const previous = lastHashes.get(localUserId);
  if (!previous) return false;
  let docs;
  try {
    docs = exportAll(localUserId);
  } catch {
    return false;
  }
  for (const [key, payload] of Object.entries(docs)) {
    if (previous.get(key) !== hashDoc(payload)) return true;
  }
  return false;
}

/** Never let a snapshot import land on top of unsent local work. */
function isUnsettled(localUserId) {
  return isPushPending(localUserId) || hasLocalChanges(localUserId);
}

/**
 * Supabase -> SQLite.
 *
 * Only modules whose remote content actually differs from what we already have
 * are imported. Importing re-assigns primary keys, so skipping unchanged
 * modules is what keeps the ids a page is holding valid (this is the fix for
 * "this word is not found in this book" / "That reading book could not be
 * found" after the 30s pull window).
 */
async function pullUser(localUser, sb, { force = false } = {}) {
  if (!supabase.configured() || !sb?.accessToken || !sb?.userId) return { pulled: 0, modules: [] };
  // An unsettled local state must never be replaced by a remote snapshot.
  if (!force && isUnsettled(localUser.id)) {
    return { pulled: 0, modules: [], skipped: "pending-local-changes" };
  }

  const rows = await supabase.fetchDocuments(sb.accessToken, sb.userId);
  const remote = new Map();
  for (const row of rows) remote.set(row.key, row.payload && typeof row.payload === "object" ? row.payload : {});

  if (!remote.size) {
    markPullResult(localUser.id, true);
    return { pulled: 0, modules: [] };
  }

  // Short-circuit: keep only the modules that genuinely changed remotely.
  const known = lastHashes.get(localUser.id) || new Map();
  const changedKeys = [];
  for (const [key, payload] of remote) {
    if (known.get(key) !== hashDoc(payload)) changedKeys.push(key);
  }

  if (!changedKeys.length) {
    markPullResult(localUser.id, true);
    return { pulled: rows.length, modules: [], unchanged: true };
  }

  const droppedKeys = [...known.keys()].filter((key) => !remote.has(key));
  const modules = Object.keys(MODULE_TABLES).filter(
    (key) => changedKeys.includes(key) || droppedKeys.includes(key)
  );
  // The profile/memory document is applied directly to the users row.
  const profileChanged = changedKeys.includes("profile") || droppedKeys.includes("profile");

  if (!modules.length && !profileChanged) {
    markPullResult(localUser.id, true);
    return { pulled: rows.length, modules: [], unchanged: true };
  }

  const idMaps = {};

  db().exec("SAVEPOINT daymark_pull");
  try {
    // Replace only the modules that exist remotely, children first.
    for (const moduleKey of modules) {
      for (const table of [...MODULE_TABLES[moduleKey]].reverse()) {
        try {
          db().prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(localUser.id);
        } catch (error) {
          console.warn(`[sync] could not clear ${table}:`, error?.message || error);
        }
      }
    }

    // Re-insert parents before children so foreign keys can be remapped.
    for (const table of IMPORT_ORDER) {
      for (const moduleKey of modules) {
        if (!MODULE_TABLES[moduleKey].includes(table)) continue;
        importTable(table, remote.get(moduleKey)?.tables?.[table] || [], idMaps);
      }
    }

    if (profileChanged) applyProfile(localUser.id, remote.get("profile"), idMaps);
    db().exec("RELEASE daymark_pull");
  } catch (error) {
    try {
      db().exec("ROLLBACK TO daymark_pull");
      db().exec("RELEASE daymark_pull");
    } catch {
      /* ignore rollback problems */
    }
    throw error;
  }

  // Remember what the remote looked like so the next push only sends changes.
  const hashes = new Map();
  for (const [key, payload] of remote) hashes.set(key, hashDoc(payload));
  lastHashes.set(localUser.id, hashes);
  markPullResult(localUser.id, true);

  return { pulled: rows.length, modules: [...modules, ...(profileChanged ? ["profile"] : [])] };
}

/** SQLite -> Supabase, sending only documents whose content changed. */
async function pushUser(localUser, sb) {
  if (!supabase.configured() || !sb?.accessToken || !sb?.userId) return { written: 0, skipped: true };
  // Never upload before a successful pull: local rows may still be empty.
  if (!isSynced(localUser.id)) return { written: 0, skipped: "not-pulled" };

  const docs = exportAll(localUser.id);
  const previous = lastHashes.get(localUser.id) || new Map();
  const changed = [];
  const nextHashes = new Map();

  for (const [key, payload] of Object.entries(docs)) {
    const hash = hashDoc(payload);
    nextHashes.set(key, hash);
    if (previous.get(key) !== hash) changed.push({ key, payload });
  }

  if (!changed.length) return { written: 0, skipped: true };

  await supabase.upsertDocuments(sb.accessToken, sb.userId, changed);
  lastHashes.set(localUser.id, nextHashes);
  return { written: changed.length, keys: changed.map((doc) => doc.key) };
}

/** Debounced push used after mutations so the UI never waits on Supabase. */
function schedulePush(localUser, sb, delay = 250) {
  if (!supabase.configured() || !localUser || !sb?.accessToken) return;
  const existing = pendingPush.get(localUser.id);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    pendingPush.delete(localUser.id);
    pushUser(localUser, sb).catch((error) => {
      console.warn("[sync] push failed:", error?.message || error);
    });
  }, delay);
  timer.unref?.();
  pendingPush.set(localUser.id, timer);
}

/** Wait for a debounced push to finish (used before pull and on shutdown). */
async function flushPending(localUser, sb) {
  const timer = pendingPush.get(localUser.id);
  if (timer) {
    clearTimeout(timer);
    pendingPush.delete(localUser.id);
  }
  try {
    return await pushUser(localUser, sb);
  } catch (error) {
    console.warn("[sync] flush failed:", error?.message || error);
    return { written: 0, error };
  }
}

async function flushAll(sessions) {
  const results = [];
  for (const [localUserId, sb] of sessions) {
    const timer = pendingPush.get(localUserId);
    if (!timer && !lastHashes.has(localUserId)) continue;
    if (timer) clearTimeout(timer);
    pendingPush.delete(localUserId);
    try {
      const user = db().prepare("SELECT * FROM users WHERE id = ?").get(localUserId);
      if (user) results.push(await pushUser(user, sb));
    } catch (error) {
      console.warn("[sync] shutdown flush failed:", error?.message || error);
    }
  }
  return results;
}

function forgetUser(localUserId) {
  lastHashes.delete(localUserId);
  pullState.delete(localUserId);
  const timer = pendingPush.get(localUserId);
  if (timer) clearTimeout(timer);
  pendingPush.delete(localUserId);
}

module.exports = {
  FORMAT,
  MODULE_TABLES,
  exportAll,
  pullUser,
  pushUser,
  schedulePush,
  flushPending,
  flushAll,
  forgetUser,
  needsPull,
  isSynced,
  markPullResult,
  isPushPending,
  hasLocalChanges,
  isUnsettled
};
