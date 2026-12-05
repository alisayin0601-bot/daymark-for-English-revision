# Daymark

A straightforward IELTS practice app: reading, writing, speaking, grammar, listening, a Mistake Book and spaced vocabulary review.

Daymark runs as a single Node.js server with a vanilla JavaScript front end. Accounts and learning data live in **Supabase** (Postgres + Auth), with a local SQLite file used only as a working copy. There is no build step and no runtime dependency to install.

## Start

Local use:

Requires **Node.js 24 or newer**.

On Windows, double-click **Start Daymark.cmd**. It starts the server and opens the app.

Or from a terminal:

```bash
node server.js
```

Then open <http://127.0.0.1:4173>.

Stop the server with `Ctrl+C`.

## What is included

- **Accounts:** email and password sign-up with password confirmation, login, logout and private per-user data, handled by **Supabase Auth**. `name` and `level` are stored in `user_metadata`. New accounts start with no streak, submissions, mistakes or saved words. Logins survive a server restart or a wiped disk.
- **Reading:** a daily passage at your chosen band, tap-to-look-up dictionary, save-to-vocabulary, comprehension checks, a passage library and optional generated passages. You can also keep up to **3 reading books with 30 articles each**, create plain-text articles (or save daily passages), tap words for definitions and listen to the text.
- **Writing:** Task 1 and Task 2 practice, a paragraph or full-response mode, local draft saving, history and criterion-based feedback.
- **Speaking:** short and long turns, browser speech recognition where available, an editable transcript, history and feedback based on the transcript.
- **Grammar:** ten topics with short lessons, example pairs and four-question checks.
- **Listening:** browser-read talks, play/pause/replay, speed controls, comprehension questions and revealed transcripts.
- **Mistake Book:** wrong reading, grammar and listening answers, plus flagged writing and speaking phrases. Mistakes are grouped, filterable and can be retested. When memory is enabled, a mistake leaves the book only after its full review cycle.
- **Word books:** up to **5 books with 1,000 words each**, including one deletable 500-word built-in IELTS book for each band (5–6, 6–7, 7–8+). Add words one at a time, paste multiple lines, or import a CSV-style list. Normal study shows Chinese meaning, an English example and audio, then a four-choice Chinese meaning quiz. Optional spelling practice can be **Chinese → English**, **audio → English**, or both.
- **Today:** a custom daily task list linked to activity types, automatic completion only after the matching activity, 10 points per first completion, a daily target, and a 7-day continuous bar chart whose bars can pass the target line.
- **Memory plans:** long-term (day 1/3/7/14/30), short-term (20 minutes/1 hour/9 hours), or mixed. A strip at the top of the word books opens the explanation and chart. Words and mistakes can be switched on or off independently. Changing the curve restarts active reminders.
- **Word study:** a full-page session with a hint/audio stage, four-choice meaning quiz that sends wrong words back to the end of the queue, and an optional spelling stage (Chinese-to-English, audio-to-English, or both).
- **Reading home:** any saved article can replace the Reading page article; word lookup plays the clicked word and supports article read-aloud.
- **Themes & language:** six coordinated palettes (including pure white + red and pure white + purple) plus an English/Chinese switch for the new books, main shell, login and settings. The default is Stone + Blue.
- **Dashboard:** a custom daily task plan with a daily target and points, a 7-day streak bar chart that can pass the goal line, plus due vocabulary and open mistakes.

## Make it public

See [Public URL.md](Public%20URL.md) for tunnels, Render, a VPS with HTTPS, and Docker. The short version: Daymark is a Node server, so it needs a host that runs Node (not GitHub Pages). Put secrets in the host's environment variables, never in the repository.

Because accounts and data now live in Supabase, a host with an **ephemeral disk is fine** — a restart no longer loses anything, and you do not need a paid disk add-on. Set these in the host's environment:

```ini
SUPABASE_URL=https://your-project-ref.supabase.co
SUPABASE_ANON_KEY=sb_publishable_...
DAYMARK_SESSION_SECRET=<a long random string>
HOST=0.0.0.0
```

