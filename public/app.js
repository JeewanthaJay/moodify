/* Moodify front-end — plain browser JavaScript, no build step. */
const $ = (id) => document.getElementById(id);

const state = {
  mood: "Chill",
  type: "All",
  mode: "recommendations",
  saved: loadSaved(),
  user: null,
  authMode: "login",
  currentItems: [],
  stream: null,
  expressionTimer: null,
  modelsReady: false,
  suggestedMood: null,
  modelPromise: null,
  seenRecommendations: {},
  seenMusic: {},
};

const moods = {
  Happy: { emoji: "☀️", tagline: "Bright, feel-good energy" },
  Chill: { emoji: "☁️", tagline: "Slow down and settle in" },
  Emotional: { emoji: "🌧️", tagline: "Stories that hit the heart" },
  Hyped: { emoji: "⚡", tagline: "Big energy, big adventures" },
  Romantic: { emoji: "💗", tagline: "Love is in the air" },
  Bored: { emoji: "🪐", tagline: "Surprise me with something new" },
};

const SAVED_KEY = "moodify-saved-v1";

// Shareable mood links: the mood and current tab are mirrored into the URL hash
// (e.g. #mood=happy&type=movies) and restored when the page is opened.
const SHARE_TYPE_SLUGS = { All: "all", Movies: "movies", Series: "series", Music: "music" };

function syncShareHash() {
  const params = new URLSearchParams();
  params.set("mood", state.mood.toLowerCase());
  const slug = SHARE_TYPE_SLUGS[state.type];
  if (slug) params.set("type", slug);
  try {
    history.replaceState(null, "", `#${params.toString()}`);
  } catch {
    /* The History API can be blocked in sandboxed frames; sharing still works without it. */
  }
}

function readShareHash() {
  const raw = String(location.hash || "").replace(/^#/, "");
  if (!raw || raw === "top") return null;
  const params = new URLSearchParams(raw);
  const moodKey = String(params.get("mood") || "").toLowerCase();
  const mood = Object.keys(moods).find((name) => name.toLowerCase() === moodKey) || null;
  const typeSlug = String(params.get("type") || "").toLowerCase();
  const type = Object.keys(SHARE_TYPE_SLUGS).find((name) => SHARE_TYPE_SLUGS[name] === typeSlug) || null;
  return mood || type ? { mood, type } : null;
}

/* ---------- Saved list & helpers ---------- */

function loadSaved() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SAVED_KEY) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function persistSaved() {
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify(state.saved));
  } catch {
    /* Storage can be full or blocked (private mode); the in-memory list still works. */
  }
  $("savedCount").textContent = String(state.saved.length);
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function titleOf(item) {
  return item.title || item.name || "Untitled";
}

function yearOf(item) {
  return (item.release_date || item.first_air_date || "").slice(0, 4) || "Year unknown";
}

function posterUrl(path, size = "w500") {
  return path ? `https://image.tmdb.org/t/p/${size}${path}` : "";
}

function mediaType(item, fallback = "movie") {
  return item.media_type === "tv" || fallback === "tv" ? "tv" : "movie";
}

function savedKey(item, type) {
  return `${type || item.media_type || "movie"}-${item.id}`;
}

// Converts a card/detail item into the compact shape accepted by the account API.
function savedPayload(item) {
  const type = mediaType(item, "movie");
  const yearSource = [item.release_date, item.first_air_date, item.year]
    .map((value) => String(value || "").match(/^(\d{4})/))
    .find(Boolean);
  return {
    media_type: type,
    id: Number(item.id),
    title: titleOf(item),
    poster_path: typeof item.poster_path === "string" ? item.poster_path : null,
    overview: item.overview || "",
    vote_average: Number(item.vote_average || 0) || 0,
    year: yearSource ? yearSource[1] : "",
  };
}

// Converts a watchlist/view-history row from the server back into a card item.
function savedFromServer(row) {
  const type = row.media_type === "tv" ? "tv" : "movie";
  const year = /^\d{4}$/.test(String(row.year || "")) ? String(row.year) : "";
  const dateValue = year ? `${year}-01-01` : "";
  return {
    id: row.tmdb_id ?? row.id,
    media_type: type,
    title: row.title || row.name || "Untitled",
    name: row.name || row.title || "Untitled",
    release_date: type === "movie" ? dateValue : "",
    first_air_date: type === "tv" ? dateValue : "",
    poster_path: row.poster_path || null,
    overview: row.overview || "",
    vote_average: Number(row.vote_average || 0),
    saved_at: row.saved_at || "",
  };
}

function moodApi() {
  return state.mood.toLowerCase();
}

function normalise(item, type) {
  const t = mediaType(item, type);
  return {
    ...item,
    media_type: t,
    displayTitle: titleOf(item, t),
    year: yearOf(item),
    poster: posterUrl(item.poster_path),
    rating: Number(item.vote_average || 0).toFixed(1),
    url: `https://www.themoviedb.org/${t}/${item.id}`,
  };
}

function rememberItem(item) {
  const index = state.currentItems.findIndex((x) => x.id === item.id && x.media_type === item.media_type);
  if (index >= 0) state.currentItems[index] = item;
  else state.currentItems.push(item);
  if (state.currentItems.length > 400) state.currentItems.splice(0, state.currentItems.length - 400);
}

async function api(path, options = {}) {
  const init = { ...options, credentials: "same-origin", headers: { ...(options.headers || {}) } };
  if (init.body !== undefined && !init.headers["Content-Type"]) init.headers["Content-Type"] = "application/json";
  const response = await fetch(path, init);
  let data = {};
  try {
    data = await response.json();
  } catch {
    /* Non-JSON error body. */
  }
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function showStatus(text, isOk = true) {
  $("connectionLabel").textContent = text;
  $("connectionLabel").previousElementSibling.style.background = isOk ? "var(--teal)" : "#ff9b9b";
}

async function checkHealth() {
  try {
    const health = await api("/api/health");
    if (health.tmdbKeyConfigured && health.youtubeKeyConfigured) showStatus("TMDB + Music connected");
    else if (health.tmdbKeyConfigured) showStatus("TMDB connected · Music key missing", false);
    else showStatus("API key missing", false);
  } catch {
    showStatus("Server unavailable", false);
  }
}

/* ---------- Cards ---------- */

function card(item) {
  const x = normalise(item, item.media_type || "movie");
  rememberItem(x);
  const key = savedKey(x, x.media_type);
  const isSaved = state.saved.some((s) => savedKey(s, s.media_type) === key);
  const poster = x.poster
    ? `<img src="${esc(x.poster)}" alt="${esc(x.displayTitle)} poster" loading="lazy">`
    : `<div class="poster-placeholder">${x.media_type === "tv" ? "📺" : "🎬"}</div>`;
  return `<article class="item">
    <div class="poster">${poster}<span class="rating">★ ${x.rating}</span><button class="fav ${isSaved ? "saved" : ""}" type="button" data-fav="${esc(key)}" data-id="${x.id}" data-mediatype="${x.media_type}" aria-label="${isSaved ? "Remove from" : "Save to"} watchlist">${isSaved ? "♥" : "♡"}</button></div>
    <div class="item-body">
      <div class="type">${x.media_type === "tv" ? "Series" : "Movie"}</div>
      <h3>${esc(x.displayTitle)}</h3>
      <div class="meta">${esc(x.year)} · ★ ${x.rating}</div>
      <p>${esc(x.overview || "No overview available yet.")}</p>
      <div class="card-actions">
        <button class="details-btn" type="button" data-details="${x.id}" data-mediatype="${x.media_type}">Details</button>
        <a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">TMDB ↗</a>
      </div>
    </div>
  </article>`;
}

function setLoading(message = "Finding your next favorite…") {
  $("recommendations").innerHTML = `<div class="state-box">${esc(message)}</div>`;
}

function shuffled(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function freshTitles(items, type, count) {
  const key = `${state.mood}:${type}`;
  const seen = new Set(state.seenRecommendations[key] || []);
  let fresh = shuffled(items).filter((item) => !seen.has(`${type}-${item.id}`));
  if (fresh.length < count) {
    state.seenRecommendations[key] = [];
    fresh = shuffled(items);
  }
  const chosen = fresh.slice(0, count);
  state.seenRecommendations[key] = [...(state.seenRecommendations[key] || []), ...chosen.map((item) => `${type}-${item.id}`)];
  return chosen;
}

function setSavedView(active) {
  $("savedToggle").classList.toggle("active", active);
}

function setActiveTab(type) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.type === type));
}

