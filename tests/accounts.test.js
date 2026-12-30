const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");

// Fully offline, in-memory database and blank upstream keys before server.js loads dotenv.
process.env.TMDB_API_KEY = "";
process.env.YOUTUBE_API_KEY = "";
process.env.TRUST_PROXY = "";
process.env.YOUTUBE_DAILY_SEARCH_BUDGET = "";
process.env.DATABASE_PATH = ":memory:";
process.env.DATABASE_URL = "";
process.env.POSTGRES_URL = "";

const app = require("../server");
const db = require("../db");

const realFetch = globalThis.fetch;
let baseUrl = "";
let server;
let userACookie = "";
let userALoginCookie = "";
let userBCookie = "";
let userAId = null;

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

function mockUpstream(handler) {
  globalThis.fetch = async (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (href.startsWith(baseUrl)) return realFetch(input, init);
    return handler(new URL(href), init);
  };
}

function restoreFetch() {
  globalThis.fetch = realFetch;
}

async function request(path, { method = "GET", body, cookieValue, headers: extraHeaders } = {}) {
  const headers = { ...(extraHeaders || {}) };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookieValue) headers.cookie = cookieValue;
  const response = await realFetch(baseUrl + path, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    /* No JSON body (e.g. 204). */
  }
  return { response, body: data };
}

function sessionCookie(response) {
  const raw = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [response.headers.get("set-cookie") || ""];
  const line = raw.find((value) => value.startsWith("moodify_session=")) || "";
  return { line, pair: line.split(";")[0] };
}

before(async () => {
  server = app.listen(0);
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  restoreFetch();
  server.close();
});

test("account routes require authentication and registration input is validated", async () => {
  const me = await request("/api/auth/me");
  assert.equal(me.response.status, 200);
  assert.deepEqual(me.body, { user: null });

  assert.equal((await request("/api/me/watchlist")).response.status, 401);
  assert.equal((await request("/api/me/history")).response.status, 401);
  assert.equal((await request("/api/me/history/mood", { method: "POST", body: { mood: "happy" } })).response.status, 401);
  assert.equal((await request("/api/me/watchlist/movie/1", { method: "PUT", body: { title: "No session" } })).response.status, 401);

  const badEmail = await request("/api/auth/register", { method: "POST", body: { email: "not-an-email", password: "password123" } });
  assert.equal(badEmail.response.status, 400);
  assert.match(badEmail.body.error, /email/i);

  const shortPassword = await request("/api/auth/register", { method: "POST", body: { email: "short@example.com", password: "short" } });
  assert.equal(shortPassword.response.status, 400);
  assert.match(shortPassword.body.error, /password/i);
});