`DAYMARK_SESSION_SECRET` keeps logins valid across redeploys. Health check path: `/api/status`.

## Cross-device sync (Supabase)

Full setup, SQL and troubleshooting: **[SUPABASE_SETUP.md](SUPABASE_SETUP.md)**. Short version:

1. Run the SQL in `SUPABASE_SETUP.md` §1 in the Supabase SQL Editor (creates
   `public.daymark_user_data`, enables RLS with `auth.uid() = user_id`, and grants
   table privileges to `authenticated`).
2. Put the project URL and publishable key in `.env`:

   ```ini
   SUPABASE_URL=https://your-project-ref.supabase.co
   SUPABASE_ANON_KEY=sb_publishable_...
   ```

3. `node server.js`, then check:

   ```bash
   node scripts/check-supabase.mjs
   ```

Everything except `GET /api/writing/evaluate`-style AI calls is unaffected: the
`/api/*` surface the front end already uses is unchanged. On each request the
server mirrors the signed-in user's modules to/from `daymark_user_data`, so the
same data appears on a laptop and a phone. The AI provider configuration is
untouched and still optional.

Two Supabase settings matter:

- **Confirm email** (`Authentication → Sign In / Providers → Email`). If it is on,
  a new user must click the link in their inbox before their first login; Daymark
  shows a "confirm your email" panel instead of failing. Turn it off for a
  smoother personal workflow.
- **Table privileges.** RLS decides *which rows* a user may touch; `GRANT`
  decides *whether the table is reachable at all*. Without
  `grant ... to authenticated` every request fails with
  `42501 permission denied`.

## AI is optional

Daymark supports an optional AI provider. The default is **Qwen** through Alibaba Cloud Model Studio / DashScope (OpenAI-compatible). DeepSeek, any OpenAI-compatible API, and Gemini are also supported. Keys are server-side only and never sent to the browser or committed to the repository.

Without a key:

- reading, grammar and listening use built-in content;
- generated reading/listening requests fall back to built-in material;
- writing and speaking feedback uses a transparent rule-based estimate. The interface labels this as a **practice estimate, not an AI assessment**.

With a key, writing and speaking feedback and fresh reading/listening passages are requested from the configured provider. Defaults: `qwen-plus` for Qwen, `deepseek-chat` for DeepSeek, `gemini-2.5-flash` for Gemini, `gpt-4.1-mini` for OpenAI-compatible endpoints.

### Enabling an AI provider

Recommended for mainland China:

1. Create a Qwen API key in Alibaba Cloud Model Studio: <https://bailian.console.aliyun.com/>.
2. Copy `.env.example` to `.env` (never commit the real `.env`; it is already in `.gitignore`).
3. Set `AI_PROVIDER=qwen` and `QWEN_API_KEY=your-key`.
4. Restart `node server.js`.

OpenRouter can also proxy Qwen with one key:

```ini
AI_PROVIDER=openrouter
OPENROUTER_API_KEY=your-key
OPENROUTER_MODEL=qwen/qwen3.8-flash
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
```

DeepSeek, Gemini and other OpenAI-compatible examples are included in `.env.example`. On a deployed server, use the host's environment-variable settings instead of committing secrets. If you deploy only static GitHub Pages, do not put a Qwen key in the frontend: a static site cannot hide it. Run the Node server, a VPS/Render service, or a small serverless proxy instead.

Useful environment values:

```ini
PORT=4173
HOST=127.0.0.1
APP_TIMEZONE=Asia/Shanghai

AI_PROVIDER=qwen
QWEN_API_KEY=
QWEN_MODEL=qwen-plus
QWEN_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1

AI_REQUESTS_PER_HOUR=24
AI_DAILY_LIMIT=150
```

The AI request limits are conservative spend guards. When a limit is reached, Daymark falls back to built-in content or a rule-based estimate rather than failing the page.

## Data

Supabase is the source of truth. Each user has one row per module in
`public.daymark_user_data`, keyed `(user_id, data_key)` with a `jsonb` payload:

