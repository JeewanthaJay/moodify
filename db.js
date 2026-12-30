/* Storage for accounts, sessions, watchlists, mood check-ins and view history.
 *
 * Two interchangeable async backends:
 *  - Postgres (Neon over HTTP) when DATABASE_URL or POSTGRES_URL is set. This is what
 *    the Vercel deployment uses so data survives cold starts and is shared by every
 *    function instance. The Neon integration sets DATABASE_URL automatically.
 *  - Local SQLite via Node's built-in node:sqlite (Node 22.5+) otherwise. It needs no
 *    server or dependency, so local development and the offline tests keep working.
 *
 * Every exported function returns a Promise, whichever backend is active.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const nowIso = () => new Date().toISOString();

// Per-account cap so a single watchlist cannot grow without bound.
const MAX_WATCHLIST_ITEMS = 500;

// Repeated clicks on the same mood within 15 minutes are collapsed into one check-in.
const MOOD_DEDUPE_MS = 15 * 60 * 1000;

const databaseUrl = String(process.env.DATABASE_URL || process.env.POSTGRES_URL || "").trim();
const kind = databaseUrl ? "postgres" : "sqlite";

/* ---------- Shared SQL (written with ? placeholders for both backends) ---------- */

const SQL = {
  insertUser: "INSERT INTO users (email, name, password_hash, created_at) VALUES (?, ?, ?, ?) RETURNING id, email, name, created_at",
  selectUserById: "SELECT id, email, name, created_at FROM users WHERE id = ?",
  selectUserByEmail: "SELECT * FROM users WHERE lower(email) = lower(?)",
  selectUserAuthById: "SELECT * FROM users WHERE id = ?",
  updatePassword: "UPDATE users SET password_hash = ? WHERE id = ?",
  deleteUserSessions: "DELETE FROM sessions WHERE user_id = ?",
  deleteUser: "DELETE FROM users WHERE id = ?",

  deleteExpiredSessions: "DELETE FROM sessions WHERE expires_at <= ?",
  insertSession: "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
  selectSessionUser: `
    SELECT u.id, u.email, u.name, u.created_at
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `,
  deleteSession: "DELETE FROM sessions WHERE token_hash = ?",

  selectWatchlist: "SELECT * FROM watchlist WHERE user_id = ? ORDER BY saved_at DESC, tmdb_id DESC",
  upsertWatchlist: `
    INSERT INTO watchlist (user_id, media_type, tmdb_id, title, year, poster_path, overview, vote_average, saved_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, media_type, tmdb_id) DO UPDATE SET
      title = excluded.title,
      year = excluded.year,
      poster_path = excluded.poster_path,
      overview = excluded.overview,
      vote_average = excluded.vote_average,
      saved_at = excluded.saved_at
  `,
  // Inserts only while the account is under its watchlist cap; duplicates are ignored.
  insertWatchlistIfRoom: `
    INSERT INTO watchlist (user_id, media_type, tmdb_id, title, year, poster_path, overview, vote_average, saved_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM watchlist WHERE user_id = ?) < ?
    ON CONFLICT(user_id, media_type, tmdb_id) DO NOTHING
  `,
  selectWatchlistOne: "SELECT 1 AS present FROM watchlist WHERE user_id = ? AND media_type = ? AND tmdb_id = ?",
  deleteWatchlist: "DELETE FROM watchlist WHERE user_id = ? AND media_type = ? AND tmdb_id = ?",
  countWatchlist: "SELECT COUNT(*) AS n FROM watchlist WHERE user_id = ?",

  selectLatestMood: "SELECT mood, created_at FROM mood_history WHERE user_id = ? ORDER BY id DESC LIMIT 1",
  insertMood: "INSERT INTO mood_history (user_id, mood, created_at) VALUES (?, ?, ?)",
  selectMoodHistory: "SELECT mood, created_at FROM mood_history WHERE user_id = ? ORDER BY id DESC LIMIT ?",
  selectMoodSummary: "SELECT mood, COUNT(*) AS n FROM mood_history WHERE user_id = ? GROUP BY mood ORDER BY n DESC, mood ASC",
  countMoodHistory: "SELECT COUNT(*) AS n FROM mood_history WHERE user_id = ?",
  clearMoodHistory: "DELETE FROM mood_history WHERE user_id = ?",

  upsertView: `
    INSERT INTO view_history (user_id, media_type, tmdb_id, title, year, poster_path, overview, vote_average, viewed_at, view_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(user_id, media_type, tmdb_id) DO UPDATE SET
      title = excluded.title,
      year = excluded.year,
      poster_path = excluded.poster_path,
      overview = excluded.overview,
      vote_average = excluded.vote_average,
      viewed_at = excluded.viewed_at,
      view_count = view_history.view_count + 1
  `,
  selectViewHistory: "SELECT * FROM view_history WHERE user_id = ? ORDER BY viewed_at DESC LIMIT ?",
  countViewHistory: "SELECT COUNT(*) AS n FROM view_history WHERE user_id = ?",
  clearViewHistory: "DELETE FROM view_history WHERE user_id = ?",
};

