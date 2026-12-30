require("dotenv").config({ path: ".env.local" });
const path = require("node:path");
const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const db = require("./db");
const auth = require("./auth");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === "production";
const API_BASE = "https://api.themoviedb.org/3";
const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";

// Two-letter TMDB/ISO region used for "Where to watch" availability. TMDB/JustWatch has no
// provider listings for Sri Lanka (LK), so the default is India (IN); set WATCH_REGION to
// your audience's country. The region name is always shown next to the listings in the UI.
const rawWatchRegion = String(process.env.WATCH_REGION || "").trim().toUpperCase();
const WATCH_REGION = /^[A-Z]{2}$/.test(rawWatchRegion) ? rawWatchRegion : "IN";

// Behind a host's reverse proxy (Render, Railway, Nginx, etc.) set TRUST_PROXY=1 so
// rate limiting sees the real client IP instead of the proxy's address.
const trustProxy = String(process.env.TRUST_PROXY || "").trim();
if (trustProxy) app.set("trust proxy", /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);

// The page loads no inline scripts, inline styles or inline event handlers, so the CSP
// below can stay strict. External origins:
//   www.youtube.com       YouTube IFrame API + embedded player
//   cdn.jsdelivr.net      optional face-expression library and its model weights
//   image.tmdb.org        movie / series posters and backdrops
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "https://www.youtube.com", "https://cdn.jsdelivr.net"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", "data:", "https://image.tmdb.org"],
        connectSrc: ["'self'", "https://cdn.jsdelivr.net"],
        frameSrc: ["https://www.youtube.com", "https://www.youtube-nocookie.com"],
        mediaSrc: ["'self'", "blob:"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'self'"],
        upgradeInsecureRequests: IS_PRODUCTION ? [] : null,
      },
    },
  })
);

app.use(express.json({ limit: "32kb" }));

const youtubeMoodQueries = {
  happy: ["upbeat feel good pop music", "happy dance pop hits", "feel good summer music"],
  chill: ["chill lofi indie acoustic music", "relaxing chill pop music", "calm study music songs"],
  emotional: ["emotional soft pop ballads", "sad emotional songs", "heartfelt acoustic pop music"],
  hyped: ["high energy rock edm music", "workout hype music", "energetic electronic music"],
  romantic: ["romantic love songs pop", "romantic acoustic love songs", "love song playlist"],
  bored: ["popular trending pop music", "catchy viral pop hits", "popular music videos"],
};

const youtubeCache = new Map();
const youtubeCacheTtlMs = 3 * 60 * 1000;

// Each YouTube search costs 100 quota units and the default Google project quota is
// 10,000 units/day. This guard stops upstream calls once the daily budget is used so
// music discovery can never burn quota the rest of the app depends on. It is per
// server instance; use a shared store (e.g. Redis) if you run multiple instances.
const rawBudget = String(process.env.YOUTUBE_DAILY_SEARCH_BUDGET ?? "").trim();
const parsedBudget = rawBudget === "" ? 90 : Number.parseInt(rawBudget, 10);
const youtubeDailyBudget = Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : 0;
let youtubeUsage = { day: "", used: 0 };

function youtubeDayKey() {
  // Google resets YouTube Data API quota at midnight Pacific Time.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
}

function getYoutubeUsage() {
  const day = youtubeDayKey();
  if (youtubeUsage.day !== day) youtubeUsage = { day, used: 0 };
  return youtubeUsage;
}

// Per-client music search limit. The daily search budget above is the hard quota guard;
// this limit only stops one client from draining that budget in a burst.
const youtubeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Music search limit reached. Please wait a few minutes before searching again." },
});

// General API rate limit for TMDB-backed routes and account endpoints. One browsing
// session can easily make 30-50 requests, and several people can share one IP address,
// so keep this generous; the auth and music limiters below are the tighter guards.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many requests. Please wait a little and try again." },
});

// Extra protection for sign-in and registration attempts.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many account attempts. Please wait a few minutes and try again." },
});

// Guard for password changes and account deletion. Both require an existing session and
// re-check the current password, so this is a looser cap than sign-in.
const sensitiveLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many account attempts. Please wait a few minutes and try again." },
});

app.use("/api", apiLimiter);
app.use("/api", auth.attachUser);