| `data_key` | Contents |
|---|---|
| `profile` | name, target band, streak, points, daily goal, active reading article |
| `memory` | memory curve preference (long / short / mixed, words and mistakes toggles) |
| `vocabulary` | custom word books, words, review history |
| `reading` | reading books, articles, daily passages, attempts |
| `writing` | writing submissions and feedback |
| `speaking` | speaking submissions and feedback |
| `mistakes` | the Mistake Book |
| `grammar` | grammar practice history |
| `listening` | listening exercises and attempts |
| `today` | daily tasks and awarded points |
| `activity` | activity events behind streaks and weekly charts |

Request flow: the server pulls that user's documents from Supabase before a page
reads data (cached for 30 s), serves the request from a local SQLite working copy,
then pushes any changed modules back in one batched upsert about 250 ms later.
Only documents whose content actually changed are uploaded. Primary keys are not
trusted across devices: rows are re-inserted with fresh ids on import and every
foreign key is remapped.

The local working copy is created automatically at:

```text
data/daymark.db
```

Set `DAYMARK_DB_PATH` to use a different file. It uses WAL mode. Because the real
data is in Supabase, losing this file only costs one extra pull — it is a cache,
not the archive. To start from a blank slate, delete `data/daymark.db` (plus
`-wal`/`-shm`) and clear the user's rows in Supabase.

Sessions are an HttpOnly, SameSite=Lax cookie signed with HMAC-SHA256 that carries
the Supabase refresh token, so nothing about the session is stored in SQLite and a
restart does not log anyone out. In production set `DAYMARK_SESSION_SECRET` to a
long random value; otherwise a key is generated into `data/.session-key` and will
be lost on an ephemeral disk (users then just need to log in again).

Passwords are never seen by Daymark: Supabase Auth owns them. All learner data is
scoped to the signed-in account by RLS. There are no public profiles or leaderboards.

Speaking audio is not uploaded or stored. Only the transcript is saved. Word lookups use the free Dictionary API and are cached locally (`dictionary_cache` is global, not per user, and is not synced).

## Themes

Themes are CSS variable palettes applied with a `data-theme` attribute:

- `stone-blue` (default)
- `olive-cream`
- `slate-amber`
- `clay-paper`

The choice is stored in `localStorage` under `daymark-theme`. `public/js/theme-init.js` applies it before the stylesheet loads to avoid a flash of the wrong palette. Settings includes a live palette picker.

## Project layout

```text
server.js              HTTP server, static files, SPA fallback
server/api.js          API routes and request handling
server/supabase.js     Supabase Auth + PostgREST client (zero dependencies)
server/sync.js         document mirror between SQLite and daymark_user_data
server/ai.js           optional AI provider integration
server/content.js      built-in reading, writing, speaking, grammar and listening content
server/feedback.js     rule-based writing/speaking feedback
server/db.js           SQLite schema and working-copy connection
server/session.js      signed cookie sessions and Supabase token refresh
server/activity.js     streak, weekly summary and daily plan
server/dictionary.js   dictionary lookup and cache
server/http.js         request/response helpers
scripts/check-supabase.mjs  one-shot Supabase configuration check
public/index.html      app shell
public/styles.css      base component styles
public/theme.css       Daymark theme and layout overrides
public/js/app.js       client router and auth flow
public/js/views/       app pages, including the public home
public/js/theme.js     theme presets and persistence
public/js/i18n.js      English/Chinese UI language
server/builtin-words/  three 500-word band-level word books
server/books-api.js    word books, reading books and memory preferences
SUPABASE_SETUP.md      Supabase table SQL, RLS, deployment and troubleshooting
```

## Notes

- Scores and bands are practice estimates, not official IELTS results.
- Speech recognition works best in Chrome or Edge, and on `localhost` or HTTPS.
- The app is served from `127.0.0.1` by default and is not intended for public deployment without additional hardening, TLS and a reverse proxy.
- The UI is English-first.
