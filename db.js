/* SQLite storage for accounts, sessions, watchlists and history.
 * Uses Node's built-in node:sqlite (Node 22.5+), so there is no native dependency to compile.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

// Local runs keep the database in ./data. Serverless hosts such as Vercel have a
// read-only project folder, so fall back to the temp directory there. That copy is
// ephemeral (lost on cold starts); set DATABASE_PATH to a persistent volume or use a
// hosted database if accounts and history must survive on such a host.
const defaultDbPath = process.env.VERCEL ? path.join(os.tmpdir(), "moodify.db") : path.join(__dirname, "data", "moodify.db");
const configuredPath = (process.env.DATABASE_PATH || "").trim() || defaultDbPath;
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

const nowIso = () => new Date().toISOString();

// Per-account cap so a single watchlist cannot grow without bound.
const MAX_WATCHLIST_ITEMS = 500;

/* ---------- Users & sessions ---------- */

const insertUser = db.prepare("INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?)");
const selectUserById = db.prepare("SELECT id, email, name, created_at FROM users WHERE id = ?");
const selectUserByEmail = db.prepare("SELECT * FROM users WHERE email = ?");
const selectUserAuthById = db.prepare("SELECT * FROM users WHERE id = ?");
const updatePasswordStmt = db.prepare("UPDATE users SET password_hash = ? WHERE id = ?");
const deleteUserSessionsStmt = db.prepare("DELETE FROM sessions WHERE user_id = ?");
const deleteUserStmt = db.prepare("DELETE FROM users WHERE id = ?");

function createUser({ email, name, passwordHash }) {
  const info = insertUser.run(email, name, passwordHash);
  return selectUserById.get(Number(info.lastInsertRowid));
}

function findUserById(id) {
  return selectUserById.get(id) || null;
}

function findUserByEmail(email) {
  return selectUserByEmail.get(email) || null;
}

// Includes password_hash; only for server-side password checks, never send this to a client.
function findUserWithHashById(id) {
  return selectUserAuthById.get(id) || null;
}