// Pauses background music when the player is about to be hidden, so audio never keeps
// playing without visible controls.
function pauseYoutube() {
  if (!ytReady || !ytPlayer || typeof ytPlayer.pauseVideo !== "function") return;
  try {
    const playerState = typeof ytPlayer.getPlayerState === "function" ? ytPlayer.getPlayerState() : null;
    if (playerState === 1 || playerState === 3) ytPlayer.pauseVideo();
  } catch {
    /* Player may still be loading. */
  }
}

function showRecommendationsSurface() {
  pauseYoutube();
  $("resultHead").classList.remove("hidden");
  $("recommendations").classList.remove("hidden");
  $("musicArea").classList.add("hidden");
  $("historyArea").classList.add("hidden");
}

function showMusicSurface() {
  $("resultHead").classList.remove("hidden");
  $("recommendations").classList.add("hidden");
  $("musicArea").classList.remove("hidden");
  $("historyArea").classList.add("hidden");
}

function showHistorySurface() {
  pauseYoutube();
  $("resultHead").classList.add("hidden");
  $("recommendations").classList.add("hidden");
  $("musicArea").classList.add("hidden");
  $("historyArea").classList.remove("hidden");
}

/* ---------- Recommendations ---------- */

// Every new recommendations/search/History/Saved view takes a new token, so a slow
// response from an older view can never overwrite the view the user is looking at now.
let contentRequestId = 0;

async function loadRecommendations() {
  const requestId = ++contentRequestId;
  setSavedView(false);
  if (!["All", "Movies", "Series", "Music"].includes(state.type)) state.type = "All";
  setActiveTab(state.type);
  if (state.type === "Music") {
    state.mode = "extras";
    $("resultTitle").textContent = "Music for your mood";
    $("resultSub").textContent = "Discover fresh, mood-matched music from YouTube without leaving Moodify.";
    $("heroMood").textContent = `${state.mood} mood`;
    $("recommendations").innerHTML = "";
    $("dataBadge").textContent = "● YouTube music discovery";
    showExtras("Music");
    return;
  }

  state.mode = "recommendations";
  const moodName = state.mood.toLowerCase();
  $("resultTitle").textContent = state.type === "All" ? `Your ${moodName} mix` : state.type === "Movies" ? `${state.mood} movies` : `${state.mood} series`;
  $("heroMood").textContent = `${state.mood} mood`;
  $("resultSub").textContent = `${moods[state.mood].tagline}. Fresh suggestions selected for this visit.`;
  $("dataBadge").textContent = "● Live TMDB data";
  showRecommendationsSurface();
  setLoading("Finding fresh recommendations for your mood…");

  try {
    let entries = [];
    if (state.type === "Movies") {
      const data = await api(`/api/recommendations?mood=${moodApi()}&type=movie`);
      if (requestId !== contentRequestId) return;
      entries = freshTitles(data.results || [], "movie", 12).map((x) => normalise(x, "movie"));
    } else if (state.type === "Series") {
      const data = await api(`/api/recommendations?mood=${moodApi()}&type=tv`);
      if (requestId !== contentRequestId) return;
      entries = freshTitles(data.results || [], "tv", 12).map((x) => normalise(x, "tv"));
    } else if (state.type === "All") {
      const [movies, tv] = await Promise.all([
        api(`/api/recommendations?mood=${moodApi()}&type=movie`),
        api(`/api/recommendations?mood=${moodApi()}&type=tv`),
      ]);
      if (requestId !== contentRequestId) return;
      entries = [
        ...freshTitles(movies.results || [], "movie", 8).map((x) => normalise(x, "movie")),
        ...freshTitles(tv.results || [], "tv", 4).map((x) => normalise(x, "tv")),
      ];
    } else {
      showExtras(state.type);
      $("recommendations").innerHTML = "";
      $("dataBadge").textContent = "● Curated links";
      return;
    }

    if (!entries.length) {
      $("recommendations").innerHTML = '<div class="state-box">No results found for this mood right now. Try another mood.</div>';
      return;
    }
    $("recommendations").innerHTML = entries.map(card).join("");
    $("dataBadge").textContent = "● Fresh TMDB picks";
  } catch (err) {
    if (requestId !== contentRequestId) return;
    $("recommendations").innerHTML = `<div class="state-box">Could not load TMDB results: ${esc(err.message)}<br><br>Check that the server is running and the API key is configured in <code>.env.local</code>.</div>`;
    $("dataBadge").textContent = "Connection issue";
    showStatus("TMDB unavailable", false);
  }
}

/* ---------- YouTube music ---------- */

let ytPlayer = null;
let ytReady = false;
let currentTrackIndex = 0;
let currentTrackMood = "Chill";
let activeMusicTracks = [];
let musicPageToken = null;
let musicOrder = null;
let musicVariant = null;
let musicVariantCount = 3;
let musicLoading = false;
let musicRequestId = 0;

const musicMoodNames = ["Happy", "Chill", "Emotional", "Hyped", "Romantic", "Bored"];
const musicMoodDescriptions = {
  Happy: "Upbeat pop, dance tracks and feel-good music.",
  Chill: "Relaxing, lo-fi, indie and acoustic discoveries.",
  Emotional: "Emotional pop, soft songs and heartfelt ballads.",
  Hyped: "High-energy rock, EDM and workout-style tracks.",
  Romantic: "Love songs, romantic pop and gentle acoustic music.",
  Bored: "Popular, catchy and trending music discoveries.",
};
const musicOrders = ["relevance", "viewCount", "date"];

let youtubeApiRequested = false;

// The YouTube IFrame API and player are only loaded once the Music tab is opened, so
// visitors who just browse movies never download YouTube code or get YouTube cookies.
function ensureYouTubeApi() {
  if (window.YT && typeof window.YT.Player === "function") {
    if (!ytPlayer) createYouTubePlayer();
    return;
  }
  if (youtubeApiRequested) return;
  youtubeApiRequested = true;
  window.onYouTubeIframeAPIReady = () => {
    youtubeApiRequested = false;
    createYouTubePlayer();
  };
  const script = document.createElement("script");
  script.src = "https://www.youtube.com/iframe_api";
  script.async = true;
  script.addEventListener("error", () => {
    youtubeApiRequested = false;
    $("playState").textContent = "Player unavailable";
    $("feedback").textContent = "Could not load the YouTube player. Check your internet connection and try again.";
  });
  document.head.appendChild(script);
}

function renderMusicPlayer(mood = state.mood) {
  ensureYouTubeApi();
  currentTrackMood = mood;
  activeMusicTracks = [];
  currentTrackIndex = 0;
  musicPageToken = null;
  musicOrder = null;
  musicVariant = null;
  musicVariantCount = 3;
  musicLoading = false;
  musicRequestId++;
  if (ytReady && ytPlayer) ytPlayer.stopVideo();
  if ($("musicSearch")) $("musicSearch").value = "";
  $("musicTrackTitle").textContent = `${mood} discoveries`;
  $("musicTrackDescription").textContent = musicMoodDescriptions[mood] || "Fresh music matched to your mood.";
  $("musicMoodButtons").innerHTML = musicMoodNames
    .map((name) => `<button class="music-mood-btn ${name === mood ? "active" : ""}" type="button" data-music-mood="${name}">${moods[name].emoji} ${name}</button>`)
    .join("");
  $("nowPlayingTitle").textContent = "Choose a song";
  $("nowPlayingArtist").textContent = "Live YouTube music discovery";
  $("playState").textContent = "Searching";
  renderTrackList();
  loadMusicBatch({ append: false });
}