// Defense in depth against CSRF: browsers label each request's initiator with
// Sec-Fetch-Site, so reject state-changing API calls that are clearly cross-site.
app.use("/api", (req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  if (String(req.headers["sec-fetch-site"] || "").toLowerCase() === "cross-site") {
    return res.status(403).json({ error: "Cross-site request blocked." });
  }
  next();
});

// TMDB genre IDs. Commas mean AND for TMDB discover; TV uses TV-specific genre IDs.
const moodGenres = {
  happy: { movie: "35,16", tv: "35,10751" },
  chill: { movie: "35,10751", tv: "35,10751" },
  emotional: { movie: "18", tv: "18" },
  hyped: { movie: "28,12", tv: "10759" },
  romantic: { movie: "10749,35", tv: "10766" },
  bored: { movie: "12,878,14", tv: "10759,10765" },
};

const MOOD_NAMES = { happy: "Happy", chill: "Chill", emotional: "Emotional", hyped: "Hyped", romantic: "Romantic", bored: "Bored" };
const MEDIA_TYPES = ["movie", "tv"];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

app.use(express.static(path.join(__dirname, "public")));

function randomOf(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function shuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function tmdb(pathname, params = {}) {
  if (!process.env.TMDB_API_KEY) {
    const error = new Error("TMDB_API_KEY is missing. Add it to .env.local and restart the server.");
    error.status = 500;
    throw error;
  }
  const url = new URL(`${API_BASE}${pathname}`);
  url.searchParams.set("api_key", process.env.TMDB_API_KEY);
  url.searchParams.set("language", "en-US");
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && String(value).trim() !== "") url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) {
    const error = new Error(response.status === 401 ? "TMDB rejected the API key. Check the key in .env.local." : `TMDB request failed (HTTP ${response.status}).`);
    error.status = 502;
    throw error;
  }
  return response.json();
}

function asyncRoute(handler) {
  return (req, res) => handler(req, res).catch((err) => {
    console.error("API route error:", err.message);
    res.status(err.status || 502).json({ error: err.message || "Request failed." });
  });
}

function noStore(_req, res, next) {
  res.set("Cache-Control", "no-store");
  next();
}

app.get("/api/recommendations", asyncRoute(async (req, res) => {
  const mood = String(req.query.mood || "chill").toLowerCase();
  const type = String(req.query.type || "movie").toLowerCase();
  if (!["movie", "tv"].includes(type)) return res.status(400).json({ error: "Type must be movie or tv." });
  if (!moodGenres[mood]) return res.status(400).json({ error: "Unsupported mood." });

  const sortOptions = ["popularity.desc", "vote_average.desc", "vote_count.desc"];
  const baseParams = {
    with_genres: moodGenres[mood][type],
    include_adult: "false",
    "vote_count.gte": type === "movie" ? 100 : 50,
  };

  // Page 1 tells us how deep TMDB's result pool is, so we never request an empty page.
  const firstPage = await tmdb(`/discover/${type}`, { ...baseParams, sort_by: randomOf(sortOptions), page: 1 });
  const lastPage = Math.min(Math.max(Number(firstPage.total_pages) || 1, 1), 10);
  const pickedPages = new Set([1]);
  while (pickedPages.size < Math.min(3, lastPage)) pickedPages.add(1 + Math.floor(Math.random() * lastPage));

  const morePages = await Promise.all(
    [...pickedPages]
      .filter((page) => page !== 1)
      .map((page) => tmdb(`/discover/${type}`, { ...baseParams, sort_by: randomOf(sortOptions), page }))
  );

  const unique = new Map();
  for (const page of [firstPage, ...morePages]) {
    for (const item of page.results || []) unique.set(item.id, item);
  }
  res.set("Cache-Control", "no-store").json({ results: shuffle([...unique.values()]) });
}));

app.get("/api/search", asyncRoute(async (req, res) => {
  const query = String(req.query.q || "").trim();
  const type = String(req.query.type || "multi").toLowerCase();
  if (query.length < 2) return res.status(400).json({ error: "Enter at least 2 characters to search." });
  if (!["movie", "tv", "multi"].includes(type)) return res.status(400).json({ error: "Type must be movie, tv or multi." });
  const data = await tmdb(`/search/${type}`, { query, include_adult: "false", page: 1 });
  res.set("Cache-Control", "public, max-age=120").json({ results: (data.results || []).filter((x) => ["movie", "tv"].includes(x.media_type || type)) });
}));

