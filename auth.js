/* Password hashing, cookie sessions and auth middleware. */
const crypto = require("node:crypto");
const db = require("./db");

const SESSION_COOKIE = "moodify_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const IS_PRODUCTION = process.env.NODE_ENV === "production";
const SCRYPT_KEY_LENGTH = 64;

// Verified against when an email is unknown, so login takes similar time either way
// and cannot easily be used to enumerate registered email addresses.
const DUMMY_PASSWORD_HASH = (() => {
  const salt = "00112233445566778899aabbccddeeff";
  const derived = crypto.scryptSync("moodify-timing-equalizer", salt, SCRYPT_KEY_LENGTH);
  return `scrypt:${salt}:${derived.toString("hex")}`;
})();

function cookieOptions() {
  return { httpOnly: true, sameSite: "lax", secure: IS_PRODUCTION, path: "/" };
}

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString("hex");
    crypto.scrypt(password, salt, SCRYPT_KEY_LENGTH, (err, derived) => {
      if (err) reject(err);
      else resolve(`scrypt:${salt}:${derived.toString("hex")}`);
    });
  });
}

function verifyPassword(password, stored) {
  return new Promise((resolve) => {
    const parts = String(stored || "").split(":");
    if (parts.length !== 3 || parts[0] !== "scrypt" || !parts[1] || !/^[a-f0-9]+$/i.test(parts[2])) return resolve(false);
    const expected = Buffer.from(parts[2], "hex");
    crypto.scrypt(password, parts[1], expected.length, (err, derived) => {
      if (err || derived.length !== expected.length) return resolve(false);
      resolve(crypto.timingSafeEqual(expected, derived));
    });
  });
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of String(header).split(";")) {
    const index = part.indexOf("=");
    if (index < 1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = value;
    }
  }
  return cookies;
}

function getSessionToken(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  return typeof token === "string" && /^[a-f0-9]{64}$/.test(token) ? token : null;
}

async function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await db.createSession(hashToken(token), userId, expiresAt);
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions(), maxAge: SESSION_TTL_MS });
}

function clearSession(res) {
  res.clearCookie(SESSION_COOKIE, cookieOptions());
}

async function endSession(req, res) {
  const token = getSessionToken(req);
  if (token) await db.deleteSession(hashToken(token));
  clearSession(res);
}

async function attachUser(req, _res, next) {
  req.user = null;
  const token = getSessionToken(req);
  if (token) {
    try {
      req.user = await db.getSessionUser(hashToken(token), new Date().toISOString());
    } catch (err) {
      console.error("Session lookup failed:", err.message);
      req.user = null;
    }
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: "Sign in to use this feature." });
  next();
}

function publicUser(user) {
  return { id: user.id, email: user.email, name: user.name, createdAt: user.created_at };
}

module.exports = {
  SESSION_COOKIE,
  DUMMY_PASSWORD_HASH,
  hashPassword,
  verifyPassword,
  hashToken,
  parseCookies,
  startSession,
  endSession,
  clearSession,
  attachUser,
  requireAuth,
  publicUser,
};