async function loadMusicBatch({ append = false } = {}) {
  if (musicLoading) return;
  const requestId = ++musicRequestId;
  musicLoading = true;
  $("shuffleMusic").disabled = true;
  $("shuffleMusic").textContent = "Searching…";

  if (!append) {
    activeMusicTracks = [];
    currentTrackIndex = 0;
    $("musicTrackList").innerHTML = '<div class="state-box">Searching YouTube for fresh music…</div>';
    $("musicSongCount").textContent = "Searching…";
  } else {
    $("musicSongCount").textContent = "Finding more songs…";
  }

  try {
    const params = new URLSearchParams({ mood: currentTrackMood });
    if (append && musicPageToken) {
      params.set("pageToken", musicPageToken);
      if (musicVariant !== null) params.set("variant", String(musicVariant));
      if (musicOrder) params.set("order", musicOrder);
    } else if (append) {
      params.set("variant", String(musicVariant === null ? 0 : (musicVariant + 1) % (musicVariantCount || 3)));
      params.set("order", musicOrders[(musicOrders.indexOf(musicOrder) + 1 + musicOrders.length) % musicOrders.length]);
    }

    const data = await api(`/api/music?${params.toString()}`);
    if (requestId !== musicRequestId || (currentTrackMood !== state.mood && state.type !== "Music")) return;

    if (Number.isInteger(data.variantCount) && data.variantCount > 0) musicVariantCount = data.variantCount;
    const seen = new Set(state.seenMusic[currentTrackMood] || []);
    const fresh = (data.results || []).filter((track) => track.videoId && !seen.has(track.videoId));
    const mapped = fresh.map((track) => ({
      title: track.title || "Untitled video",
      artist: track.artist || "YouTube creator",
      videoId: track.videoId,
      thumbnail: track.thumbnail || "",
    }));

    activeMusicTracks = append ? [...activeMusicTracks, ...mapped] : mapped;
    state.seenMusic[currentTrackMood] = [...(state.seenMusic[currentTrackMood] || []), ...mapped.map((track) => track.videoId)].slice(-180);
    musicPageToken = data.nextPageToken || null;
    musicOrder = data.order || musicOrder;
    musicVariant = Number.isInteger(data.variant) ? data.variant : musicVariant;
    renderTrackList();
    $("musicTrackDescription").textContent = `${musicMoodDescriptions[currentTrackMood]} Results are discovered live from YouTube.`;

    if (mapped.length) {
      if (!append) {
        currentTrackIndex = 0;
        if (ytReady) {
          playTrack(0, true);
        } else {
          $("nowPlayingTitle").textContent = mapped[0].title;
          $("nowPlayingArtist").textContent = mapped[0].artist;
          $("playState").textContent = "Ready";
        }
      }
      $("feedback").textContent = append ? `${mapped.length} more fresh songs added.` : `Found ${mapped.length} songs for your ${currentTrackMood.toLowerCase()} mood.`;
    } else if (!activeMusicTracks.length) {
      $("musicTrackList").innerHTML = '<div class="state-box">No fresh embeddable music results were found. Try New songs or another mood.</div>';
      $("playState").textContent = "No results";
    } else if (append) {
      $("feedback").textContent = "Those results were already shown. Try New songs again for another search.";
    }
    $("musicSongCount").textContent = `${activeMusicTracks.length} songs${musicPageToken ? " · more available" : ""}`;
  } catch (err) {
    if (requestId === musicRequestId) {
      $("musicTrackList").innerHTML = `<div class="state-box">Could not load music: ${esc(err.message)}<br><br>Check the YouTube API key in <code>.env.local</code>, then restart Moodify.</div>`;
      $("musicSongCount").textContent = "Music search unavailable";
      $("playState").textContent = "Unavailable";
      $("feedback").textContent = "YouTube music search needs a valid API key.";
    }
  } finally {
    if (requestId === musicRequestId) {
      musicLoading = false;
      $("shuffleMusic").disabled = false;
      $("shuffleMusic").textContent = "↻ New songs";
    }
  }
}

function renderTrackList() {
  const tracks = activeMusicTracks;
  const query = ($("musicSearch")?.value || "").trim().toLowerCase();
  const visible = tracks
    .map((track, index) => ({ track, index }))
    .filter(({ track }) => !query || track.title.toLowerCase().includes(query) || track.artist.toLowerCase().includes(query));

  $("musicSongCount").textContent = `${visible.length === tracks.length ? tracks.length : `${visible.length} of ${tracks.length}`} songs${musicPageToken ? " · more available" : ""}`;
  $("musicTrackList").innerHTML = visible.length
    ? visible
        .map(
          ({ track, index }) =>
            `<button class="track-row ${index === currentTrackIndex ? "active" : ""}" type="button" data-track-index="${index}"><span class="track-index">${index === currentTrackIndex ? "♫" : String(index + 1).padStart(2, "0")}</span><span class="track-info"><strong>${esc(track.title)}</strong><small>${esc(track.artist)}</small></span><span class="track-play">${index === currentTrackIndex ? "▶" : "▷"}</span></button>`
        )
        .join("")
    : `<div class="state-box">${tracks.length ? "No songs match that search. Try another title or artist." : "Music suggestions will appear here."}</div>`;
}

function playTrack(index, autoStart = true) {
  const tracks = activeMusicTracks;
  if (!tracks.length) return;
  currentTrackIndex = (index + tracks.length) % tracks.length;
  const track = tracks[currentTrackIndex];
  $("nowPlayingTitle").textContent = track.title;
  $("nowPlayingArtist").textContent = track.artist;
  $("playState").textContent = autoStart ? "Loading" : "Ready";
  $("playPauseTrack").textContent = autoStart && ytReady ? "Ⅱ" : "▶";
  renderTrackList();
  if (ytReady && ytPlayer) {
    if (autoStart) ytPlayer.loadVideoById(track.videoId);
    else ytPlayer.cueVideoById(track.videoId);
  }
}

// Named separately from the global window.onYouTubeIframeAPIReady callback that YouTube
// calls: a top-level function declaration would otherwise become that same property.
function createYouTubePlayer() {
  if (ytPlayer) return;
  ytPlayer = new YT.Player("youtubePlayer", {
    width: "100%",
    height: "100%",
    playerVars: { playsinline: 1, rel: 0, origin: location.origin },
    events: {
      onReady: () => {
        ytReady = true;
        if (activeMusicTracks.length) playTrack(currentTrackIndex, false);
      },
      onStateChange: (event) => {
        if (event.data === YT.PlayerState.PLAYING) {
          $("playState").textContent = "Playing";
          $("playPauseTrack").textContent = "Ⅱ";
        } else if (event.data === YT.PlayerState.PAUSED) {
          $("playState").textContent = "Paused";
          $("playPauseTrack").textContent = "▶";
        } else if (event.data === YT.PlayerState.ENDED) {
          playTrack(currentTrackIndex + 1, true);
        }
      },
      onError: () => {
        $("playState").textContent = "Unavailable";
        $("feedback").textContent = "This YouTube video cannot be embedded or played here. Try another suggestion.";
      },
    },
  });
}

function showExtras(type) {
  if (type !== "Music") return;
  setSavedView(false);
  showMusicSurface();
  $("extraTitle").textContent = "Music for your mood";
  renderMusicPlayer(state.mood);
}

/* ---------- Search ---------- */

async function searchTitles(query) {
  query = query.trim();
  if (query.length < 2) {
    $("feedback").textContent = "Type at least 2 characters to search.";
    return;
  }
  const requestId = ++contentRequestId;
  setSavedView(false);
  state.type = "All";
  setActiveTab("All");
  state.mode = "search";
  $("resultTitle").textContent = `Search results for “${query}”`;
  $("resultSub").textContent = "Live movie and series matches from TMDB.";
  $("dataBadge").textContent = "● Live search";
  showRecommendationsSurface();
  setLoading("Searching movies and series…");
  try {
    const data = await api(`/api/search?q=${encodeURIComponent(query)}&type=multi`);
    if (requestId !== contentRequestId) return;
    const entries = (data.results || []).map((x) => normalise(x, x.media_type || "movie")).filter((x) => x.media_type === "movie" || x.media_type === "tv");
    $("recommendations").innerHTML = entries.length ? entries.map(card).join("") : '<div class="state-box">No matches found. Try a different title.</div>';
  } catch (err) {
    if (requestId !== contentRequestId) return;
    $("recommendations").innerHTML = `<div class="state-box">Search failed: ${esc(err.message)}</div>`;
  }
}