/* ---------- Postgres backend (Neon serverless driver over HTTP) ---------- */

const PG_QUERY_TIMEOUT_MS = 12000;

function createPostgresDriver() {
  const { neon } = require("@neondatabase/serverless");
  const sql = neon(databaseUrl);
  const toPg = (text) => {
    let index = 0;
    return text.replace(/\?/g, () => `$${++index}`);
  };
  const clean = (params) => (params || []).map((value) => (value === undefined ? null : value));
  const queryOptions = () => ({ fetchOptions: { signal: AbortSignal.timeout(PG_QUERY_TIMEOUT_MS) } });

  const stamp = `to_char((now() AT TIME ZONE 'utc'), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  const schema = [
    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      email TEXT NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT ${stamp}
    )`,
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (lower(email))",
    `CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT ${stamp},
      expires_at TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)",
    `CREATE TABLE IF NOT EXISTS watchlist (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
      tmdb_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      year TEXT NOT NULL DEFAULT '',
      poster_path TEXT,
      overview TEXT NOT NULL DEFAULT '',
      vote_average DOUBLE PRECISION NOT NULL DEFAULT 0,
      saved_at TEXT NOT NULL DEFAULT ${stamp},
      PRIMARY KEY (user_id, media_type, tmdb_id)
    )`,
    `CREATE TABLE IF NOT EXISTS mood_history (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mood TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT ${stamp}
    )`,
    "CREATE INDEX IF NOT EXISTS idx_mood_history_user ON mood_history(user_id, id DESC)",
    `CREATE TABLE IF NOT EXISTS view_history (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
      tmdb_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      year TEXT NOT NULL DEFAULT '',
      poster_path TEXT,
      overview TEXT NOT NULL DEFAULT '',
      vote_average DOUBLE PRECISION NOT NULL DEFAULT 0,
      viewed_at TEXT NOT NULL DEFAULT ${stamp},
      view_count INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (user_id, media_type, tmdb_id)
    )`,
    "CREATE INDEX IF NOT EXISTS idx_view_history_user ON view_history(user_id, viewed_at DESC)",
  ];

  let schemaPromise = null;
  function ensureSchema() {
    if (!schemaPromise) {
      schemaPromise = (async () => {
        try {
          await sql.transaction(schema.map((text) => sql.query(text, [], queryOptions())), queryOptions());
        } catch (firstError) {
          // Two cold starts creating tables at once can collide; the second pass sees the tables.
          try {
            await sql.transaction(schema.map((text) => sql.query(text, [], queryOptions())), queryOptions());
          } catch {
            throw firstError;
          }
        }
      })().catch((err) => {
        schemaPromise = null; // Let the next request retry after a transient failure.
        throw err;
      });
    }
    return schemaPromise;
  }
  // Start preparing the schema while the first request is still being parsed.
  ensureSchema().catch(() => {});

  async function all(text, params = []) {
    await ensureSchema();
    return sql.query(toPg(text), clean(params), queryOptions());
  }

  async function get(text, params = []) {
    const rows = await all(text, params);
    return rows[0] || null;
  }

  async function run(text, params = []) {
    await all(text, params);
  }

  async function transaction(statements) {
    if (!statements.length) return;
    await ensureSchema();
    const queries = statements.map((step) => sql.query(toPg(step.sql), clean(step.params), queryOptions()));
    await sql.transaction(queries, queryOptions());
  }

  return { all, get, run, transaction, close: async () => {}, raw: null };
}

/* ---------- SQLite backend (local development and tests) ---------- */

function createSqliteDriver() {
  // Local runs keep the database in ./data. Serverless hosts such as Vercel have a
  // read-only project folder, so fall back to the temp directory if DATABASE_URL is
  // somehow missing there (that copy is ephemeral; Postgres is the real remote store).
  const defaultDbPath = process.env.VERCEL ? path.join(os.tmpdir(), "moodify.db") : path.join(__dirname, "data", "moodify.db");
  const configuredPath = String(process.env.DATABASE_PATH || "").trim() || defaultDbPath;
  const isMemory = configuredPath === ":memory:";
  const dbPath = isMemory ? configuredPath : path.resolve(__dirname, configuredPath);
  if (!isMemory) fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  if (!isMemory) {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS watchlist (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
      tmdb_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      year TEXT NOT NULL DEFAULT '',
      poster_path TEXT,
      overview TEXT NOT NULL DEFAULT '',
      vote_average REAL NOT NULL DEFAULT 0,
      saved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (user_id, media_type, tmdb_id)
    );

    CREATE TABLE IF NOT EXISTS mood_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mood TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_mood_history_user ON mood_history(user_id, id DESC);

    CREATE TABLE IF NOT EXISTS view_history (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
      tmdb_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      year TEXT NOT NULL DEFAULT '',
      poster_path TEXT,
      overview TEXT NOT NULL DEFAULT '',
      vote_average REAL NOT NULL DEFAULT 0,
      viewed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      view_count INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (user_id, media_type, tmdb_id)
    );
    CREATE INDEX IF NOT EXISTS idx_view_history_user ON view_history(user_id, viewed_at DESC);
  `);

  const statements = new Map();
  function statement(text) {
    let prepared = statements.get(text);
    if (!prepared) {
      prepared = db.prepare(text);
      statements.set(text, prepared);
    }
    return prepared;
  }
  const clean = (params) => (params || []).map((value) => (value === undefined ? null : value));

  async function all(text, params = []) {
    return statement(text).all(...clean(params));
  }

  async function get(text, params = []) {
    return statement(text).get(...clean(params)) || null;
  }

  async function run(text, params = []) {
    statement(text).run(...clean(params));
  }

  async function transaction(steps) {
    if (!steps.length) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const step of steps) statement(step.sql).run(...clean(step.params));
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* Already rolled back. */
      }
      throw err;
    }
  }

  async function close() {
    db.close();
  }

  return { all, get, run, transaction, close, raw: db };
}