// Changes the password and ends every existing session (the caller starts a fresh one).
function updateUserPassword(userId, passwordHash) {
  db.exec("BEGIN");
  try {
    updatePasswordStmt.run(passwordHash, userId);
    deleteUserSessionsStmt.run(userId);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

// Foreign key cascades remove the user's sessions, watchlist, mood history and view history.
function deleteUser(userId) {
  deleteUserStmt.run(userId);
}

const insertSession = db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)");
const selectSessionUser = db.prepare(`
  SELECT u.id, u.email, u.name, u.created_at
  FROM sessions s JOIN users u ON u.id = s.user_id
  WHERE s.token_hash = ? AND s.expires_at > ?
`);
const deleteSessionStmt = db.prepare("DELETE FROM sessions WHERE token_hash = ?");
const deleteExpiredSessionsStmt = db.prepare("DELETE FROM sessions WHERE expires_at <= ?");

function createSession(tokenHash, userId, expiresAt) {
  deleteExpiredSessionsStmt.run(nowIso());
  insertSession.run(tokenHash, userId, expiresAt);
}

function getSessionUser(tokenHash, now) {
  return selectSessionUser.get(tokenHash, now) || null;
}

function deleteSession(tokenHash) {
  deleteSessionStmt.run(tokenHash);
}

/* ---------- Watchlist ---------- */

const selectWatchlist = db.prepare("SELECT * FROM watchlist WHERE user_id = ? ORDER BY saved_at DESC, tmdb_id DESC");
const upsertWatchlistStmt = db.prepare(`
  INSERT INTO watchlist (user_id, media_type, tmdb_id, title, year, poster_path, overview, vote_average, saved_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(user_id, media_type, tmdb_id) DO UPDATE SET
    title = excluded.title,
    year = excluded.year,
    poster_path = excluded.poster_path,
    overview = excluded.overview,
    vote_average = excluded.vote_average,
    saved_at = excluded.saved_at
`);
const insertWatchlistIgnoreStmt = db.prepare(`
  INSERT INTO watchlist (user_id, media_type, tmdb_id, title, year, poster_path, overview, vote_average, saved_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(user_id, media_type, tmdb_id) DO NOTHING
`);
const deleteWatchlistStmt = db.prepare("DELETE FROM watchlist WHERE user_id = ? AND media_type = ? AND tmdb_id = ?");
const countWatchlistStmt = db.prepare("SELECT COUNT(*) AS n FROM watchlist WHERE user_id = ?");
const selectWatchlistOneStmt = db.prepare("SELECT 1 AS present FROM watchlist WHERE user_id = ? AND media_type = ? AND tmdb_id = ?");

function listWatchlist(userId) {
  return selectWatchlist.all(userId);
}

// Returns false when the watchlist is already at its cap and this is a new title.
function upsertWatchlistItem(userId, item) {
  if (countWatchlist(userId) >= MAX_WATCHLIST_ITEMS && !selectWatchlistOneStmt.get(userId, item.mediaType, item.tmdbId)) return false;
  const stamp = nowIso();
  upsertWatchlistStmt.run(userId, item.mediaType, item.tmdbId, item.title, item.year, item.posterPath, item.overview, item.voteAverage, stamp);
  return true;
}

function removeWatchlistItem(userId, mediaType, tmdbId) {
  deleteWatchlistStmt.run(userId, mediaType, tmdbId);
}

function mergeWatchlist(userId, items) {
  const stamp = nowIso();
  let current = countWatchlist(userId);
  db.exec("BEGIN");
  try {
    for (const item of items) {
      if (current >= MAX_WATCHLIST_ITEMS) break;
      const result = insertWatchlistIgnoreStmt.run(userId, item.mediaType, item.tmdbId, item.title, item.year, item.posterPath, item.overview, item.voteAverage, stamp);
      current += Number(result.changes) || 0;
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return listWatchlist(userId);
}

function countWatchlist(userId) {
  return countWatchlistStmt.get(userId).n;
}

/* ---------- Mood history ---------- */

const selectLatestMood = db.prepare("SELECT mood, created_at FROM mood_history WHERE user_id = ? ORDER BY id DESC LIMIT 1");
const insertMoodStmt = db.prepare("INSERT INTO mood_history (user_id, mood, created_at) VALUES (?, ?, ?)");
const selectMoodHistory = db.prepare("SELECT mood, created_at FROM mood_history WHERE user_id = ? ORDER BY id DESC LIMIT ?");
const selectMoodSummary = db.prepare("SELECT mood, COUNT(*) AS count FROM mood_history WHERE user_id = ? GROUP BY mood ORDER BY count DESC, mood ASC");
const countMoodHistoryStmt = db.prepare("SELECT COUNT(*) AS n FROM mood_history WHERE user_id = ?");

// Repeated clicks on the same mood within 15 minutes are collapsed into one check-in.
const MOOD_DEDUPE_MS = 15 * 60 * 1000;

function recordMood(userId, mood) {
  const latest = selectLatestMood.get(userId);
  if (latest && latest.mood === mood && Date.now() - Date.parse(latest.created_at) < MOOD_DEDUPE_MS) {
    return { recorded: false };
  }
  insertMoodStmt.run(userId, mood, nowIso());
  return { recorded: true };
}

function getMoodHistory(userId, limit) {
  return selectMoodHistory.all(userId, limit);
}

function getMoodSummary(userId) {
  return selectMoodSummary.all(userId);
}

function countMoodHistory(userId) {
  return countMoodHistoryStmt.get(userId).n;
}

/* ---------- View history ---------- */

const upsertViewStmt = db.prepare(`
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
`);
const selectViewHistory = db.prepare("SELECT * FROM view_history WHERE user_id = ? ORDER BY viewed_at DESC LIMIT ?");
const countViewHistoryStmt = db.prepare("SELECT COUNT(*) AS n FROM view_history WHERE user_id = ?");

function recordView(userId, item) {
  upsertViewStmt.run(userId, item.mediaType, item.tmdbId, item.title, item.year, item.posterPath, item.overview, item.voteAverage, nowIso());
}

function listViewHistory(userId, limit) {
  return selectViewHistory.all(userId, limit);
}

function countViewHistory(userId) {
  return countViewHistoryStmt.get(userId).n;
}

/* ---------- Clearing history ---------- */

const clearMoodHistoryStmt = db.prepare("DELETE FROM mood_history WHERE user_id = ?");
const clearViewHistoryStmt = db.prepare("DELETE FROM view_history WHERE user_id = ?");

function clearHistory(userId) {
  db.exec("BEGIN");
  try {
    clearMoodHistoryStmt.run(userId);
    clearViewHistoryStmt.run(userId);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

module.exports = {
  db,
  MAX_WATCHLIST_ITEMS,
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