test("registration hashes the password, creates a session cookie and rejects duplicates", async () => {
  const created = await request("/api/auth/register", {
    method: "POST",
    body: { email: "Test@Example.com", password: "password123", name: "Test User" },
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.body.user.email, "test@example.com");
  assert.equal(created.body.user.name, "Test User");
  assert.equal(Number.isInteger(created.body.user.id), true);
  assert.equal(created.body.user.password_hash, undefined);
  assert.equal(JSON.stringify(created.body).includes("password123"), false);
  userAId = created.body.user.id;

  const { line, pair } = sessionCookie(created.response);
  assert.match(line, /HttpOnly/i);
  assert.match(line, /SameSite=Lax/i);
  assert.match(pair, /^moodify_session=[a-f0-9]{64}$/);
  userACookie = pair;

  const stored = await db.findUserByEmail("test@example.com");
  assert.match(stored.password_hash, /^scrypt:[a-f0-9]+:[a-f0-9]+$/);
  assert.notEqual(stored.password_hash, "password123");

  const duplicate = await request("/api/auth/register", {
    method: "POST",
    body: { email: "test@example.com", password: "anotherpassword" },
  });
  assert.equal(duplicate.response.status, 409);

  const me = await request("/api/auth/me", { cookieValue: userACookie });
  assert.equal(me.response.status, 200);
  assert.equal(me.body.user.id, userAId);
  assert.equal(me.body.user.email, "test@example.com");
});

test("login checks the password and issues a separate session", async () => {
  const wrong = await request("/api/auth/login", { method: "POST", body: { email: "test@example.com", password: "wrong-password" } });
  assert.equal(wrong.response.status, 401);
  assert.match(wrong.body.error, /invalid email or password/i);

  const unknown = await request("/api/auth/login", { method: "POST", body: { email: "nobody@example.com", password: "password123" } });
  assert.equal(unknown.response.status, 401);

  const ok = await request("/api/auth/login", { method: "POST", body: { email: "TEST@example.com", password: "password123" } });
  assert.equal(ok.response.status, 200);
  assert.equal(ok.body.user.id, userAId);
  userALoginCookie = sessionCookie(ok.response).pair;
  assert.match(userALoginCookie, /^moodify_session=[a-f0-9]{64}$/);
  assert.notEqual(userALoginCookie, userACookie, "each login gets a fresh session token");
});

test("watchlist supports create, list, merge, delete and per-user isolation", async () => {
  const badType = await request("/api/me/watchlist/book/1", { method: "PUT", cookieValue: userACookie, body: { title: "Nope" } });
  assert.equal(badType.response.status, 400);

  const missingTitle = await request("/api/me/watchlist/movie/1", { method: "PUT", cookieValue: userACookie, body: { overview: "No title" } });
  assert.equal(missingTitle.response.status, 400);

  const saved = await request("/api/me/watchlist/movie/157336", {
    method: "PUT",
    cookieValue: userACookie,
    body: {
      media_type: "movie",
      id: 157336,
      title: "Interstellar",
      year: "2014",
      poster_path: "/interstellar.jpg",
      overview: "Space and time.",
      vote_average: 8.7,
    },
  });
  assert.equal(saved.response.status, 204);

  const list = await request("/api/me/watchlist", { cookieValue: userACookie });
  assert.equal(list.response.status, 200);
  assert.equal(list.body.items.length, 1);
  const movie = list.body.items[0];
  assert.equal(movie.id, 157336);
  assert.equal(movie.media_type, "movie");
  assert.equal(movie.title, "Interstellar");
  assert.equal(movie.year, "2014");
  assert.equal(movie.poster_path, "/interstellar.jpg");
  assert.equal(movie.vote_average, 8.7);
  assert.match(movie.saved_at, /^\d{4}-\d{2}-\d{2}T/);

  const merged = await request("/api/me/watchlist/merge", {
    method: "POST",
    cookieValue: userACookie,
    body: {
      items: [
        { media_type: "movie", id: 157336, title: "Interstellar (duplicate should be ignored)" },
        { media_type: "tv", id: 1396, title: "Breaking Bad", year: "2008", poster_path: "/bb.jpg", vote_average: 8.9 },
        { media_type: "book", id: 99, title: "Invalid item is skipped" },
        { media_type: "movie", id: 0, title: "Invalid id is skipped" },
      ],
    },
  });
  assert.equal(merged.response.status, 200);
  assert.equal(merged.body.items.length, 2);
  assert.ok(merged.body.items.some((item) => item.title === "Interstellar"), "merge keeps the existing row");
  assert.ok(merged.body.items.some((item) => item.id === 1396 && item.media_type === "tv"));

  const tooMany = await request("/api/me/watchlist/merge", {
    method: "POST",
    cookieValue: userACookie,
    body: { items: Array.from({ length: 201 }, (_, index) => ({ media_type: "movie", id: index + 1, title: `Title ${index}` })) },
  });
  assert.equal(tooMany.response.status, 400);

  // A second user starts with an empty watchlist and cannot see or alter user A's items.
  const second = await request("/api/auth/register", {
    method: "POST",
    body: { email: "second@example.com", password: "password456", name: "Second User" },
  });
  assert.equal(second.response.status, 201);
  userBCookie = sessionCookie(second.response).pair;
  assert.equal((await request("/api/me/watchlist", { cookieValue: userBCookie })).body.items.length, 0);
  await request("/api/me/watchlist/movie/900", { method: "PUT", cookieValue: userBCookie, body: { title: "B's film" } });
  assert.equal((await request("/api/me/watchlist", { cookieValue: userBCookie })).body.items.length, 1);
  assert.equal((await request("/api/me/watchlist", { cookieValue: userACookie })).body.items.length, 2);

  // Logging user B out invalidates that session only.
  const logoutB = await request("/api/auth/logout", { method: "POST", cookieValue: userBCookie });
  assert.equal(logoutB.response.status, 200);
  assert.match(logoutB.response.headers.getSetCookie().join(";"), /moodify_session=;/);
  assert.equal((await request("/api/me/watchlist", { cookieValue: userBCookie })).response.status, 401);

  const removed = await request("/api/me/watchlist/movie/157336", { method: "DELETE", cookieValue: userACookie });
  assert.equal(removed.response.status, 204);
  const afterDelete = await request("/api/me/watchlist", { cookieValue: userACookie });
  assert.deepEqual(afterDelete.body.items.map((item) => item.id), [1396]);

  const badDelete = await request("/api/me/watchlist/movie/abc", { method: "DELETE", cookieValue: userACookie });
  assert.equal(badDelete.response.status, 400);
});

test("mood check-ins are deduplicated, summarised and validated", async () => {
  const badMood = await request("/api/me/history/mood", { method: "POST", cookieValue: userACookie, body: { mood: "sleepy" } });
  assert.equal(badMood.response.status, 400);

  const first = await request("/api/me/history/mood", { method: "POST", cookieValue: userACookie, body: { mood: "happy" } });
  assert.equal(first.response.status, 200);
  assert.deepEqual(first.body, { recorded: true, mood: "Happy" });

  const repeated = await request("/api/me/history/mood", { method: "POST", cookieValue: userACookie, body: { mood: "HAPPY" } });
  assert.equal(repeated.body.recorded, false, "same mood within 15 minutes is collapsed");

  const chill = await request("/api/me/history/mood", { method: "POST", cookieValue: userACookie, body: { mood: "chill" } });
  assert.equal(chill.body.recorded, true);

  const happyAgain = await request("/api/me/history/mood", { method: "POST", cookieValue: userACookie, body: { mood: "happy" } });
  assert.equal(happyAgain.body.recorded, true);

  const history = await request("/api/me/history", { cookieValue: userACookie });
  assert.equal(history.response.status, 200);
  assert.equal(history.body.moods.length, 3);
  assert.deepEqual(history.body.moods.map((row) => row.mood), ["Happy", "Chill", "Happy"]);
  assert.deepEqual(history.body.moodSummary, [
    { mood: "Happy", count: 2 },
    { mood: "Chill", count: 1 },
  ]);
  assert.equal(history.body.stats.moodCheckins, 3);
  assert.equal(history.body.stats.topMood, "Happy");
  assert.equal(history.body.stats.titlesViewed, 0);
  assert.equal(history.body.stats.savedCount, 1);
});

test("opening details records view history for signed-in users only", async () => {
  process.env.TMDB_API_KEY = "test-key";
  mockUpstream(async (url) => {
    if (url.pathname === "/3/movie/550/videos") return jsonResponse({ results: [] });
    if (url.pathname === "/3/movie/550/recommendations") return jsonResponse({ results: [] });
    if (url.pathname === "/3/movie/550") {
      return jsonResponse({
        id: 550,
        title: "Fight Club",
        release_date: "1999-10-15",
        poster_path: "/fc.jpg",
        overview: "First rule.",
        vote_average: 8.4,
        credits: { cast: [] },
      });
    }
    return jsonResponse({}, 404);
  });

  const anonymous = await request("/api/details/movie/550");
  assert.equal(anonymous.response.status, 200);
  assert.equal(anonymous.response.headers.get("cache-control"), "public, max-age=300", "guest responses can be cached");
  const before = await request("/api/me/history", { cookieValue: userACookie });
  assert.equal(before.body.stats.titlesViewed, 0, "guest views are not stored");

  const firstView = await request("/api/details/movie/550", { cookieValue: userACookie });
  assert.equal(firstView.response.status, 200);
  assert.equal(firstView.response.headers.get("cache-control"), "private, no-store", "signed-in views bypass the browser cache so every open is recorded");
  const secondView = await request("/api/details/movie/550", { cookieValue: userALoginCookie });
  assert.equal(secondView.response.status, 200);

  const history = await request("/api/me/history", { cookieValue: userACookie });
  assert.equal(history.body.views.length, 1);
  assert.equal(history.body.views[0].id, 550);
  assert.equal(history.body.views[0].title, "Fight Club");
  assert.equal(history.body.views[0].year, "1999");
  assert.equal(history.body.views[0].view_count, 2);
  assert.equal(history.body.views[0].media_type, "movie");
  assert.equal(history.body.stats.titlesViewed, 1);

  const limited = await request("/api/me/history?limit=0", { cookieValue: userACookie });
  assert.equal(limited.response.status, 200);
  assert.equal(limited.body.moods.length, 1, "limit is clamped to at least 1");

  restoreFetch();
  process.env.TMDB_API_KEY = "";
});

test("clearing history removes mood and view entries but keeps the watchlist", async () => {
  assert.equal((await request("/api/me/history", { method: "DELETE" })).response.status, 401);

  const cleared = await request("/api/me/history", { method: "DELETE", cookieValue: userACookie });
  assert.equal(cleared.response.status, 200);
  assert.deepEqual(cleared.body, { ok: true });

  const history = await request("/api/me/history", { cookieValue: userACookie });
  assert.deepEqual(history.body.moods, []);
  assert.deepEqual(history.body.views, []);
  assert.deepEqual(history.body.moodSummary, []);
  assert.deepEqual(history.body.stats, { moodCheckins: 0, titlesViewed: 0, savedCount: 1, topMood: null });

  const watchlist = await request("/api/me/watchlist", { cookieValue: userACookie });
  assert.deepEqual(watchlist.body.items.map((item) => item.id), [1396]);
});

test("malformed JSON is rejected with a JSON error", async () => {
  const badJson = await request("/api/auth/login", { method: "POST", body: '{"email": "broken"' });
  assert.equal(badJson.response.status, 400);
  assert.deepEqual(badJson.body, { error: "Invalid JSON body." });
});

test("logout invalidates only the session it was called with", async () => {
  const logout = await request("/api/auth/logout", { method: "POST", cookieValue: userACookie });
  assert.equal(logout.response.status, 200);
  assert.deepEqual(logout.body, { ok: true });

  const me = await request("/api/auth/me", { cookieValue: userACookie });
  assert.deepEqual(me.body, { user: null });
  assert.equal((await request("/api/me/watchlist", { cookieValue: userACookie })).response.status, 401);
  assert.equal((await request("/api/me/history/mood", { method: "POST", cookieValue: userACookie, body: { mood: "happy" } })).response.status, 401);

  const otherSession = await request("/api/auth/me", { cookieValue: userALoginCookie });
  assert.equal(otherSession.body.user.id, userAId, "a separate login session stays valid");

  await request("/api/auth/logout", { method: "POST", cookieValue: userALoginCookie });
  assert.deepEqual((await request("/api/auth/me", { cookieValue: userALoginCookie })).body, { user: null });
});

test("password change verifies the current password, rotates the session and signs out other devices", async () => {
  const created = await request("/api/auth/register", { method: "POST", body: { email: "pwchange@example.com", password: "password123", name: "Password Tester" } });
  assert.equal(created.response.status, 201);
  const firstCookie = sessionCookie(created.response).pair;

  const secondLogin = await request("/api/auth/login", { method: "POST", body: { email: "pwchange@example.com", password: "password123" } });
  assert.equal(secondLogin.response.status, 200);
  const secondCookie = sessionCookie(secondLogin.response).pair;

  assert.equal((await request("/api/me/password", { method: "POST" })).response.status, 401);

  const missingCurrent = await request("/api/me/password", { method: "POST", cookieValue: firstCookie, body: { newPassword: "newpassword456" } });
  assert.equal(missingCurrent.response.status, 400);

  const wrongCurrent = await request("/api/me/password", { method: "POST", cookieValue: firstCookie, body: { currentPassword: "wrong-password", newPassword: "newpassword456" } });
  assert.equal(wrongCurrent.response.status, 400);
  assert.match(wrongCurrent.body.error, /current password is incorrect/i);

  const shortNew = await request("/api/me/password", { method: "POST", cookieValue: firstCookie, body: { currentPassword: "password123", newPassword: "short" } });
  assert.equal(shortNew.response.status, 400);

  const samePassword = await request("/api/me/password", { method: "POST", cookieValue: firstCookie, body: { currentPassword: "password123", newPassword: "password123" } });
  assert.equal(samePassword.response.status, 400);
  assert.match(samePassword.body.error, /different/i);

  const changed = await request("/api/me/password", { method: "POST", cookieValue: firstCookie, body: { currentPassword: "password123", newPassword: "newpassword456" } });
  assert.equal(changed.response.status, 200);
  assert.deepEqual(changed.body, { ok: true });
  const freshCookie = sessionCookie(changed.response).pair;
  assert.match(freshCookie, /^moodify_session=[a-f0-9]{64}$/);
  assert.notEqual(freshCookie, firstCookie);
  assert.notEqual(freshCookie, secondCookie);

  // Both old sessions are gone; the freshly issued cookie works.
  assert.equal((await request("/api/me/watchlist", { cookieValue: firstCookie })).response.status, 401);
  assert.equal((await request("/api/me/watchlist", { cookieValue: secondCookie })).response.status, 401);
  assert.equal((await request("/api/me/watchlist", { cookieValue: freshCookie })).response.status, 200);
  assert.equal((await request("/api/auth/me", { cookieValue: freshCookie })).body.user.email, "pwchange@example.com");

  const oldPassword = await request("/api/auth/login", { method: "POST", body: { email: "pwchange@example.com", password: "password123" } });
  assert.equal(oldPassword.response.status, 401);
  const newPassword = await request("/api/auth/login", { method: "POST", body: { email: "pwchange@example.com", password: "newpassword456" } });
  assert.equal(newPassword.response.status, 200);
});

test("deleting an account requires the password and removes every stored record", async () => {
  const created = await request("/api/auth/register", { method: "POST", body: { email: "delete@example.com", password: "password123", name: "Delete Tester" } });
  assert.equal(created.response.status, 201);
  const userId = created.body.user.id;
  const cookie = sessionCookie(created.response).pair;

  assert.equal((await request("/api/me/watchlist/movie/42", { method: "PUT", cookieValue: cookie, body: { title: "Kept until deletion", year: "2020" } })).response.status, 204);
  assert.equal((await request("/api/me/history/mood", { method: "POST", cookieValue: cookie, body: { mood: "chill" } })).response.status, 200);
  await db.recordView(userId, { mediaType: "movie", tmdbId: 42, title: "Kept until deletion", year: "2020", posterPath: null, overview: "", voteAverage: 7 });

  assert.equal((await request("/api/me", { method: "DELETE" })).response.status, 401);
  const noPassword = await request("/api/me", { method: "DELETE", cookieValue: cookie, body: {} });
  assert.equal(noPassword.response.status, 400);
  const wrongPassword = await request("/api/me", { method: "DELETE", cookieValue: cookie, body: { password: "wrong-password" } });
  assert.equal(wrongPassword.response.status, 400);
  assert.match(wrongPassword.body.error, /password is incorrect/i);
  assert.equal((await request("/api/me/history", { cookieValue: cookie })).body.stats.moodCheckins, 1, "failed attempts keep the account");

  const deleted = await request("/api/me", { method: "DELETE", cookieValue: cookie, body: { password: "password123" } });
  assert.equal(deleted.response.status, 200);
  assert.deepEqual(deleted.body, { ok: true });
  assert.match(deleted.response.headers.getSetCookie().join(";"), /moodify_session=;/);
  assert.deepEqual((await request("/api/auth/me", { cookieValue: cookie })).body, { user: null });
  assert.equal((await request("/api/me/watchlist", { cookieValue: cookie })).response.status, 401);

  const rowsFor = (table) => db.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(userId).n;
  assert.equal(rowsFor("sessions"), 0);
  assert.equal(rowsFor("watchlist"), 0);
  assert.equal(rowsFor("mood_history"), 0);
  assert.equal(rowsFor("view_history"), 0);
  assert.equal(await db.findUserByEmail("delete@example.com"), null);

  assert.equal((await request("/api/auth/login", { method: "POST", body: { email: "delete@example.com", password: "password123" } })).response.status, 401);
  const registeredAgain = await request("/api/auth/register", { method: "POST", body: { email: "delete@example.com", password: "password123", name: "New Owner" } });
  assert.equal(registeredAgain.response.status, 201, "the email can be used again after deletion");
});

test("watchlist is capped per account and still allows updating existing titles", async () => {
  const created = await request("/api/auth/register", { method: "POST", body: { email: "cap@example.com", password: "password123", name: "Cap Tester" } });
  assert.equal(created.response.status, 201);
  const cookie = sessionCookie(created.response).pair;
  const batch = (start, count) => Array.from({ length: count }, (_, index) => ({ media_type: "movie", id: start + index, title: `Title ${start + index}`, year: "2020" }));

  assert.equal((await request("/api/me/watchlist/merge", { method: "POST", cookieValue: cookie, body: { items: batch(1, 200) } })).body.items.length, 200);
  assert.equal((await request("/api/me/watchlist/merge", { method: "POST", cookieValue: cookie, body: { items: batch(201, 200) } })).body.items.length, 400);
  assert.equal((await request("/api/me/watchlist/merge", { method: "POST", cookieValue: cookie, body: { items: batch(401, 150) } })).body.items.length, db.MAX_WATCHLIST_ITEMS);

  const overCap = await request("/api/me/watchlist/movie/999999", { method: "PUT", cookieValue: cookie, body: { title: "One too many" } });
  assert.equal(overCap.response.status, 400);
  assert.match(overCap.body.error, /full/i);

  const updated = await request("/api/me/watchlist/movie/1", { method: "PUT", cookieValue: cookie, body: { title: "Updated title", year: "2021" } });
  assert.equal(updated.response.status, 204, "existing titles can still be updated at the cap");

  const mergeOverCap = await request("/api/me/watchlist/merge", { method: "POST", cookieValue: cookie, body: { items: [{ media_type: "movie", id: 999998, title: "Beyond cap" }] } });
  assert.equal(mergeOverCap.response.status, 200);
  assert.equal(mergeOverCap.body.items.length, db.MAX_WATCHLIST_ITEMS);
  assert.equal(mergeOverCap.body.items.some((item) => item.id === 999998), false);
});

test("account export returns all stored data without password material", async () => {
  const created = await request("/api/auth/register", { method: "POST", body: { email: "export@example.com", password: "password123", name: "Export Tester" } });
  assert.equal(created.response.status, 201);
  const cookie = sessionCookie(created.response).pair;
  const userId = created.body.user.id;

  assert.equal((await request("/api/me/export")).response.status, 401);

  assert.equal((await request("/api/me/watchlist/movie/7", { method: "PUT", cookieValue: cookie, body: { title: "Exported Film", year: "2021" } })).response.status, 204);
  assert.equal((await request("/api/me/history/mood", { method: "POST", cookieValue: cookie, body: { mood: "hyped" } })).response.status, 200);
  await db.recordView(userId, { mediaType: "movie", tmdbId: 8, title: "Exported View", year: "2022", posterPath: null, overview: "", voteAverage: 8.1 });

  const exported = await request("/api/me/export", { cookieValue: cookie });
  assert.equal(exported.response.status, 200);
  assert.match(exported.response.headers.get("cache-control"), /no-store/);
  assert.equal(exported.body.account.email, "export@example.com");
  assert.equal(exported.body.account.name, "Export Tester");
  assert.ok(exported.body.account.createdAt);
  assert.equal(exported.body.watchlist.length, 1);
  assert.equal(exported.body.watchlist[0].title, "Exported Film");
  assert.equal(exported.body.moodCheckins.length, 1);
  assert.equal(exported.body.moodCheckins[0].mood, "Hyped");
  assert.equal(exported.body.viewHistory.length, 1);
  assert.equal(exported.body.viewHistory[0].title, "Exported View");
  const text = JSON.stringify(exported.body);
  assert.doesNotMatch(text, /password/i, "no password hash or field names leak into the export");
  assert.doesNotMatch(text, /scrypt/i);
});

test("cross-site state-changing API requests are blocked", async () => {
  const blocked = await request("/api/auth/login", {
    method: "POST",
    body: { email: "test@example.com", password: "password123" },
    headers: { "sec-fetch-site": "cross-site" },
  });
  assert.equal(blocked.response.status, 403);
  assert.match(blocked.body.error, /cross-site/i);

  const sameOrigin = await request("/api/auth/login", {
    method: "POST",
    body: { email: "nobody@example.com", password: "wrong-password" },
    headers: { "sec-fetch-site": "same-origin" },
  });
  assert.equal(sameOrigin.response.status, 401, "same-origin requests still reach the route");

  const readOnly = await request("/api/auth/me", { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(readOnly.response.status, 200, "safe GET requests are not blocked");
});