function mapWatchProviders(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((p) => p && Number.isInteger(p.provider_id) && typeof p.provider_name === "string")
    .slice(0, 8)
    .map((p) => ({
      id: p.provider_id,
      name: p.provider_name.slice(0, 80),
      logoPath: typeof p.logo_path === "string" && p.logo_path.startsWith("/") ? p.logo_path.slice(0, 300) : null,
    }));
}

// TMDB returns streaming availability nested under "watch/providers"; keep only the
// configured region and only the fields the UI needs.
function pickWatchProviders(details) {
  const raw = details["watch/providers"];
  delete details["watch/providers"];
  const block = raw && raw.results ? raw.results[WATCH_REGION] : null;
  if (!block) return { region: WATCH_REGION, link: null, flatrate: [], free: [], rent: [], buy: [] };
  const link = typeof block.link === "string" && block.link.startsWith("https://www.themoviedb.org/") ? block.link : null;
  return {
    region: WATCH_REGION,
    link,
    flatrate: mapWatchProviders(block.flatrate),
    free: mapWatchProviders(block.free),
    rent: mapWatchProviders(block.rent),
    buy: mapWatchProviders(block.buy),
  };
}

app.get("/api/details/:type/:id", asyncRoute(async (req, res) => {
  const type = String(req.params.type).toLowerCase();
  const id = Number(req.params.id);
  if (!["movie", "tv"].includes(type) || !Number.isInteger(id) || id < 1) return res.status(400).json({ error: "Invalid title type or ID." });
  const [details, videos, recommendations] = await Promise.all([
    tmdb(`/${type}/${id}`, { append_to_response: "credits,watch/providers" }),
    tmdb(`/${type}/${id}/videos`),
    tmdb(`/${type}/${id}/recommendations`, { page: 1 }),
  ]);
  const watchProviders = pickWatchProviders(details);

  // Signed-in users get their viewed titles recorded automatically.
  if (req.user) {
    try {
      await db.recordView(req.user.id, {
        mediaType: type,
        tmdbId: id,
        title: String(details.title || details.name || "Untitled").slice(0, 300),
        year: String(details.release_date || details.first_air_date || "").slice(0, 4),
        posterPath: typeof details.poster_path === "string" && details.poster_path.startsWith("/") ? details.poster_path.slice(0, 300) : null,
        overview: String(details.overview || "").slice(0, 4000),
        voteAverage: Number(details.vote_average || 0),
      });
    } catch (err) {
      console.error("Could not record view history:", err.message);
    }
  }

  // Signed-in responses must not be cached by the browser, otherwise reopening a title
  // could reuse a stale response and skip recording the view.
  res.set("Cache-Control", req.user ? "private, no-store" : "public, max-age=300").json({ details, videos: videos.results || [], recommendations: recommendations.results || [], watchProviders });
}));

/* ---------- Accounts & history ---------- */

function watchlistRowToClient(row) {
  return {
    id: row.tmdb_id,
    media_type: row.media_type,
    title: row.title,
    name: row.title,
    year: row.year,
    poster_path: row.poster_path,
    overview: row.overview,
    vote_average: row.vote_average,
    saved_at: row.saved_at,
  };
}