/* ---------- Repository shared by both backends ---------- */

function createRepository(driver) {
  const { all, get, run, transaction } = driver;

  const watchlistParams = (userId, item, stamp) => [
    userId,
    item.mediaType,
    item.tmdbId,
    item.title,
    item.year,
    item.posterPath,
    item.overview,
    item.voteAverage,
    stamp,
  ];

  /* Users & sessions */

  async function createUser({ email, name, passwordHash }) {
    return get(SQL.insertUser, [email, name, passwordHash, nowIso()]);
  }

  async function findUserById(id) {
    return get(SQL.selectUserById, [id]);
  }

  async function findUserByEmail(email) {
    return get(SQL.selectUserByEmail, [email]);
  }

  // Includes password_hash; only for server-side password checks, never send this to a client.
  async function findUserWithHashById(id) {
    return get(SQL.selectUserAuthById, [id]);
  }

  // Changes the password and ends every existing session (the caller starts a fresh one).
  async function updateUserPassword(userId, passwordHash) {
    await transaction([
      { sql: SQL.updatePassword, params: [passwordHash, userId] },
      { sql: SQL.deleteUserSessions, params: [userId] },
    ]);
  }

  // Foreign key cascades remove the user's sessions, watchlist, mood history and view history.
  async function deleteUser(userId) {
    await run(SQL.deleteUser, [userId]);
  }

  async function createSession(tokenHash, userId, expiresAt) {
    await run(SQL.deleteExpiredSessions, [nowIso()]);
    await run(SQL.insertSession, [tokenHash, userId, expiresAt, nowIso()]);
  }

  async function getSessionUser(tokenHash, now) {
    return get(SQL.selectSessionUser, [tokenHash, now]);
  }

  async function deleteSession(tokenHash) {
    await run(SQL.deleteSession, [tokenHash]);
  }

  /* Watchlist */

  async function listWatchlist(userId) {
    return all(SQL.selectWatchlist, [userId]);
  }

  // Returns false when the watchlist is already at its cap and this is a new title.
  async function upsertWatchlistItem(userId, item) {
    if ((await countWatchlist(userId)) >= MAX_WATCHLIST_ITEMS) {
      const existing = await get(SQL.selectWatchlistOne, [userId, item.mediaType, item.tmdbId]);
      if (!existing) return false;
    }
    await run(SQL.upsertWatchlist, watchlistParams(userId, item, nowIso()));
    return true;
  }

  async function removeWatchlistItem(userId, mediaType, tmdbId) {
    await run(SQL.deleteWatchlist, [userId, mediaType, tmdbId]);
  }

  async function mergeWatchlist(userId, items) {
    const stamp = nowIso();
    const steps = items.map((item) => ({
      sql: SQL.insertWatchlistIfRoom,
      params: [...watchlistParams(userId, item, stamp), userId, MAX_WATCHLIST_ITEMS],
    }));
    if (steps.length) await transaction(steps);
    return listWatchlist(userId);
  }

  async function countWatchlist(userId) {
    const row = await get(SQL.countWatchlist, [userId]);
    return Number(row?.n || 0);
  }

  /* Mood history */

  async function recordMood(userId, mood) {
    const latest = await get(SQL.selectLatestMood, [userId]);
    if (latest && latest.mood === mood && Date.now() - Date.parse(latest.created_at) < MOOD_DEDUPE_MS) {
      return { recorded: false };
    }
    await run(SQL.insertMood, [userId, mood, nowIso()]);
    return { recorded: true };
  }

  async function getMoodHistory(userId, limit) {
    return all(SQL.selectMoodHistory, [userId, limit]);
  }

  async function getMoodSummary(userId) {
    const rows = await all(SQL.selectMoodSummary, [userId]);
    return rows.map((row) => ({ mood: row.mood, count: Number(row.n) }));
  }

  async function countMoodHistory(userId) {
    const row = await get(SQL.countMoodHistory, [userId]);
    return Number(row?.n || 0);
  }

  /* View history */

  async function recordView(userId, item) {
    await run(SQL.upsertView, watchlistParams(userId, item, nowIso()));
  }

  async function listViewHistory(userId, limit) {
    return all(SQL.selectViewHistory, [userId, limit]);
  }

  async function countViewHistory(userId) {
    const row = await get(SQL.countViewHistory, [userId]);
    return Number(row?.n || 0);
  }

  /* Clearing history */

  async function clearHistory(userId) {
    await transaction([
      { sql: SQL.clearMoodHistory, params: [userId] },
      { sql: SQL.clearViewHistory, params: [userId] },
    ]);
  }

  return {
    createUser,
    findUserById,
    findUserByEmail,
    findUserWithHashById,
    updateUserPassword,
    deleteUser,
    createSession,
    getSessionUser,
    deleteSession,
    listWatchlist,
    upsertWatchlistItem,
    removeWatchlistItem,
    mergeWatchlist,
    countWatchlist,
    recordMood,
    getMoodHistory,
    getMoodSummary,
    countMoodHistory,
    recordView,
    listViewHistory,
    countViewHistory,
    clearHistory,
  };
}

const driver = kind === "postgres" ? createPostgresDriver() : createSqliteDriver();
const repository = createRepository(driver);

module.exports = {
  kind,
  // Raw local SQLite handle (null when Postgres is active); used by tests and graceful shutdown.
  db: driver.raw,
  close: driver.close,
  MAX_WATCHLIST_ITEMS,
  ...repository,
};