/* ---------- Details modal ---------- */

let lastFocusedElement = null;
let detailRequestId = 0;

// Keeps keyboard and screen-reader focus out of the page behind an open dialog.
function syncModalInert() {
  const detailOpen = $("detailModal").classList.contains("open");
  const accountOpen = $("accountModal").classList.contains("open");
  const shell = document.querySelector("main.shell");
  if (shell) shell.inert = detailOpen || accountOpen;
  $("detailModal").inert = accountOpen && detailOpen;
}

// Keeps Tab / Shift+Tab cycling inside whichever dialog is open.
function trapModalFocus(event) {
  if (event.key !== "Tab") return;
  const modal = $("accountModal").classList.contains("open") ? $("accountModal") : $("detailModal").classList.contains("open") ? $("detailModal") : null;
  if (!modal) return;
  const focusable = Array.from(modal.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), summary, [tabindex]:not([tabindex="-1"])')).filter((el) => el.offsetParent !== null);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === first || !modal.contains(active)) {
      event.preventDefault();
      last.focus();
    }
  } else if (active === last || !modal.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

function openModal() {
  const modal = $("detailModal");
  if (!modal.classList.contains("open")) {
    lastFocusedElement = document.activeElement;
    modal.classList.add("open");
    syncModalInert();
  }
  document.body.style.overflow = "hidden";
  $("closeModal").focus({ preventScroll: true });
}

function closeModal() {
  const modal = $("detailModal");
  if (!modal.classList.contains("open")) return;
  detailRequestId++;
  modal.classList.remove("open");
  syncModalInert();
  if (!$("accountModal").classList.contains("open")) document.body.style.overflow = "";
  if (lastFocusedElement instanceof HTMLElement) lastFocusedElement.focus({ preventScroll: true });
  lastFocusedElement = null;
  // Opening details records a view for signed-in users, so refresh history if it is visible.
  if (state.mode === "history") loadHistory();
}

async function openDetails(type, id) {
  const requestId = ++detailRequestId;
  openModal();
  $("detailContent").innerHTML = '<div class="state-box">Loading title details…</div>';
  try {
    const data = await api(`/api/details/${type}/${id}`);
    if (requestId !== detailRequestId) return;
    const x = data.details;
    const name = titleOf(x, type);
    const videos = data.videos || [];
    const trailer = videos.find((v) => v.site === "YouTube" && v.type === "Trailer") || videos.find((v) => v.site === "YouTube" && ["Teaser", "Clip"].includes(v.type));
    const cast = (x.credits?.cast || []).slice(0, 8);
    const saved = state.saved.some((s) => savedKey(s, type) === `${type}-${id}`);
    const genres = (x.genres || []).map((g) => g.name).join(" · ");
    const runtime = type === "movie" ? (x.runtime ? `${x.runtime} min` : "") : ((x.episode_run_time || [])[0] ? `${x.episode_run_time[0]} min/episode` : "");
    const bg = posterUrl(x.backdrop_path, "w1280") || posterUrl(x.poster_path, "w500");

    // "Where to watch" comes from TMDB's watch/providers block for the server's region.
    const wp = data.watchProviders || {};
    let regionName = wp.region || "";
    if (wp.region) {
      try {
        regionName = new Intl.DisplayNames(["en"], { type: "region" }).of(wp.region) || wp.region;
      } catch {
        /* Older browsers keep the region code. */
      }
    }
    const providerChip = (p) =>
      `<span class="provider-chip">${p.logoPath ? `<img src="${esc(posterUrl(p.logoPath, "w92"))}" alt="" loading="lazy">` : `<span class="provider-fallback" aria-hidden="true">${esc(String(p.name || "?").slice(0, 1))}</span>`}${esc(p.name)}</span>`;
    const providerGroups = [
      ["Stream", wp.flatrate],
      ["Free", wp.free],
      ["Rent", wp.rent],
      ["Buy", wp.buy],
    ].filter(([, list]) => Array.isArray(list) && list.length);
    const providersHtml = providerGroups.length
      ? `<h3 class="detail-section-title">Where to watch${regionName ? `<span class="provider-region">${esc(regionName)}</span>` : ""}</h3><div class="provider-groups">${providerGroups
          .map(([kind, list]) => `<div class="provider-group"><span class="provider-kind">${kind}</span><div class="provider-list">${list.map(providerChip).join("")}</div></div>`)
          .join("")}</div>${wp.link ? `<a class="provider-link" href="${esc(wp.link)}" target="_blank" rel="noopener noreferrer">See all watch options on TMDB ↗</a>` : ""}<p class="small-note provider-note">Streaming availability data is provided by JustWatch through TMDB and can change at any time.</p>`
      : "";

    $("detailContent").innerHTML = `<div class="detail-hero"><div class="detail-heading"><div class="type">${type === "tv" ? "SERIES" : "MOVIE"} · ${esc(yearOf(x))}</div><h2 id="detailTitle">${esc(name)}</h2><p>★ ${Number(x.vote_average || 0).toFixed(1)} / 10 ${genres ? ` · ${esc(genres)}` : ""} ${runtime ? ` · ${esc(runtime)}` : ""}</p></div></div><div class="detail-body"><p>${esc(x.overview || "No description is available for this title.")}</p><div class="detail-actions">${trailer ? `<a class="btn primary" href="https://www.youtube.com/watch?v=${encodeURIComponent(trailer.key)}" target="_blank" rel="noopener noreferrer">▶ Watch trailer</a>` : ""}<a class="btn" href="https://www.themoviedb.org/${type}/${id}" target="_blank" rel="noopener noreferrer">Open on TMDB ↗</a><button class="btn" id="modalSave" type="button">${saved ? "♥ Saved" : "♡ Save title"}</button></div>${providersHtml}${cast.length ? `<h3 class="detail-section-title">Cast</h3><div class="cast-list">${cast.map((c) => `<div class="cast-chip">${esc(c.name)}<small>${esc(c.character || "Cast")}</small></div>`).join("")}</div>` : ""}${(data.recommendations || []).length ? `<h3 class="detail-section-title">You might also like</h3><div class="grid">${data.recommendations.slice(0, 4).map((v) => card({ ...v, media_type: type })).join("")}</div>` : ""}<p class="small-note">Movie and TV metadata provided by TMDB. Moodify does not stream this title.</p></div>`;

    const hero = $("detailContent").querySelector(".detail-hero");
    if (hero && bg) hero.style.backgroundImage = `url("${bg}")`;

    $("modalSave").addEventListener("click", () => {
      toggleSaved({ ...x, media_type: type });
      $("modalSave").textContent = state.saved.some((s) => savedKey(s, type) === `${type}-${id}`) ? "♥ Saved" : "♡ Save title";
    });
  } catch (err) {
    if (requestId !== detailRequestId) return;
    $("detailContent").innerHTML = `<div class="detail-body"><div class="state-box">Could not load details: ${esc(err.message)}</div></div>`;
  }
}

/* ---------- Saved list & card actions ---------- */

function toggleSaved(item) {
  const type = item.media_type || "movie";
  const key = savedKey(item, type);
  const index = state.saved.findIndex((s) => savedKey(s, s.media_type) === key);
  const removing = index >= 0;
  if (removing) {
    state.saved.splice(index, 1);
    $("feedback").textContent = state.user ? "Removed from your watchlist." : "Removed from your saved list.";
  } else {
    state.saved.unshift({ ...item, media_type: type });
    $("feedback").textContent = state.user ? "Saved to your account watchlist." : "Saved on this device. Sign in to sync it to your account.";
  }
  persistSaved();
  if (state.mode === "saved") renderSaved();
  else refreshVisibleFavs();

  if (state.user) {
    const payload = savedPayload(item);
    const request = removing
      ? api(`/api/me/watchlist/${type}/${payload.id}`, { method: "DELETE" })
      : api(`/api/me/watchlist/${type}/${payload.id}`, { method: "PUT", body: JSON.stringify(payload) });
    request.catch(async (err) => {
      if (err.status === 401) {
        handleSessionExpired();
        return;
      }
      $("feedback").textContent = `Could not sync watchlist: ${err.message}`;
      try {
        await syncSavedFromServer();
      } catch {
        /* Keep the local change if the server is unreachable. */
      }
      if (state.mode === "saved") renderSaved();
      else refreshVisibleFavs();
    });
  }
}

function refreshVisibleFavs() {
  document.querySelectorAll("[data-fav]").forEach((btn) => {
    const key = `${btn.dataset.mediatype}-${btn.dataset.id}`;
    const saved = state.saved.some((x) => savedKey(x, x.media_type) === key);
    btn.classList.toggle("saved", saved);
    btn.textContent = saved ? "♥" : "♡";
    btn.setAttribute("aria-label", saved ? "Remove from watchlist" : "Save to watchlist");
  });
}

function renderSaved() {
  contentRequestId++;
  setSavedView(true);
  if (!["All", "Movies", "Series", "Music"].includes(state.type)) state.type = "All";
  setActiveTab(null);
  state.mode = "saved";
  $("resultTitle").textContent = "Your saved list";
  $("resultSub").textContent = state.user ? "Titles saved to your account watchlist." : "Titles you bookmarked on this device. Sign in to sync them across devices.";
  $("dataBadge").textContent = `♡ ${state.saved.length} saved`;
  showRecommendationsSurface();
  $("recommendations").innerHTML = state.saved.length
    ? state.saved.map(card).join("")
    : `<div class="state-box">No saved titles yet. Tap ♡ on a movie or series to keep it here.${state.user ? "" : " <button class=\"btn primary\" type=\"button\" data-action=\"open-account\">Sign in to sync</button>"}</div>`;
}

function savedItemFromButton(btn) {
  const type = btn.dataset.mediatype;
  const id = Number(btn.dataset.id);
  const item = state.currentItems.find((x) => Number(x.id) === id && x.media_type === type);
  if (item) return item;
  const title = btn.closest(".item")?.querySelector("h3")?.textContent;
  return { id, media_type: type, title, name: title, poster_path: null, overview: "" };
}

function handleCardAreaClick(event) {
  const action = event.target.closest("[data-action]");
  if (action) {
    if (action.dataset.action === "open-account") openAccountModal();
    return;
  }
  const fav = event.target.closest("[data-fav]");
  if (fav) {
    toggleSaved(savedItemFromButton(fav));
    return;
  }
  const detail = event.target.closest("[data-details]");
  if (detail) openDetails(detail.dataset.mediatype, detail.dataset.details);
}

/* ---------- Accounts & history ---------- */

let accountLastFocused = null;
let historyRequestId = 0;

function setAuthMessage(text, ok = false) {
  const el = $("authMessage");
  el.textContent = text;
  el.classList.toggle("ok", Boolean(ok));
}

function formatMemberSince(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString(undefined, { year: "numeric", month: "long" });
}

function formatDateTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function updateAccountUI() {
  const signedIn = Boolean(state.user);
  const displayName = signedIn ? String(state.user.name || state.user.email || "Member").trim() : "";
  if (signedIn) {
    const first = displayName.split(/\s+/)[0] || "Member";
    $("accountLabel").textContent = first.length > 14 ? `${first.slice(0, 12)}…` : first;
    $("accountAvatar").textContent = displayName.charAt(0).toUpperCase();
    $("accountBtn").classList.add("signed-in");
    $("accountBtn").setAttribute("aria-label", `Account: ${displayName}`);
  } else {
    $("accountLabel").textContent = "Sign in";
    $("accountAvatar").textContent = "👤";
    $("accountBtn").classList.remove("signed-in");
    $("accountBtn").setAttribute("aria-label", "Sign in or create an account");
  }
  renderAccountModal();
}

function renderAccountModal() {
  const signedIn = Boolean(state.user);
  $("accountForms").classList.toggle("hidden", signedIn);
  $("accountProfile").classList.toggle("hidden", !signedIn);
  $("accountEyebrow").textContent = signedIn ? "SIGNED IN" : "ACCOUNT";
  if (signedIn) {
    const name = String(state.user.name || state.user.email || "Member");
    $("accountModalTitle").textContent = "Your account";
    $("accountIntro").textContent = "Your watchlist, mood check-ins and view history are synced to this account.";
    $("profileAvatar").textContent = name.trim().charAt(0).toUpperCase() || "M";
    $("accountProfileName").textContent = name;
    $("accountProfileEmail").textContent = state.user.email || "";
    const since = formatMemberSince(state.user.createdAt);
    $("accountProfileMeta").textContent = since ? `Member since ${since}` : "";
    return;
  }
  const register = state.authMode === "register";
  $("accountModalTitle").textContent = register ? "Create your Moodify account" : "Sign in to Moodify";
  $("accountIntro").textContent = "Save your watchlist, mood check-ins and viewed titles across devices.";
  $("nameField").classList.toggle("hidden", !register);
  $("authSubmit").textContent = register ? "Create account" : "Sign in";
  $("authHint").textContent = register
    ? "Use at least 8 characters for your password. Your name is optional."
    : "Use the email and password you registered with.";
  $("authPassword").setAttribute("autocomplete", register ? "new-password" : "current-password");
  document.querySelectorAll("[data-auth-mode]").forEach((tab) => tab.classList.toggle("active", tab.dataset.authMode === state.authMode));
}

function setProfileMessage(id, text, ok = false) {
  const el = $(id);
  el.textContent = text;
  el.classList.toggle("ok", Boolean(ok));
}

// Clears the change-password and delete-account forms (including typed passwords).
function resetProfileTools() {
  $("passwordForm").reset();
  $("deleteForm").reset();
  setProfileMessage("passwordMessage", "");
  setProfileMessage("deleteMessage", "");
  $("passwordTools").open = false;
  $("deleteTools").open = false;
}

function openAccountModal() {
  const modal = $("accountModal");
  if (modal.classList.contains("open")) return;
  accountLastFocused = document.activeElement;
  if (!state.user) {
    state.authMode = "login";
    setAuthMessage("");
    $("authPassword").value = "";
  } else {
    resetProfileTools();
  }
  renderAccountModal();
  modal.classList.add("open");
  syncModalInert();
  document.body.style.overflow = "hidden";
  (state.user ? $("profileHistoryBtn") : $("authEmail")).focus({ preventScroll: true });
}

function closeAccountModal() {
  const modal = $("accountModal");
  if (!modal.classList.contains("open")) return;
  modal.classList.remove("open");
  syncModalInert();
  resetProfileTools();
  if (!$("detailModal").classList.contains("open")) document.body.style.overflow = "";
  if (accountLastFocused instanceof HTMLElement) accountLastFocused.focus({ preventScroll: true });
  accountLastFocused = null;
}

function switchAuthMode(mode) {
  if (!["login", "register"].includes(mode)) return;
  state.authMode = mode;
  setAuthMessage("");
  renderAccountModal();
  (mode === "register" ? $("authName") : $("authEmail")).focus({ preventScroll: true });
}

function clearLocalSaved() {
  state.saved = [];
  try {
    localStorage.removeItem(SAVED_KEY);
  } catch {
    /* Storage may be blocked. */
  }
  $("savedCount").textContent = "0";
}

async function syncSavedFromServer() {
  const data = await api("/api/me/watchlist");
  state.saved = (data.items || []).map(savedFromServer);
  persistSaved();
}

function handleSessionExpired() {
  const wasSignedIn = Boolean(state.user);
  state.user = null;
  clearLocalSaved();
  updateAccountUI();
  refreshVisibleFavs();
  if (wasSignedIn) $("feedback").textContent = "Your session expired. Please sign in again.";
  if (state.mode === "history" || state.type === "History") loadHistory();
  else if (state.mode === "saved") renderSaved();
}

function recordMoodCheckin() {
  if (!state.user) return Promise.resolve();
  return api("/api/me/history/mood", { method: "POST", body: JSON.stringify({ mood: state.mood.toLowerCase() }) }).catch((err) => {
    if (err.status === 401) handleSessionExpired();
  });
}

function setMood(mood) {
  if (!moods[mood]) return;
  state.mood = mood;
  document.querySelectorAll(".mood").forEach((b) => b.classList.toggle("active", b.dataset.mood === state.mood));
  $("heroMood").textContent = `${state.mood} mood`;
  if (state.mode === "saved" || state.type === "History" || !["All", "Movies", "Series", "Music"].includes(state.type)) {
    state.type = "All";
    setActiveTab("All");
  }
  syncShareHash();
  recordMoodCheckin();
}

async function onSignedIn(user) {
  state.user = user;
  updateAccountUI();
  closeAccountModal();

  // Merge anything saved while browsing as a guest, then load the account watchlist.
  const localItems = state.saved.map(savedPayload).filter((item) => Number.isInteger(item.id) && item.id > 0 && item.title);
  try {
    const data = await api("/api/me/watchlist/merge", { method: "POST", body: JSON.stringify({ items: localItems }) });
    state.saved = (data.items || []).map(savedFromServer);
    persistSaved();
  } catch (err) {
    if (err.status === 401) {
      handleSessionExpired();
      return;
    }
    try {
      await syncSavedFromServer();
    } catch {
      /* Keep the local list if the sync request fails. */
    }
  }
  await recordMoodCheckin();
  if (!state.user) return;
  if (state.mode === "history" || state.type === "History") loadHistory();
  else if (state.mode === "saved") renderSaved();
  else refreshVisibleFavs();
  $("feedback").textContent = `Signed in as ${user.name}. Your watchlist and history are now synced.`;
}

async function signOut() {
  try {
    await api("/api/auth/logout", { method: "POST" });
  } catch {
    /* Even if the request fails, clear the local session state. */
  }
  state.user = null;
  clearLocalSaved();
  updateAccountUI();
  closeAccountModal();
  refreshVisibleFavs();
  $("feedback").textContent = "Signed out. The saved list on this device was cleared.";
  if (state.mode === "history" || state.type === "History") loadHistory();
  else if (state.mode === "saved") renderSaved();
}

async function initAccount() {
  try {
    const data = await api("/api/auth/me");
    if (!data.user) return;
    state.user = data.user;
    updateAccountUI();
    try {
      await syncSavedFromServer();
    } catch (err) {
      if (err.status === 401) {
        handleSessionExpired();
        return;
      }
    }
    if (state.mode === "history" || state.type === "History") loadHistory();
    else if (state.mode === "saved") renderSaved();
    else refreshVisibleFavs();
  } catch {
    /* Guest mode: the local saved list keeps working. */
  }
}

function setHistoryControls(enabled) {
  $("refreshHistory").disabled = !enabled;
  $("clearHistory").disabled = !enabled;
}

function historyGuestPrompt() {
  return `<div class="state-box history-guest">
    <div class="history-guest-icon" aria-hidden="true">🕘</div>
    <strong>Sign in to see your history</strong>
    <p>Your mood check-ins and the titles you open are saved to your account so they follow you across devices.</p>
    <button class="btn primary" type="button" data-action="open-account">Sign in or create account</button>
  </div>`;
}

function renderHistory(data) {
  const stats = data.stats || {};
  const moodsList = data.moods || [];
  const summary = data.moodSummary || [];
  const views = data.views || [];
  const maxCount = Math.max(1, ...summary.map((row) => Number(row.count) || 0));
  const hasActivity = (Number(stats.moodCheckins) || 0) + (Number(stats.titlesViewed) || 0) > 0;
  const topMoodText = stats.topMood ? `${moods[stats.topMood]?.emoji || "•"} ${esc(stats.topMood)}` : "—";

  let html = `<div class="stats-grid">
    <div class="stat-card"><span>Mood check-ins</span><strong>${Number(stats.moodCheckins) || 0}</strong><small>Times you picked a feeling</small></div>
    <div class="stat-card"><span>Titles viewed</span><strong>${Number(stats.titlesViewed) || 0}</strong><small>Unique titles you opened</small></div>
    <div class="stat-card"><span>Saved titles</span><strong>${Number(stats.savedCount) || 0}</strong><small>On your account watchlist</small></div>
    <div class="stat-card"><span>Top mood</span><strong class="stat-mood">${topMoodText}</strong><small>Your most frequent check-in</small></div>
  </div>`;

  if (!hasActivity) {
    html += '<div class="state-box">No history yet. Pick a mood or open a title\'s details and it will show up here.</div>';
  }
  if (summary.length) {
    html += `<div class="history-panel"><h3 class="history-subtitle">Mood breakdown</h3><div class="summary-list">${summary
      .map((row) => {
        const count = Number(row.count) || 0;
        const label = moods[row.mood]?.emoji ? `${moods[row.mood].emoji} ${row.mood}` : row.mood;
        return `<div class="summary-row"><span class="summary-label">${esc(label)}</span><progress class="mood-progress" max="${maxCount}" value="${count}" aria-label="${esc(row.mood)} check-ins"></progress><span class="summary-count">${count}</span></div>`;
      })
      .join("")}</div></div>`;
  }
  if (moodsList.length) {
    html += `<div class="history-panel"><h3 class="history-subtitle">Recent mood check-ins</h3><div class="mood-timeline">${moodsList
      .map((row) => `<div class="mood-entry"><span class="mood-entry-emoji" aria-hidden="true">${moods[row.mood]?.emoji || "•"}</span><div><strong>${esc(row.mood)}</strong><small>${esc(formatDateTime(row.created_at))}</small></div></div>`)
      .join("")}</div></div>`;
  }
  if (views.length) {
    html += `<div class="history-panel"><h3 class="history-subtitle">Recently viewed</h3><div class="grid history-grid">${views.map((row) => card(savedFromServer({ ...row, tmdb_id: row.id }))).join("")}</div></div>`;
  }

  $("historyContent").innerHTML = html;
  $("refreshHistory").disabled = false;
  $("clearHistory").disabled = !hasActivity;
}

async function loadHistory() {
  const requestId = ++historyRequestId;
  const content = $("historyContent");
  if (!state.user) {
    setHistoryControls(false);
    content.innerHTML = historyGuestPrompt();
    return;
  }
  setHistoryControls(false);
  content.innerHTML = '<div class="state-box">Loading your history…</div>';
  try {
    const data = await api("/api/me/history?limit=30");
    if (requestId !== historyRequestId) return;
    renderHistory(data);
  } catch (err) {
    if (requestId !== historyRequestId) return;
    if (err.status === 401) {
      handleSessionExpired();
      return;
    }
    $("refreshHistory").disabled = false;
    $("clearHistory").disabled = true;
    content.innerHTML = `<div class="state-box">Could not load history: ${esc(err.message)}</div>`;
  }
}

function activateTab(type) {
  contentRequestId++;
  state.type = type;
  setActiveTab(type);
  setSavedView(false);
  syncShareHash();
  if (type === "Music") {
    state.mode = "extras";
    $("resultTitle").textContent = "Music for your mood";
    $("resultSub").textContent = "Discover fresh, mood-matched music from YouTube without leaving Moodify.";
    $("dataBadge").textContent = "● YouTube music discovery";
    showMusicSurface();
    showExtras("Music");
    return;
  }
  if (type === "History") {
    state.mode = "history";
    pauseYoutube();
    $("dataBadge").textContent = "● Account activity";
    showHistorySurface();
    $("feedback").textContent = state.user ? "Showing your account history." : "Sign in to keep your history across devices.";
    loadHistory();
    return;
  }
  loadRecommendations();
}

/* ---------- Optional camera expression suggestion ---------- */

const faceApiScriptUrl = "https://cdn.jsdelivr.net/npm/face-api.js@0.22.2/dist/face-api.min.js";
const faceModelUrl = "https://cdn.jsdelivr.net/gh/justadudewhohacks/face-api.js@0.22.2/weights";
const expressionMood = { happy: "Happy", sad: "Emotional", fearful: "Emotional", surprised: "Hyped", angry: "Hyped", disgusted: "Chill", neutral: "Chill" };
let faceApiLoader = null;

// face-api.js is only fetched when the optional camera suggestion is enabled, so a
// normal visit makes no request to jsDelivr at all.
function loadFaceApiScript() {
  if (window.faceapi) return Promise.resolve();
  if (!faceApiLoader) {
    faceApiLoader = new Promise((resolve, reject) => {
      const failure = () => {
        faceApiLoader = null;
        reject(new Error("The optional expression library did not load. Check your internet connection, or pick a mood manually."));
      };
      const script = document.createElement("script");
      script.src = faceApiScriptUrl;
      script.async = true;
      script.addEventListener("load", () => (window.faceapi ? resolve() : failure()));
      script.addEventListener("error", () => {
        script.remove();
        failure();
      });
      document.head.appendChild(script);
    });
  }
  return faceApiLoader;
}

async function loadFaceModels() {
  if (state.modelsReady) return;
  await loadFaceApiScript();
  await faceapi.nets.tinyFaceDetector.loadFromUri(faceModelUrl);
  await faceapi.nets.faceExpressionNet.loadFromUri(faceModelUrl);
  state.modelsReady = true;
}

async function analyzeFace() {
  if (!state.stream || !state.modelsReady || $("cameraVideo").readyState < 2) return;
  try {
    const result = await faceapi.detectSingleFace($("cameraVideo"), new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 })).withFaceExpressions();
    if (!state.stream) return;
    if (!result) {
      $("expressionStatus").textContent = "No face detected clearly. Try better lighting, or choose manually.";
      $("useDetected").classList.add("hidden");
      return;
    }
    const top = Object.entries(result.expressions).sort((a, b) => b[1] - a[1])[0];
    state.suggestedMood = expressionMood[top[0]] || "Chill";
    $("expressionStatus").textContent = `Possible expression: ${top[0]} (${Math.round(top[1] * 100)}% model confidence). This can be wrong and does not reliably identify your true mood.`;
    $("useDetected").textContent = `Use ${state.suggestedMood} suggestion`;
    $("useDetected").classList.remove("hidden");
  } catch {
    $("expressionStatus").textContent = "Could not analyze this frame. Manual mood selection still works.";
  }
}