function viewRowToClient(row) {
  return {
    id: row.tmdb_id,
    media_type: row.media_type,
    title: row.title,
    name: row.title,
    year: row.year,
    poster_path: row.poster_path,
    overview: row.overview,
    vote_average: row.vote_average,
    viewed_at: row.viewed_at,
    view_count: row.view_count,
  };
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

// Validates a title coming from the browser before storing it. Returns null when invalid.
function parseSavedItem(input, fixedType, fixedId) {
  if (!input || typeof input !== "object") return null;
  const mediaType = fixedType || String(input.media_type || "").toLowerCase();
  const tmdbId = fixedId ?? Number(input.id ?? input.tmdb_id);
  if (!MEDIA_TYPES.includes(mediaType) || !Number.isInteger(tmdbId) || tmdbId < 1) return null;
  const title = cleanText(input.title ?? input.name, 300);
  if (!title) return null;
  let posterPath = typeof input.poster_path === "string" ? input.poster_path.trim() : "";
  if (posterPath && (!posterPath.startsWith("/") || posterPath.length > 300)) posterPath = "";
  const yearSource = String(input.year ?? input.release_date ?? input.first_air_date ?? "").trim();
  const yearMatch = yearSource.match(/^(\d{4})/);
  const rating = Number(input.vote_average ?? 0);
  return {
    mediaType,
    tmdbId,
    title,
    year: yearMatch ? yearMatch[1] : "",
    posterPath: posterPath || null,
    overview: cleanText(input.overview, 4000),
    voteAverage: Number.isFinite(rating) ? Math.min(10, Math.max(0, rating)) : 0,
  };
}

app.use("/api/auth", noStore);
app.use("/api/me", noStore);

app.post("/api/auth/register", authLimiter, asyncRoute(async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const requestedName = typeof req.body?.name === "string" ? req.body.name.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
  const name = (requestedName || email.split("@")[0]).slice(0, 60);
  if (!EMAIL_PATTERN.test(email) || email.length > 254) return res.status(400).json({ error: "Enter a valid email address." });
  if (password.length < 8 || password.length > 128) return res.status(400).json({ error: "Password must be at least 8 characters (max 128)." });
  if (!name) return res.status(400).json({ error: "Enter a name (or use an email with a local part)." });
  if (await db.findUserByEmail(email)) return res.status(409).json({ error: "An account with this email already exists. Sign in instead." });

  const passwordHash = await auth.hashPassword(password);
  let user;
  try {
    user = await db.createUser({ email, name, passwordHash });
  } catch (err) {
    // 23505 is Postgres's unique_violation; SQLite reports "UNIQUE constraint failed".
    if (err?.code === "23505" || /UNIQUE/i.test(String(err?.message))) return res.status(409).json({ error: "An account with this email already exists. Sign in instead." });
    throw err;
  }
  await auth.startSession(res, user.id);
  res.status(201).json({ user: auth.publicUser(user) });
}));

app.post("/api/auth/login", authLimiter, asyncRoute(async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!email || !password) return res.status(400).json({ error: "Enter your email and password." });
  const user = await db.findUserByEmail(email);
  const passwordMatches = await auth.verifyPassword(password, user ? user.password_hash : auth.DUMMY_PASSWORD_HASH);
  if (!user || !passwordMatches) return res.status(401).json({ error: "Invalid email or password." });
  await auth.startSession(res, user.id);
  res.json({ user: auth.publicUser(user) });
}));

app.post("/api/auth/logout", asyncRoute(async (req, res) => {
  await auth.endSession(req, res);
  res.json({ ok: true });
}));

app.get("/api/auth/me", (req, res) => {
  res.json({ user: req.user ? auth.publicUser(req.user) : null });
});

app.get("/api/me/watchlist", auth.requireAuth, asyncRoute(async (req, res) => {
  res.json({ items: (await db.listWatchlist(req.user.id)).map(watchlistRowToClient) });
}));

app.put("/api/me/watchlist/:type/:id", auth.requireAuth, asyncRoute(async (req, res) => {
  const type = String(req.params.type).toLowerCase();
  const id = Number(req.params.id);
  const item = parseSavedItem(req.body, type, id);
  if (!item) return res.status(400).json({ error: "Invalid saved title." });
  if (!(await db.upsertWatchlistItem(req.user.id, item))) {
    return res.status(400).json({ error: `Your watchlist is full (max ${db.MAX_WATCHLIST_ITEMS} titles). Remove a title before adding another.` });
  }
  res.status(204).end();
}));

app.delete("/api/me/watchlist/:type/:id", auth.requireAuth, asyncRoute(async (req, res) => {
  const type = String(req.params.type).toLowerCase();
  const id = Number(req.params.id);
  if (!MEDIA_TYPES.includes(type) || !Number.isInteger(id) || id < 1) return res.status(400).json({ error: "Invalid title." });
  await db.removeWatchlistItem(req.user.id, type, id);
  res.status(204).end();
}));

app.post("/api/me/watchlist/merge", auth.requireAuth, asyncRoute(async (req, res) => {
  const input = Array.isArray(req.body?.items) ? req.body.items : null;
  if (!input) return res.status(400).json({ error: "items must be an array." });
  if (input.length > 200) return res.status(400).json({ error: "Too many items to merge (max 200)." });
  const items = input.map((item) => parseSavedItem(item)).filter(Boolean);
  res.json({ items: (await db.mergeWatchlist(req.user.id, items)).map(watchlistRowToClient) });
}));

app.post("/api/me/history/mood", auth.requireAuth, asyncRoute(async (req, res) => {
  const mood = MOOD_NAMES[String(req.body?.mood || "").trim().toLowerCase()];
  if (!mood) return res.status(400).json({ error: "Unsupported mood." });
  const result = await db.recordMood(req.user.id, mood);
  res.json({ recorded: result.recorded, mood });
}));

