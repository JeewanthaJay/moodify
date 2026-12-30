# Moodify — mood-based movie, TV and music discovery

A responsive mood-based movie and series discovery site with a matching YouTube music player, optional accounts, a synced watchlist and activity history. TMDB and YouTube credentials stay on the server and are never sent to the browser.

**Live demo:** https://moodify-wheat-xi.vercel.app — **Source:** https://github.com/JeewanthaJay/moodify

## Requirements
- **Node.js 22.5 or newer** (`engines.node` is `22.x`; local development uses the built-in `node:sqlite` module, so there is no native database package to compile)
- A TMDB API key (v3 auth)
- A Google API key with YouTube Data API v3 enabled (needed for music discovery)
- Optional for deployment: a Postgres connection string such as Neon's `DATABASE_URL` (the included Vercel setup provisions Neon automatically; see "Deploy on Vercel")

## Setup
1. Open this folder in VS Code.
2. In this folder, copy `.env.example` and rename the copy to `.env.local`.
3. Open `.env.local` and replace the placeholders with your keys:
   ```env
   TMDB_API_KEY=your_actual_tmdb_v3_api_key
   YOUTUBE_API_KEY=your_youtube_data_api_v3_key
   ```
4. Open a terminal in this folder and run:
   ```bash
   npm install
   npm start
   ```
5. Open `http://localhost:3000` in your browser. Do not use Live Server for this project; use the Express server.

Local development stores accounts, sessions, watchlists and history in SQLite at `data/moodify.db`, created automatically on first start. If `DATABASE_URL` (or `POSTGRES_URL`) is set, the same data is stored in Postgres instead and the tables are created automatically; the Vercel deployment uses Neon for this. Never share `.env.local`, the database file, or upload either to GitHub. Both are listed in `.gitignore`.

## Features
- **Brand identity**: a custom SVG logo (amber badge, play dial and teal mood dot) in the header, hero illustration, footer and favicon
- **Shareable mood links**: the current mood and tab are mirrored into the URL (`#mood=chill&type=movies`); "Share mood" copies the link and opening it restores the mood and tab
- **Where to watch**: the details dialog lists streaming, free, rent and buy providers for the configured region (`WATCH_REGION`, default India) with the region name shown next to the heading
- **Surprise me**: opens the details of a random title from the picks currently on screen; press `/` anywhere to jump to the search box
- **Data export**: "Export my data" in the profile dialog downloads a JSON copy of the account details, watchlist, mood check-ins and viewing history
- Mood-based movie and TV discovery using TMDB genres (Happy, Chill, Emotional, Hyped, Romantic, Bored)
- Fresh picks: the server samples multiple TMDB pages within the real result pool and mixes sort orders, filters low-vote titles, then deduplicates and shuffles
- Search movies and TV series
- Details modal with overview, rating, genres, cast, trailer link and similar titles
- **Accounts**: create an account with email and password, sign in and sign out from the header
- **Account controls**: from the profile dialog you can change your password (other devices are signed out) or permanently delete your account together with all its saved titles and history
- **Synced watchlist**: titles saved while signed in follow the account across devices (up to 500 titles per account). A guest list saved in the browser is merged into the account automatically on first sign in. Signing out clears the copy stored on that device.
- **Mood check-ins**: when signed in, choosing a mood (or pressing "Find my vibe" / changing the music mood) is recorded. Repeating the same mood within 15 minutes counts once.
- **Viewing history**: when signed in, opening a title's details modal records it for the account. Guests are not tracked. Signed-in detail responses are sent `Cache-Control: private, no-store` so reopening a title is always recorded.
- **History tab**: shows total mood check-ins, unique titles viewed, saved titles, the top mood, a mood breakdown, recent mood check-ins and recently viewed titles. History can be cleared without deleting the watchlist.
- Live mood-based music discovery through YouTube Data API v3 with an embedded YouTube player (previous / play-pause / next, filter, "New songs", mood buttons)
- Optional camera-based expression suggestion; camera frames are processed locally in the browser and never uploaded (estimates can be wrong and are not a reliable measure of mood). The expression library is downloaded from jsDelivr only when you enable the camera; the YouTube player script loads only when you open the Music tab.
- Responsive desktop/mobile layout with keyboard-accessible controls (focus is trapped inside open dialogs and the page behind them is made inert)