function stopCamera() {
  clearInterval(state.expressionTimer);
  state.expressionTimer = null;
  if (state.stream) state.stream.getTracks().forEach((track) => track.stop());
  state.stream = null;
  $("cameraVideo").srcObject = null;
  $("cameraVideo").style.display = "none";
  $("startCamera").disabled = false;
  $("stopCamera").disabled = true;
  $("cameraStatus").textContent = "Camera is off.";
  $("expressionStatus").textContent = "";
  $("useDetected").classList.add("hidden");
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    $("cameraStatus").textContent = "Camera is not supported in this browser. Manual mood selection is available.";
    return;
  }
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: false });
    $("cameraVideo").srcObject = state.stream;
    $("cameraVideo").style.display = "block";
    $("startCamera").disabled = true;
    $("stopCamera").disabled = false;
    $("cameraStatus").textContent = "Camera enabled. Loading optional expression model…";
    if (!state.modelPromise) {
      state.modelPromise = loadFaceModels().catch((err) => {
        state.modelPromise = null;
        throw err;
      });
    }
    try {
      await state.modelPromise;
    } catch (err) {
      stopCamera();
      $("cameraStatus").textContent = err.message || "Could not load the expression model. Manual mood selection still works.";
      return;
    }
    if (!state.stream) return; // Camera was turned off while the model was loading.
    $("cameraStatus").textContent = "Expression checks run locally in this browser.";
    state.expressionTimer = setInterval(analyzeFace, 1800);
    analyzeFace();
  } catch (err) {
    $("cameraStatus").textContent = err.name === "NotAllowedError" ? "Camera permission denied. You can select a mood manually." : (err.message || "Could not start camera. Manual mood selection still works.");
  }
}

