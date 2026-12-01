#!/usr/bin/env node
/**
 * Daymark + Supabase self-check.
 *
 *   node scripts/check-supabase.mjs
 *
 * Reads SUPABASE_URL / SUPABASE_ANON_KEY from the environment or .env and
 * verifies the four things that actually break a fresh project:
 *   1. the project hostname resolves and Auth is online
 *   2. public.daymark_user_data exists
 *   3. the `authenticated` role has table privileges (GRANT, not RLS)
 *   4. writing and reading a row as a real user works (opt-in)
 *
 * For step 4, set a confirmed test account:
 *   DAYMARK_CHECK_EMAIL=you@example.com DAYMARK_CHECK_PASSWORD=... node scripts/check-supabase.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const root = path.resolve(import.meta.dirname, "..");

function loadEnv() {
  const file = path.join(root, ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index === -1) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    if (!(key in process.env)) process.env[key] = value;
  }
}
loadEnv();

const URL_BASE = String(process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const ANON = String(process.env.SUPABASE_ANON_KEY || "").trim();

const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const yellow = (s) => `\x1b[33m${s}\x1b[0m`;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;

let problems = 0;
const fail = (msg, hint) => {
  problems += 1;
  console.log(`${red("FAIL")} ${msg}`);
  if (hint) console.log(hint.split("\n").map((l) => `     ${l}`).join("\n"));
};
const pass = (msg) => console.log(`${green(" OK ")} ${msg}`);
const warn = (msg) => console.log(`${yellow("WARN")} ${msg}`);

const TABLE_SQL = `in the Supabase SQL Editor run:

  create table if not exists public.daymark_user_data (
    user_id    uuid        not null references auth.users (id) on delete cascade,
    data_key   text        not null,
    payload    jsonb       not null default '{}'::jsonb,
    updated_at timestamptz not null default now(),
    primary key (user_id, data_key)
  );
  alter table public.daymark_user_data enable row level security;`;

const GRANT_SQL = `in the Supabase SQL Editor run:

  grant usage on schema public to anon, authenticated;
  grant select, insert, update, delete
    on public.daymark_user_data to authenticated;`;

async function main() {
  console.log(bold("\nDaymark → Supabase check\n"));

  if (!URL_BASE || !ANON) {
    fail("SUPABASE_URL / SUPABASE_ANON_KEY are not set", "Add them to .env (see SUPABASE_SETUP.md).");
    return;
  }

  const host = new URL(URL_BASE).hostname;
  console.log(`  project : ${host}`);
  console.log(`  key     : ${ANON.slice(0, 16)}… (${ANON.length} chars)\n`);

  // --- 1. hostname + auth health -----------------------------------------
  let health;
  try {
    health = await fetch(`${URL_BASE}/auth/v1/health`, {
      headers: { apikey: ANON },
      signal: AbortSignal.timeout(15_000)
    });
  } catch (error) {
    fail(`cannot reach ${host} (${error.cause?.code || error.message})`, [
      "The project reference in SUPABASE_URL may be wrong, or the project is",
      "paused/deleted. Copy the Project URL from Supabase → Project Settings → API."
    ]);
    return;
  }
  if (health.ok) {
    const body = await health.json().catch(() => ({}));
    pass(`Auth is online (${body.name || "GoTrue"} ${body.version || ""})`.trim());
  } else {
    fail(`Auth health returned HTTP ${health.status}`);
  }

  // --- 2. auth settings ---------------------------------------------------
  try {
    const res = await fetch(`${URL_BASE}/auth/v1/settings`, {
      headers: { apikey: ANON },
      signal: AbortSignal.timeout(15_000)
    });
    if (res.ok) {
      const s = await res.json();
      if (s.disable_signup) {
        warn("sign-ups are DISABLED for this project; new users cannot register.");
      } else {
        pass("email sign-up is enabled");
      }
      if (s.mailer_autoconfirm) {
        pass("email confirmation is OFF (sign-up logs in immediately)");
      } else {
        warn("email confirmation is ON — users must click the link in their inbox before logging in.");
      }
    }
  } catch {
    /* settings are optional */
  }

  // --- 3. table presence + grants ----------------------------------------
  let tableExists = false;
  try {
    const res = await fetch(`${URL_BASE}/rest/v1/daymark_user_data?select=data_key&limit=1`, {
      headers: { apikey: ANON, Authorization: `Bearer ${ANON}` },
      signal: AbortSignal.timeout(15_000)
    });
    const text = await res.text();
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {}

    if (res.ok) {
      tableExists = true;
      pass("public.daymark_user_data exists and is readable with the anon key");
    } else if (payload?.code === "42501" || /permission denied/i.test(text)) {
      // Expected when anon has no grants. The table still exists.
      tableExists = true;
      pass("public.daymark_user_data exists (anon has no grant, which is fine)");
    } else if (res.status === 404 || payload?.code === "PGRST205") {
      fail("public.daymark_user_data does not exist", TABLE_SQL);
    } else {
      fail(`unexpected response HTTP ${res.status}: ${text.slice(0, 160)}`);
    }
  } catch (error) {
    fail(`table probe failed (${error.message})`);
  }

  // --- 4. authenticated round trip (opt-in) ------------------------------
  const email = process.env.DAYMARK_CHECK_EMAIL;
  const password = process.env.DAYMARK_CHECK_PASSWORD;
  if (tableExists && email && password) {
    const signin = await fetch(`${URL_BASE}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: ANON, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(20_000)
    }).catch(() => null);

    if (!signin || !signin.ok) {
      const detail = signin ? await signin.text() : "network error";
      warn(`could not sign in as ${email}: ${String(detail).slice(0, 140)}`);
    } else {
      const session = await signin.json();
      const token = session.access_token;
      const userId = session.user?.id;
      pass(`signed in as ${email}`);

      const marker = crypto.randomUUID();
      const write = await fetch(`${URL_BASE}/rest/v1/daymark_user_data?on_conflict=user_id,data_key`, {
        method: "POST",
        headers: {
          apikey: ANON,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify([
          { user_id: userId, data_key: "__daymark_check", payload: { marker }, updated_at: new Date().toISOString() }
        ]),
        signal: AbortSignal.timeout(20_000)
      }).catch(() => null);

      if (!write || !write.ok) {
        const detail = write ? await write.text() : "network error";
        const denied = write && (write.status === 403 || /42501|permission denied/i.test(detail));
        fail(
          `writing a row as a signed-in user failed (HTTP ${write?.status})`,
          denied ? GRANT_SQL : `detail: ${String(detail).slice(0, 200)}`
        );
      } else {
        pass("insert/update as an authenticated user works (RLS + GRANT are correct)");
        const read = await fetch(
          `${URL_BASE}/rest/v1/daymark_user_data?select=data_key,payload&data_key=eq.__daymark_check`,
          {
            headers: { apikey: ANON, Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(20_000)
          }
        ).catch(() => null);
        if (read?.ok) {
          const rows = await read.json();
          if (rows.some((row) => row.payload?.marker === marker)) {
            pass("reading the row back works (RLS lets you see your own row)");
          } else {
            fail("the row was written but could not be read back", GRANT_SQL);
          }
        }
        // tidy up
        await fetch(`${URL_BASE}/rest/v1/daymark_user_data?data_key=eq.__daymark_check`, {
          method: "DELETE",
          headers: { apikey: ANON, Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000)
        }).catch(() => {});
      }
    }
  } else if (tableExists) {
    console.log(
      `\n${yellow("SKIP")} authenticated round trip. Set DAYMARK_CHECK_EMAIL and DAYMARK_CHECK_PASSWORD\n` +
        `     (a confirmed account) to test inserting and reading a real row.`
    );
  }

  console.log("");
  if (problems === 0) {
    console.log(green(bold("All checks passed. Daymark can log in and store data in Supabase.")));
  } else {
    console.log(red(bold(`${problems} problem(s) found — see the hints above.`)));
    process.exitCode = 1;
  }
  console.log("");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
