const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");

// Keep tests offline and deterministic: blank keys before server.js loads dotenv.
process.env.TMDB_API_KEY = "";
process.env.YOUTUBE_API_KEY = "";
process.env.TRUST_PROXY = "";
process.env.YOUTUBE_DAILY_SEARCH_BUDGET = "";
process.env.DATABASE_PATH = ":memory:";
process.env.DATABASE_URL = "";
process.env.POSTGRES_URL = "";

const app = require("../server");

const realFetch = globalThis.fetch;
let baseUrl = "";
let server;

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

// Route local test-client requests to the real server; everything else is mocked.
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

async function getJson(path) {
  const response = await realFetch(baseUrl + path);
  let body = null;
  try {
    body = await response.json();
  } catch {
    /* non-JSON response */
  }
  return { response, body };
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

test("health endpoint reports key status without leaking keys", async () => {
  const { response, body } = await getJson("/api/health");
  assert.equal(response.status, 200);
  assert.deepEqual(body, { ok: true, tmdbKeyConfigured: false, youtubeKeyConfigured: false, database: "sqlite" });
});

test("page is served with a strict CSP, external assets and no AI branding", async () => {
  const response = await realFetch(`${baseUrl}/`);
  const html = await response.text();
  const csp = response.headers.get("content-security-policy") || "";

  assert.equal(response.status, 200);
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self' https:\/\/www\.youtube\.com https:\/\/cdn\.jsdelivr\.net/);
  assert.match(csp, /style-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline/);
  assert.equal(response.headers.get("x-powered-by"), null);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");

  assert.match(html, /<link rel="stylesheet" href="\/styles\.css">/);
  assert.match(html, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml">/);
  assert.match(html, /<script src="\/app\.js" defer><\/script>/);
  assert.doesNotMatch(html, /<script[^>]+face-api/i, "the optional expression library is loaded on demand, not on every page view");
  assert.doesNotMatch(html, /<style[\s>]/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, "no inline event handlers");
  assert.doesNotMatch(html, /Moodify AI|\bAI\b/, "no AI branding in the UI");
  assert.match(html, /<title>Moodify — Find your next feeling<\/title>/);
  assert.match(html, /id="accountBtn"/);
  assert.match(html, /id="accountModal"/);
  assert.match(html, /id="historyArea"/);
  assert.match(html, /id="resultHead"/);
  assert.match(html, /class="brandmark"/, "the header shows the brand logo");
  assert.match(html, /class="hero-emblem"/, "the hero shows the brand logo");
  assert.match(html, /id="shareMood"/);
  assert.match(html, /id="surpriseBtn"/);
  assert.match(html, /id="exportDataBtn"/);
  assert.doesNotMatch(html, /onclick=|onsubmit=/i, "account and history controls are wired in app.js");
});

test("styles and app script are served and contain no inline-style attributes", async () => {
  const css = await realFetch(`${baseUrl}/styles.css`);
  const js = await realFetch(`${baseUrl}/app.js`);
  const jsText = await js.text();

  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type"), /text\/css/);
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type"), /javascript/);

  const icon = await realFetch(`${baseUrl}/favicon.svg`);
  assert.equal(icon.status, 200);
  assert.match(icon.headers.get("content-type"), /image\/svg\+xml/);

  assert.doesNotMatch(jsText, /\son(?:error|click|load)\s*=\s*["']/);
  assert.doesNotMatch(jsText, /style=\\?"/);
  assert.doesNotMatch(jsText, /@master\/weights/);
  assert.match(jsText, /face-api\.js@0\.22\.2\/weights/);
  assert.match(jsText, /\/api\/auth\/login/);
  assert.match(jsText, /\/api\/me\/watchlist\/merge/);
  assert.match(jsText, /\/api\/me\/history/);
});

test("unknown API routes return JSON 404", async () => {
  const { response, body } = await getJson("/api/does-not-exist");
  assert.equal(response.status, 404);
  assert.deepEqual(body, { error: "API route not found." });
});

test("input validation rejects bad mood, type, query and id", async () => {
  restoreFetch();
  assert.equal((await getJson("/api/recommendations?mood=nope&type=movie")).response.status, 400);
  assert.equal((await getJson("/api/recommendations?mood=chill&type=book")).response.status, 400);
  assert.equal((await getJson("/api/search?q=a")).response.status, 400);
  assert.equal((await getJson("/api/search?q=hello&type=book")).response.status, 400);
  assert.equal((await getJson("/api/details/movie/abc")).response.status, 400);
  assert.equal((await getJson("/api/details/book/1")).response.status, 400);
});

test("recommendations sample multiple TMDB pages and deduplicate results", async () => {
  process.env.TMDB_API_KEY = "test-key";
  const calls = [];
  mockUpstream(async (url) => {
    calls.push(url);
    const page = Number(url.searchParams.get("page"));
    return jsonResponse({
      total_pages: 10,
      results: [
        { id: 1, title: "Shared" },
        { id: page + 10, title: `Page ${page} pick` },
      ],
    });
  });

  const { response, body } = await getJson("/api/recommendations?mood=chill&type=movie");
  assert.equal(response.status, 200);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((url) => url.pathname === "/3/discover/movie"));
  assert.ok(calls.every((url) => url.searchParams.get("with_genres") === "35,10751"));
  assert.ok(calls.every((url) => url.searchParams.get("vote_count.gte") === "100"));
  assert.ok(calls.every((url) => ["popularity.desc", "vote_average.desc", "vote_count.desc"].includes(url.searchParams.get("sort_by"))));
  const ids = body.results.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, "results are unique");
  assert.ok(ids.includes(1));
  restoreFetch();
});

test("recommendations never request pages past total_pages", async () => {
  const calls = [];
  mockUpstream(async (url) => {
    calls.push(url);
    return jsonResponse({ total_pages: 1, results: [{ id: 7, name: "Only show" }] });
  });

  const { response, body } = await getJson("/api/recommendations?mood=romantic&type=tv");
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].searchParams.get("page"), "1");
  assert.equal(calls[0].searchParams.get("with_genres"), "10766");
  assert.equal(calls[0].searchParams.get("vote_count.gte"), "50");
  assert.equal(body.results.length, 1);
  restoreFetch();
});

test("search filters out people results", async () => {
  mockUpstream(async () => jsonResponse({ results: [{ id: 1, media_type: "movie", title: "Film" }, { id: 2, media_type: "person", name: "Actor" }, { id: 3, media_type: "tv", name: "Show" }] }));
  const { response, body } = await getJson("/api/search?q=test&type=multi");
  assert.equal(response.status, 200);
  assert.deepEqual(body.results.map((item) => item.id), [1, 3]);
  restoreFetch();
});

test("details route combines details, videos, recommendations and region watch providers", async () => {
  mockUpstream(async (url) => {
    if (url.pathname.endsWith("/videos")) return jsonResponse({ results: [{ key: "abc", site: "YouTube", type: "Trailer" }] });
    if (url.pathname.endsWith("/recommendations")) return jsonResponse({ results: [{ id: 9, title: "Suggested" }] });
    if (url.pathname === "/3/movie/55") {
      assert.match(url.searchParams.get("append_to_response") || "", /credits/);
      assert.match(url.searchParams.get("append_to_response") || "", /watch\/providers/);
      return jsonResponse({
        id: 55,
        title: "Film",
        credits: { cast: [] },
        "watch/providers": {
          results: {
            IN: {
              link: "https://www.themoviedb.org/movie/55/watch?locale=IN",
              flatrate: [
                { provider_id: 8, provider_name: "Netflix", logo_path: "/netflix.jpg" },
                { provider_id: 9, provider_name: "Odd Logo", logo_path: "https://evil.example/x.png" },
              ],
              rent: [{ provider_id: 2, provider_name: "Apple TV", logo_path: "/apple.jpg" }],
            },
            US: { flatrate: [{ provider_id: 10, provider_name: "US Only", logo_path: "/us.jpg" }] },
            LK: { flatrate: [{ provider_id: 11, provider_name: "Unconfigured region", logo_path: "/lk.jpg" }] },
          },
        },
      });
    }
    return jsonResponse({}, 404);
  });
  const { response, body } = await getJson("/api/details/movie/55");
  assert.equal(response.status, 200);
  assert.equal(body.details.id, 55);
  assert.equal(body.videos[0].key, "abc");
  assert.equal(body.recommendations[0].id, 9);
  assert.equal(body.details["watch/providers"], undefined, "the raw provider block is stripped from details");
  assert.equal(body.watchProviders.region, "IN");
  assert.equal(body.watchProviders.flatrate.length, 2);
  assert.deepEqual(body.watchProviders.flatrate[0], { id: 8, name: "Netflix", logoPath: "/netflix.jpg" });
  assert.equal(body.watchProviders.flatrate[1].logoPath, null, "non-relative logo paths are dropped");
  assert.equal(body.watchProviders.rent[0].name, "Apple TV");
  assert.equal(body.watchProviders.buy.length, 0);
  assert.equal(body.watchProviders.link, "https://www.themoviedb.org/movie/55/watch?locale=IN");
  restoreFetch();
});

test("details route returns empty watch providers when TMDB has no block for the region", async () => {
  mockUpstream(async (url) => {
    if (url.pathname.endsWith("/videos")) return jsonResponse({ results: [] });
    if (url.pathname.endsWith("/recommendations")) return jsonResponse({ results: [] });
    if (url.pathname === "/3/tv/77") return jsonResponse({ id: 77, name: "Show", "watch/providers": { results: { US: { flatrate: [{ provider_id: 1, provider_name: "US Only", logo_path: "/us.jpg" }] } } } });
    return jsonResponse({}, 404);
  });
  const { response, body } = await getJson("/api/details/tv/77");
  assert.equal(response.status, 200);
  assert.deepEqual(body.watchProviders, { region: "IN", link: null, flatrate: [], free: [], rent: [], buy: [] });
  restoreFetch();
});

test("music route requires a YouTube key and validates mood", async () => {
  restoreFetch();
  const missing = await getJson("/api/music?mood=chill");
  assert.equal(missing.response.status, 503);

  process.env.YOUTUBE_API_KEY = "test-key";
  const badMood = await getJson("/api/music?mood=nope");
  assert.equal(badMood.response.status, 400);
});

test("music route maps results, caches repeats and rotates variants", async () => {
  process.env.YOUTUBE_API_KEY = "test-key";
  let upstreamCalls = 0;
  mockUpstream(async (url) => {
    upstreamCalls += 1;
    assert.equal(url.hostname, "www.googleapis.com");
    assert.equal(url.searchParams.get("videoEmbeddable"), "true");
    assert.equal(url.searchParams.get("videoCategoryId"), "10");
    return jsonResponse({
      nextPageToken: "next-token",
      items: [
        { id: { videoId: "vid1" }, snippet: { title: "Song one", channelTitle: "Artist A", thumbnails: { medium: { url: "https://i.ytimg.com/1.jpg" } } } },
        { id: { channelId: "not-a-video" }, snippet: { title: "Broken" } },
        { id: { videoId: "vid2" }, snippet: { title: "Song two", channelTitle: "Artist B" } },
      ],
    });
  });

  const first = await getJson("/api/music?mood=chill&variant=0&order=relevance");
  assert.equal(first.response.status, 200);
  assert.equal(first.body.results.length, 2);
  assert.deepEqual(first.body.results[0], { videoId: "vid1", title: "Song one", artist: "Artist A", thumbnail: "https://i.ytimg.com/1.jpg" });
  assert.equal(first.body.nextPageToken, "next-token");
  assert.equal(first.body.variant, 0);
  assert.equal(first.body.variantCount, 3);
  assert.equal(first.body.order, "relevance");
  assert.equal(upstreamCalls, 1);

  const cached = await getJson("/api/music?mood=chill&variant=0&order=relevance");
  assert.equal(cached.response.status, 200);
  assert.equal(upstreamCalls, 1, "second identical request is served from cache");

  const rotated = await getJson("/api/music?mood=chill&variant=1&order=viewCount");
  assert.equal(rotated.response.status, 200);
  assert.equal(rotated.body.variant, 1);
  assert.equal(rotated.body.order, "viewCount");
  assert.equal(upstreamCalls, 2);
  restoreFetch();
});

test("music route reports YouTube quota exhaustion as 429", async () => {
  process.env.YOUTUBE_API_KEY = "test-key";
  mockUpstream(async () => jsonResponse({ error: { errors: [{ reason: "quotaExceeded" }] } }, 403));
  const first = await getJson("/api/music?mood=happy&variant=0&order=relevance");
  assert.equal(first.response.status, 429);
  assert.match(first.body.error, /quota/i);

  // The local daily budget guard now short-circuits further upstream calls.
  const second = await getJson("/api/music?mood=bored&variant=0&order=relevance");
  assert.equal(second.response.status, 429);
  assert.match(second.body.error, /budget/i);
  restoreFetch();
  process.env.YOUTUBE_API_KEY = "";
});