app.get("/api/me/history", auth.requireAuth, asyncRoute(async (req, res) => {
  const parsed = Number.parseInt(String(req.query.limit ?? "30"), 10);
  const limit = Number.isInteger(parsed) ? Math.min(Math.max(parsed, 1), 100) : 30;
  const [moodRows, moodSummary, viewRows, moodCheckins, titlesViewed, savedCount] = await Promise.all([
    db.getMoodHistory(req.user.id, limit),
    db.getMoodSummary(req.user.id),
    db.listViewHistory(req.user.id, limit),
    db.countMoodHistory(req.user.id),
    db.countViewHistory(req.user.id),
    db.countWatchlist(req.user.id),
  ]);
  res.json({
    moods: moodRows.map((row) => ({ mood: row.mood, created_at: row.created_at })),
    moodSummary,
    views: viewRows.map(viewRowToClient),
    stats: { moodCheckins, titlesViewed, savedCount, topMood: moodSummary.length ? moodSummary[0].mood : null },
  });
}));

app.delete("/api/me/history", auth.requireAuth, asyncRoute(async (req, res) => {
  await db.clearHistory(req.user.id);
  res.json({ ok: true });
}));

// Downloadable copy of everything stored for the signed-in account (never the password hash).
app.get("/api/me/export", auth.requireAuth, asyncRoute(async (req, res) => {
  const EXPORT_LIMIT = 100000;
  const [watchlist, moodCheckins, viewHistory] = await Promise.all([
    db.listWatchlist(req.user.id),
    db.getMoodHistory(req.user.id, EXPORT_LIMIT),
    db.listViewHistory(req.user.id, EXPORT_LIMIT),
  ]);
  res.json({ exportedAt: new Date().toISOString(), account: auth.publicUser(req.user), watchlist, moodCheckins, viewHistory });
}));

app.post("/api/me/password", sensitiveLimiter, auth.requireAuth, asyncRoute(async (req, res) => {
  const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
  const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
  if (!currentPassword) return res.status(400).json({ error: "Enter your current password." });
  if (newPassword.length < 8 || newPassword.length > 128) return res.status(400).json({ error: "New password must be at least 8 characters (max 128)." });
  if (newPassword === currentPassword) return res.status(400).json({ error: "Choose a new password that is different from your current one." });
  const account = await db.findUserWithHashById(req.user.id);
  if (!account) return res.status(401).json({ error: "Sign in to use this feature." });
  const passwordMatches = await auth.verifyPassword(currentPassword, account.password_hash);
  if (!passwordMatches) return res.status(400).json({ error: "Current password is incorrect." });
  const passwordHash = await auth.hashPassword(newPassword);
  // Ends every existing session, then signs this device in again with a fresh cookie.
  await db.updateUserPassword(account.id, passwordHash);
  await auth.startSession(res, account.id);
  res.json({ ok: true });
}));

app.delete("/api/me", sensitiveLimiter, auth.requireAuth, asyncRoute(async (req, res) => {
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!password) return res.status(400).json({ error: "Enter your password to delete your account." });
  const account = await db.findUserWithHashById(req.user.id);
  if (!account) return res.status(401).json({ error: "Sign in to use this feature." });
  const passwordMatches = await auth.verifyPassword(password, account.password_hash);
  if (!passwordMatches) return res.status(400).json({ error: "Password is incorrect." });
  // Cascades to sessions, watchlist, mood history and view history.
  await db.deleteUser(account.id);
  auth.clearSession(res);
  res.json({ ok: true });
}));

/* ---------- YouTube music ---------- */