## Accounts and privacy
- Passwords are hashed with Node's built-in `scrypt` and a random per-user salt; plaintext passwords are never stored or returned by the API.
- Sessions use a random 256-bit token in an `HttpOnly`, `SameSite=Lax` cookie. The database stores only a SHA-256 hash of the token. The cookie gets the `Secure` flag when `NODE_ENV=production`, so serve the site over HTTPS in production.
- Sessions last 30 days. Signing in again creates a separate session; signing out ends the current session only.
- **Change password** (profile dialog → Change password) requires the current password, hashes the new one and ends every existing session, then issues a fresh cookie for the current device. Other devices are signed out.
- **Delete account** (profile dialog → Delete account) requires the current password and permanently removes the account; the database foreign-key cascade deletes its sessions, saved titles, mood check-ins and viewing history, and the email can be registered again afterwards.
- Stored account data: name, email, password hash, created date, session records, saved titles, mood check-ins and viewed titles (including a view counter). "Export my data" in the profile dialog downloads all of it as JSON (never the password hash); deleting the account removes it.
- Still not included: email verification and password reset by email. Publish a privacy policy that describes what is stored before a public launch.
- Guest saves use `localStorage` on the device only. Signing out removes the local saved list and local session state.

## Recommendations and music discovery
- "More picks" requests another mix for the same mood. The server reads TMDB's `total_pages` first so it never requests empty pages, and the browser avoids repeating titles already shown during this page session where possible.
- Music is discovered live through the YouTube Data API from the Express server, never directly from the browser.
- The music route asks YouTube for embeddable, syndicated videos in the Music category, using Sri Lanka as the region hint. YouTube may still restrict an individual video, remove it, or show ads.
- YouTube Search API calls consume quota (normally 100 quota units per search request). This project limits music searches to 15 requests per 15 minutes per client, caches repeated searches for 3 minutes, and stops upstream calls after a daily search budget (default 90 searches, about 9,000 quota units) so music can never exhaust the whole 10,000-unit daily project quota. Movie and TV features keep working when the budget is reached.
- Moodify does not host music files. Playback is subject to YouTube's policies, ads, account/region restrictions and availability.