/* ---------- Event wiring ---------- */

function init() {
  // Broken poster images fall back to the placeholder instead of showing a broken icon.
  document.addEventListener(
    "error",
    (event) => {
      const img = event.target;
      if (!(img instanceof HTMLImageElement) || !img.closest(".poster")) return;
      const placeholder = document.createElement("div");
      placeholder.className = "poster-placeholder";
      placeholder.textContent = img.closest(".item")?.querySelector(".type")?.textContent === "Series" ? "📺" : "🎬";
      img.replaceWith(placeholder);
    },
    true
  );

  $("brandLink").addEventListener("click", (event) => {
    event.preventDefault();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  $("shuffleRecommendations").addEventListener("click", () => {
    if (state.type === "Music") renderMusicPlayer(state.mood);
    else loadRecommendations();
  });

  $("surpriseBtn").addEventListener("click", () => {
    const buttons = Array.from(document.querySelectorAll("#recommendations [data-details]")).filter((b) => b.offsetParent !== null);
    if (!buttons.length) {
      $("feedback").textContent = "No picks on screen yet — choose a mood or search for a title first.";
      return;
    }
    const pick = buttons[Math.floor(Math.random() * buttons.length)];
    pick.click();
    $("feedback").textContent = "Surprise pick opened — hope it fits your mood.";
  });

  $("shareMood").addEventListener("click", async () => {
    syncShareHash();
    const url = `${location.origin}${location.pathname}${location.hash}`;
    try {
      if (!navigator.clipboard || !window.isSecureContext) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(url);
      $("feedback").textContent = `Share link copied: ${url}`;
    } catch {
      window.prompt("Copy this link to share your mood:", url);
      $("feedback").textContent = "Share link ready to copy.";
    }
  });

  $("moods").addEventListener("click", (event) => {
    const btn = event.target.closest("[data-mood]");
    if (!btn) return;
    setMood(btn.dataset.mood);
    $("feedback").textContent = `Mood set to ${state.mood}.`;
    loadRecommendations();
  });

  $("findBtn").addEventListener("click", () => {
    recordMoodCheckin();
    $("feedback").textContent = `Showing picks for ${state.mood.toLowerCase()} mood.`;
    loadRecommendations();
    $("recommendations").scrollIntoView({ behavior: "smooth", block: "start" });
  });

  $("musicTrackList").addEventListener("click", (event) => {
    const row = event.target.closest("[data-track-index]");
    if (row) playTrack(Number(row.dataset.trackIndex), true);
  });
  $("musicSearch").addEventListener("input", renderTrackList);
  $("playPauseTrack").addEventListener("click", () => {
    if (!ytReady || !ytPlayer) return;
    const status = ytPlayer.getPlayerState();
    if (status === YT.PlayerState.PLAYING) ytPlayer.pauseVideo();
    else ytPlayer.playVideo();
  });
  $("prevTrack").addEventListener("click", () => playTrack(currentTrackIndex - 1, true));
  $("nextTrack").addEventListener("click", () => playTrack(currentTrackIndex + 1, true));
  $("shuffleMusic").addEventListener("click", () => loadMusicBatch({ append: true }));

  $("musicMoodButtons").addEventListener("click", (event) => {
    const btn = event.target.closest("[data-music-mood]");
    if (!btn) return;
    setMood(btn.dataset.musicMood);
    renderMusicPlayer(state.mood);
    $("feedback").textContent = `Music mood set to ${state.mood}.`;
  });

  $("tabs").addEventListener("click", (event) => {
    const btn = event.target.closest("[data-type]");
    if (!btn) return;
    activateTab(btn.dataset.type);
  });

  $("quickSearch").addEventListener("submit", (event) => {
    event.preventDefault();
    $("mainSearch").value = $("searchInput").value;
    searchTitles($("searchInput").value);
  });
  $("mainSearchBtn").addEventListener("click", () => searchTitles($("mainSearch").value));
  $("mainSearch").addEventListener("keydown", (event) => {
    if (event.key === "Enter") searchTitles(event.target.value);
  });

  $("recommendations").addEventListener("click", handleCardAreaClick);
  $("detailContent").addEventListener("click", handleCardAreaClick);

  $("savedToggle").addEventListener("click", () => {
    if (state.mode === "saved") {
      loadRecommendations();
    } else {
      renderSaved();
      $("recommendations").scrollIntoView({ behavior: "smooth", block: "start" });
    }
  });

  $("closeModal").addEventListener("click", closeModal);
  $("detailModal").addEventListener("click", (event) => {
    if (event.target === $("detailModal")) closeModal();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Tab") trapModalFocus(event);
    if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const target = event.target;
      const typing = target instanceof HTMLElement && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable);
      const modalOpen = $("accountModal").classList.contains("open") || $("detailModal").classList.contains("open");
      if (!typing && !modalOpen) {
        event.preventDefault();
        $("mainSearch").focus();
        $("mainSearch").select();
      }
      return;
    }
    if (event.key !== "Escape") return;
    if ($("accountModal").classList.contains("open")) closeAccountModal();
    else closeModal();
  });

  // Account modal, sign-in/registration and history controls.
  $("accountBtn").addEventListener("click", openAccountModal);
  $("closeAccountModal").addEventListener("click", closeAccountModal);
  $("accountModal").addEventListener("click", (event) => {
    if (event.target === $("accountModal")) closeAccountModal();
  });
  $("accountForms").addEventListener("click", (event) => {
    const tab = event.target.closest("[data-auth-mode]");
    if (tab) switchAuthMode(tab.dataset.authMode);
  });
  $("authForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const register = state.authMode === "register";
    const email = $("authEmail").value.trim();
    const password = $("authPassword").value;
    const name = $("authName").value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setAuthMessage("Enter a valid email address.");
      $("authEmail").focus();
      return;
    }
    if (!password) {
      setAuthMessage("Enter your password.");
      $("authPassword").focus();
      return;
    }
    if (register && password.length < 8) {
      setAuthMessage("Password must be at least 8 characters.");
      $("authPassword").focus();
      return;
    }
    $("authSubmit").disabled = true;
    $("authSubmit").textContent = register ? "Creating account…" : "Signing in…";
    setAuthMessage("");
    try {
      const data = await api(register ? "/api/auth/register" : "/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password, name }),
      });
      $("authPassword").value = "";
      await onSignedIn(data.user);
    } catch (err) {
      setAuthMessage(err.message || "Could not complete that request. Please try again.");
    } finally {
      $("authSubmit").disabled = false;
      if (!state.user) $("authSubmit").textContent = state.authMode === "register" ? "Create account" : "Sign in";
    }
  });
  $("signOutBtn").addEventListener("click", signOut);

  $("exportDataBtn").addEventListener("click", async () => {
    const btn = $("exportDataBtn");
    btn.disabled = true;
    $("feedback").textContent = "Preparing your data export…";
    try {
      const data = await api("/api/me/export");
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "moodify-data.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      closeAccountModal();
      $("feedback").textContent = "Your data export was downloaded as moodify-data.json.";
    } catch (err) {
      if (err.status === 401) {
        handleSessionExpired();
        closeAccountModal();
        return;
      }
      $("feedback").textContent = `Could not export your data: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  });

  $("passwordForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const currentPassword = $("currentPassword").value;
    const newPassword = $("newPassword").value;
    if (!currentPassword) {
      setProfileMessage("passwordMessage", "Enter your current password.");
      $("currentPassword").focus();
      return;
    }
    if (newPassword.length < 8) {
      setProfileMessage("passwordMessage", "New password must be at least 8 characters.");
      $("newPassword").focus();
      return;
    }
    if (newPassword === currentPassword) {
      setProfileMessage("passwordMessage", "Choose a new password that is different from your current one.");
      $("newPassword").focus();
      return;
    }
    $("passwordSubmit").disabled = true;
    $("passwordSubmit").textContent = "Updating…";
    setProfileMessage("passwordMessage", "");
    try {
      await api("/api/me/password", { method: "POST", body: JSON.stringify({ currentPassword, newPassword }) });
      $("passwordForm").reset();
      setProfileMessage("passwordMessage", "Password updated. Other devices were signed out.", true);
      $("feedback").textContent = "Password updated. Other devices were signed out.";
    } catch (err) {
      if (err.status === 401) {
        handleSessionExpired();
        closeAccountModal();
        return;
      }
      setProfileMessage("passwordMessage", err.message || "Could not update your password. Please try again.");
    } finally {
      $("passwordSubmit").disabled = false;
      $("passwordSubmit").textContent = "Update password";
    }
  });

  $("deleteForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const password = $("deletePassword").value;
    if (!password) {
      setProfileMessage("deleteMessage", "Enter your password to confirm.");
      $("deletePassword").focus();
      return;
    }
    $("deleteSubmit").disabled = true;
    $("deleteSubmit").textContent = "Deleting account…";
    setProfileMessage("deleteMessage", "");
    try {
      await api("/api/me", { method: "DELETE", body: JSON.stringify({ password }) });
      state.user = null;
      clearLocalSaved();
      updateAccountUI();
      closeAccountModal();
      refreshVisibleFavs();
      $("feedback").textContent = "Your account and all stored data were deleted.";
      if (state.mode === "history" || state.type === "History") loadHistory();
      else if (state.mode === "saved") renderSaved();
    } catch (err) {
      if (err.status === 401) {
        handleSessionExpired();
        closeAccountModal();
        return;
      }
      setProfileMessage("deleteMessage", err.message || "Could not delete your account. Please try again.");
    } finally {
      $("deleteSubmit").disabled = false;
      $("deleteSubmit").textContent = "Permanently delete account";
    }
  });

  $("profileHistoryBtn").addEventListener("click", () => {
    closeAccountModal();
    activateTab("History");
    $("tabs").scrollIntoView({ behavior: "smooth", block: "start" });
  });

  $("historyContent").addEventListener("click", handleCardAreaClick);
  $("refreshHistory").addEventListener("click", loadHistory);
  $("clearHistory").addEventListener("click", async () => {
    if (!state.user) return;
    if (!window.confirm("Clear your mood check-ins and viewing history? Your saved list will stay.")) return;
    $("clearHistory").disabled = true;
    try {
      await api("/api/me/history", { method: "DELETE" });
      $("feedback").textContent = "History cleared. Your saved list is unchanged.";
      await loadHistory();
    } catch (err) {
      if (err.status === 401) {
        handleSessionExpired();
        return;
      }
      $("feedback").textContent = `Could not clear history: ${err.message}`;
      $("clearHistory").disabled = false;
    }
  });

  $("startCamera").addEventListener("click", startCamera);
  $("stopCamera").addEventListener("click", stopCamera);
  $("useDetected").addEventListener("click", () => {
    if (!state.suggestedMood) return;
    setMood(state.suggestedMood);
    loadRecommendations();
    $("feedback").textContent = `Suggested mood applied: ${state.mood}. Change it anytime.`;
  });
  window.addEventListener("pagehide", stopCamera);

  // Restore a shared mood link (#mood=happy&type=movies) before the first load.
  const shared = readShareHash();
  if (shared) {
    if (shared.mood) setMood(shared.mood);
    if (shared.type) {
      state.type = shared.type;
      setActiveTab(shared.type);
    }
    if (shared.mood) $("feedback").textContent = `Opened a shared ${state.mood.toLowerCase()} mood link.`;
  }
  syncShareHash();

  persistSaved();
  updateAccountUI();
  checkHealth();
  loadRecommendations();
  initAccount();
}

init();