app.get("/api/music", youtubeLimiter, async (req, res) => {
  try {
    if (!process.env.YOUTUBE_API_KEY) {
      return res.status(503).json({ error: "YOUTUBE_API_KEY is missing. Add your YouTube Data API key to .env.local, then restart Moodify." });
    }
    const mood = String(req.query.mood || "chill").toLowerCase();
    if (!youtubeMoodQueries[mood]) return res.status(400).json({ error: "Unsupported music mood." });
    const moodQueries = youtubeMoodQueries[mood];

    const requestedVariant = Number.parseInt(String(req.query.variant ?? ""), 10);
    const variant = Number.isInteger(requestedVariant) && requestedVariant >= 0 ? requestedVariant % moodQueries.length : Math.floor(Math.random() * moodQueries.length);
    const allowedOrders = ["relevance", "viewCount", "date"];
    const requestedOrder = String(req.query.order || "");
    const order = allowedOrders.includes(requestedOrder) ? requestedOrder : allowedOrders[Math.floor(Math.random() * allowedOrders.length)];
    const pageToken = String(req.query.pageToken || "").trim();
    if (pageToken.length > 500) return res.status(400).json({ error: "Invalid music page token." });

    const cacheKey = `${mood}:${variant}:${order}:${pageToken}`;
    const cached = youtubeCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return res.set("Cache-Control", "no-store").json(cached.data);
    }

    const usage = getYoutubeUsage();
    if (youtubeDailyBudget && usage.used >= youtubeDailyBudget) {
      return res.status(429).json({ error: "Music discovery has reached today's search budget. Movie and TV recommendations still work — please try again tomorrow." });
    }
    usage.used += 1;

    const url = new URL(YOUTUBE_SEARCH_URL);
    const params = {
      key: process.env.YOUTUBE_API_KEY,
      part: "snippet",
      q: moodQueries[variant],
      type: "video",
      videoEmbeddable: "true",
      videoSyndicated: "true",
      videoCategoryId: "10",
      maxResults: "12",
      order,
      regionCode: "LK",
      safeSearch: "strict",
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (pageToken) url.searchParams.set("pageToken", pageToken);

    const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const apiReason = payload?.error?.errors?.[0]?.reason || "";
      let message = "YouTube music search failed. Please try again.";
      if (response.status === 403 && ["quotaExceeded", "dailyLimitExceeded"].includes(apiReason)) {
        if (youtubeDailyBudget) usage.used = Math.max(usage.used, youtubeDailyBudget);
        message = "YouTube music search quota has been used for today. Movie and TV recommendations will still work.";
      } else if (response.status === 400 || response.status === 403) {
        message = "YouTube rejected the API key or request. Check that YouTube Data API v3 is enabled and the key is correct.";
      }
      const error = new Error(message);
      error.status = response.status === 403 ? 429 : 502;
      throw error;
    }

    const results = (payload.items || [])
      .filter((item) => item?.id?.videoId && item?.snippet)
      .map((item) => ({
        videoId: item.id.videoId,
        title: item.snippet.title || "Untitled video",
        artist: item.snippet.channelTitle || "YouTube creator",
        thumbnail: item.snippet.thumbnails?.medium?.url || item.snippet.thumbnails?.default?.url || "",
      }));
    const data = { results, nextPageToken: payload.nextPageToken || null, order, variant, variantCount: moodQueries.length };
    youtubeCache.set(cacheKey, { data, expiresAt: Date.now() + youtubeCacheTtlMs });
    if (youtubeCache.size > 100) {
      const oldestKey = youtubeCache.keys().next().value;
      youtubeCache.delete(oldestKey);
    }
    res.set("Cache-Control", "no-store").json(data);
  } catch (err) {
    console.error("YouTube music route error:", err.message);
    res.status(err.status || 502).json({ error: err.message || "Could not connect to YouTube music search." });
  }
});

app.get("/api/health", (_req, res) => {
  // Do not return the keys themselves; this only reports which services are configured.
  res.set("Cache-Control", "no-store").json({
    ok: true,
    tmdbKeyConfigured: Boolean(process.env.TMDB_API_KEY),
    youtubeKeyConfigured: Boolean(process.env.YOUTUBE_API_KEY),
    database: db.kind,
  });
});

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found." });
});

app.use((err, _req, res, _next) => {
  if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON body." });
  if (err?.type === "entity.too.large") return res.status(413).json({ error: "Request body is too large." });
  console.error("Unhandled server error:", err.message);
  res.status(500).json({ error: "Unexpected server error. Please try again." });
});

if (require.main === module) {
  const server = app.listen(PORT, () => console.log(`Moodify running at http://localhost:${PORT}`));
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") console.error(`Port ${PORT} is already in use. Stop the other server or set PORT to a different value.`);
    else console.error("Server error:", err.message);
    process.exit(1);
  });

  // Close the HTTP server and the local SQLite handle cleanly so WAL changes are checkpointed.
  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received. Shutting down...`);
    server.close(() => {
      Promise.resolve()
        .then(() => db.close())
        .catch(() => {})
        .finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 5000).unref();
  }
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

module.exports = app;