## Configure YouTube music discovery
1. Open [Google Cloud Console – YouTube Data API v3](https://console.cloud.google.com/apis/library/youtube.googleapis.com) and enable **YouTube Data API v3** for a Google Cloud project.
2. Open [Google Cloud Console – Credentials](https://console.cloud.google.com/apis/credentials) and create an API key.
3. Under API restrictions, restrict the key to **YouTube Data API v3**. Keep the key on the server; never put it in frontend code.
4. Add it to `.env.local`:
   ```env
   YOUTUBE_API_KEY=your_youtube_data_api_v3_key
   ```
5. Restart the server with `npm start`, then open `http://localhost:3000/api/health`. It should show `youtubeKeyConfigured: true` without revealing the key.

If you do not configure the YouTube key, movie and TV features continue to work, but the music player shows a setup message.

## Environment variables
| Variable | Required | Purpose |
| --- | --- | --- |
| `TMDB_API_KEY` | Yes | TMDB v3 API key |
| `YOUTUBE_API_KEY` | For music | YouTube Data API v3 key |
| `DATABASE_URL` | For cloud persistence | Postgres connection string (Neon pooler URL works). When set, accounts, sessions, watchlists and history are stored in Postgres over HTTP via `@neondatabase/serverless`; `POSTGRES_URL` is accepted as a fallback. Unset locally, the app uses SQLite. |
| `DATABASE_PATH` | No | SQLite file path used when `DATABASE_URL` is unset. Default `data/moodify.db`; use `:memory:` for throwaway tests. |
| `TRUST_PROXY` | Hosting only | Set to `1` (number of reverse-proxy hops) on Render, Railway, Heroku, Nginx, etc. so rate limiting sees real client IPs. Leave unset locally. |
| `YOUTUBE_DAILY_SEARCH_BUDGET` | No | Upstream YouTube searches allowed per Pacific-time day. Default `90`. Set to `0` to disable the local guard. |
| `WATCH_REGION` | No | Two-letter TMDB region code for "Where to watch" listings. Default `IN` because TMDB/JustWatch has no provider data for Sri Lanka (`LK`); set the audience's country, e.g. `US` or `GB`. The region name is shown in the UI. |
| `PORT` | No | Server port. Default `3000`. |
| `NODE_ENV` | No | Set to `production` when deployed (also marks the session cookie `Secure`). |

## API routes
- `GET /api/health` — key configuration flags and the active `database` backend (`sqlite` or `postgres`)
- `GET /api/recommendations?mood=chill&type=movie`
- `GET /api/search?q=interstellar&type=multi`
- `GET /api/details/:type/:id` — details, videos, recommendations and `watchProviders` for `WATCH_REGION`
- `GET /api/music?mood=chill`

Accounts and history (cookie session required for `/api/me/*`):
- `POST /api/auth/register` — `{ email, password, name? }`
- `POST /api/auth/login` — `{ email, password }`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `GET /api/me/watchlist`
- `PUT /api/me/watchlist/:type/:id` — save/update a title
- `DELETE /api/me/watchlist/:type/:id`
- `POST /api/me/watchlist/merge` — merge guest saves (max 200 items per request, 500 titles per account), returns the full watchlist
- `POST /api/me/history/mood` — `{ mood }`
- `GET /api/me/history?limit=30` — moods, mood summary, views and stats
- `DELETE /api/me/history` — clear mood check-ins and views; keeps the watchlist
- `GET /api/me/export` — JSON copy of the account, watchlist, mood check-ins and view history (no password hash)
- `POST /api/me/password` — `{ currentPassword, newPassword }`; changes the password, ends other sessions and issues a fresh session cookie
- `DELETE /api/me` — `{ password }`; permanently deletes the account and all stored data

Unknown `/api/*` routes return a JSON 404. State-changing `/api` requests that the browser labels `Sec-Fetch-Site: cross-site` are rejected with 403.

## Project structure
```
server.js             Express server, security headers, API routes
auth.js               Password hashing, session cookies and auth middleware
db.js                 Storage layer: Postgres (Neon over HTTP) when DATABASE_URL is set, otherwise local SQLite (users, sessions, watchlist, history)
public/index.html     Page markup (no inline scripts, styles or event handlers)
public/styles.css     All styling
public/app.js         All browser-side behaviour
public/favicon.svg    Site icon
tests/server.test.js  API, CSP and security-header tests
tests/accounts.test.js Account, password, deletion, watchlist and history tests
api/index.js          Vercel serverless entry point (exports the Express app)
vercel.json           Vercel build/route config (all traffic goes through Express, functions run in sin1)
data/moodify.db       Auto-created local SQLite database (git-ignored)
.env.example          Environment variable template
```

## Deploy on Vercel
The repo is linked to the Vercel project `jeewanthajays-projects/moodify`; pushes to `main` deploy to production and the CLI can deploy manually:

```bash
npx vercel --prod
```

- `vercel.json` bundles `public/**` with the `api/index.js` function and routes every request through the Express app, so the Helmet headers and the strict CSP also apply to the HTML page served on Vercel. Functions are pinned to the `sin1` (Singapore) region, next to the database.
- **Database: Neon Postgres (free plan), integrated through Vercel Marketplace.** The resource `moodify-db` (Neon Free, region `sin1`) is connected to the project for production, preview and development, and Vercel injects `DATABASE_URL` (plus `POSTGRES_URL`, `PGHOST`, etc.) automatically. `db.js` detects `DATABASE_URL`, stores every account/session/watchlist/history row in Postgres over HTTP (`@neondatabase/serverless`) and creates the tables on first use, so data now survives cold starts and is shared by all function instances.
- **Local development stays on SQLite:** without `DATABASE_URL`, `db.js` keeps using `data/moodify.db` and the test suite runs offline against `:memory:`. To point a local server at Neon instead, run `npx vercel env pull .env.neon` and copy its `DATABASE_URL` line into `.env.local` (delete the rest of that pulled file and never commit it).
- Other production environment variables: `TMDB_API_KEY`, `YOUTUBE_API_KEY`, `TRUST_PROXY=1`, `WATCH_REGION=IN`. (`DATABASE_PATH` is no longer needed on Vercel.)
- Neon Free auto-suspends the compute after a few minutes idle; the first database request after that takes roughly an extra second to wake it. Its free plan (0.5 GB storage, monthly compute hours) is far more than this app needs; check the Neon pricing page for current limits.
- Rate limits, the YouTube search cache and the daily search budget are still in-memory per function instance, so on serverless they reset on cold starts and are not shared between instances. Only the database is shared.

## Security notes
- **Content Security Policy** is enabled through Helmet. `default-src` is `'self'`; scripts and frames are allowed only from YouTube and jsDelivr for the face-expression library/weights; styles are `'self'` only. Inline scripts, inline style attributes and inline event handlers are not allowed.
- **No inline handlers:** images that fail to load are handled by a capture-phase `error` listener in `public/app.js`, and the details hero backdrop is applied through the CSSOM. History progress bars use native `<progress>` elements.
- **Pinned model, loaded on demand:** the optional face-expression library and weights are pinned to version `0.22.2` on jsDelivr instead of a moving `master` branch, and the script is only requested when the camera tool is enabled.
- **Account security:** `scrypt` password hashes with per-user salts, constant-time password comparison, hashed session tokens, `HttpOnly`/`SameSite=Lax` cookies, generic login errors and validation on every account/history payload. Registration and login have their own 20-attempts / 15-minutes limiter; password change and account deletion require the current password and share a 30-attempts / 15-minutes limiter.
- **Rate limiting:** 300 requests / 15 minutes per client on `/api`, 15 music searches / 15 minutes per client on `/api/music`, 20 auth attempts / 15 minutes per client on register/login and 30 on password change / account deletion. Limiter state, the YouTube search cache and the daily search counter live in memory, so they are per server instance; use a shared store (e.g. a Redis-backed rate-limit store) before running multiple instances behind a load balancer.
- **CSRF and caching:** session cookies are `SameSite=Lax`, and state-changing `/api` requests from a cross-site browser context (`Sec-Fetch-Site: cross-site`) are rejected. API responses for `/api/auth*` and `/api/me*` are `Cache-Control: no-store`; signed-in detail responses are `private, no-store`.
- **Graceful shutdown:** `SIGINT`/`SIGTERM` stop accepting connections, close the local SQLite handle (checkpointing WAL changes) and exit.
- **Body and input limits:** JSON bodies are capped at 32kb; text fields, poster paths, ids, history limits, merge batch sizes and watchlist size are validated and bounded server-side. Non-string credentials are rejected rather than coerced.
- **Timeouts:** TMDB and YouTube calls time out after 10 seconds.
- **Headers:** Helmet adds the standard hardening headers and removes `X-Powered-By`.
- **Local-only media:** camera feeds never leave the browser; the opt-in tools are off by default.
- **Storage:** with `DATABASE_URL` set, queries are sent to Postgres over HTTPS by `@neondatabase/serverless` (no database password ever reaches the browser) and every query carries a 12-second timeout. Without it, local SQLite via `node:sqlite` is used; that module is still marked experimental in Node 22, so the start scripts pass `--disable-warning=ExperimentalWarning` to keep logs clean, and the file uses WAL mode and a busy timeout. Keep `data/` on a persistent disk and back it up, and run a single app instance against one SQLite file. On Postgres, table creation is idempotent (`CREATE TABLE IF NOT EXISTS`) and runs once per function instance.

## Tests
```bash
npm test
```
The 27 tests run fully offline against an in-memory database with mocked TMDB/YouTube responses. They cover API validation, recommendation sampling and deduplication, page clamping, music caching and quota handling, CSP headers, no inline script/style handlers, registration/login/logout, session invalidation, password change with other-session sign-out, account deletion with full data cleanup, account export, watchlist isolation and caps, guest-list merge, mood check-in deduplication, view history recording and cache headers, region watch-provider mapping, cross-site request blocking, and clearing history without losing saved titles.

## Notes
- This product uses the TMDB API but is not endorsed or certified by TMDB. Streaming availability data in the details dialog ("Where to watch") is provided by JustWatch through TMDB and can change at any time.
- Review TMDB's current attribution, API usage and commercial licensing terms, and YouTube API Services Terms of Service, before a public/commercial launch.
- This is a launch-preparation starter, not a complete security audit. Before a public launch, also add a privacy policy, cookie/consent notice if you add analytics, email verification and password reset, and test camera permissions over HTTPS. If you run more than one server instance, move rate limiting and the music cache to a shared store (e.g. Redis); the database already supports multiple instances through Postgres.

## Public hosting checklist
1. Choose a Node.js 22.x host that supports Express apps. **Either** set `DATABASE_URL` to a hosted Postgres database (Neon's free plan works; on Vercel it is provisioned through the Marketplace integration) **or** use a host with a persistent disk and keep SQLite via `DATABASE_PATH`. Serverless filesystems such as Vercel's `/tmp` are ephemeral, so the SQLite fallback there loses data on cold starts; Postgres is the durable option. See "Deploy on Vercel" above for the setup already used there.
2. Deploy the project folder/repository and use `npm install` during build and `npm start` to run it.
3. In the host's Environment Variables settings, add `TMDB_API_KEY`, `YOUTUBE_API_KEY`, `NODE_ENV=production`, and `TRUST_PROXY=1` (if behind one proxy hop); add `DATABASE_URL` for Postgres. Do not upload `.env.local` or expose any key in frontend JavaScript.
4. Make sure HTTPS is enabled; production session cookies are `Secure`.
5. Open `/api/health` on the deployed domain; it should return `ok: true`, `tmdbKeyConfigured: true`, `youtubeKeyConfigured: true` and `database: "postgres"` (or `"sqlite"` on a disk-backed host) without revealing any secrets.
6. Back up the Postgres database (Neon keeps automatic backups/branches on paid plans; use `pg_dump` for your own copies) or the SQLite file, and decide a retention/deletion policy for accounts and history. Run a single instance against a SQLite file.
7. Test registration, sign-in/out, password change, account deletion, watchlist sync, history recording, search, details, recommendations and the music player on mobile and desktop.
8. Before public/commercial launch, review TMDB and YouTube terms as noted above.
