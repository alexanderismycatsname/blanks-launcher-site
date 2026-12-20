// Routes requests for deduplicated build assets to the shared pool.
//
// Holds no state that must survive: browsers stop idle service workers at any
// time, so the build is read from each request URL and its manifest is fetched
// again whenever this worker restarts.

const SCOPE_URL = new URL(self.registration.scope);
const BUILD_PATH_RE = /^builds\/([^/]+)\/(.+)$/;

// versionId -> Promise<manifest object>
const manifests = new Map();

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function loadManifest(versionId) {
  let pending = manifests.get(versionId);
  if (!pending) {
    const url = new URL(`builds/${encodeURIComponent(versionId)}/manifest.json`, SCOPE_URL);
    pending = fetch(url, { cache: "no-cache" }).then(async (res) => {
      if (res.status === 404) return {}; // build was never deduplicated
      if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
      return res.json();
    });
    // Do not remember a failure; let the next request try again.
    pending.catch(() => manifests.delete(versionId));
    manifests.set(versionId, pending);
  }
  return pending;
}

// Manifests store paths relative to the hub root ("assets_pool/<hash>.<ext>").
// Older manifests used "../../assets_pool/...", so drop any leading "../".
function poolUrl(pooledPath) {
  return new URL(pooledPath.replace(/^(\.\.\/)+/, ""), SCOPE_URL);
}

async function resolveAsset(request, versionId, assetPath) {
  let manifest = {};
  try {
    manifest = await loadManifest(versionId);
  } catch (err) {
    console.warn(`[hub sw] could not load manifest for ${versionId}:`, err);
  }

  const pooled = manifest[assetPath];
  if (!pooled) return fetch(request);
  return fetchPooled(poolUrl(pooled), request);
}

// Where pool files come from, in order: the mirrors listed in pool-source.json (the
// fnf-dupe-assets GitHub repo through jsDelivr, then raw GitHub), then the hub's own
// assets_pool/ folder. A server can leave assets_pool/ out and serve only the mirrors.
let mirrorsPending = null;
function loadMirrors() {
  if (!mirrorsPending) {
    mirrorsPending = fetch(new URL("pool-source.json", SCOPE_URL), { cache: "no-cache" })
      .then((res) => (res.ok ? res.json() : {}))
      .then((cfg) => (Array.isArray(cfg.mirrors) ? cfg.mirrors.filter((m) => typeof m === "string") : []));
    mirrorsPending.catch(() => { mirrorsPending = null; }); // retry the config next time
  }
  return mirrorsPending.catch(() => []);
}

// Raw GitHub labels every file text/plain with nosniff, which <video> and fonts refuse:
// give each pool file the type its extension says.
const POOL_TYPES = {
  ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml", ".json": "application/json",
  ".xml": "text/xml", ".txt": "text/plain", ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff",
  ".eot": "application/vnd.ms-fontobject", ".mp4": "video/mp4", ".webm": "video/webm", ".mkv": "video/x-matroska",
};
function withPoolType(res, name) {
  const type = POOL_TYPES[(name.match(/\.[^.]+$/) || [""])[0].toLowerCase()];
  if (!type || res.type === "opaque") return res;
  const headers = new Headers(res.headers);
  headers.set("Content-Type", type);
  headers.delete("X-Content-Type-Options");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

// A mirror that does not start answering in time is skipped: one hung request would
// otherwise stall a game's whole preload forever. Longer on the second round.
const MIRROR_TIMEOUT_MS = [15000, 45000];
async function fetchWithTimeout(url, init, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer); // the headers are in: let the body take as long as it needs
  }
}

/** Fetches a pool file from the first source that has it. */
async function fetchFromSources(localUrl, rangeHeader) {
  const name = String(localUrl).split("/").pop();
  const headers = rangeHeader ? { Range: rangeHeader } : {};
  // Two rounds through every source: a preload of thousands of files fails as a whole if a
  // single request does, so a brief network hiccup gets one more chance.
  for (let round = 0; ; round++) {
    for (const base of await loadMirrors()) {
      try {
        const res = await fetchWithTimeout(base + name, { headers, mode: "cors", credentials: "omit" }, MIRROR_TIMEOUT_MS[Math.min(round, 1)]);
        if (res.status === 200 || res.status === 206) return withPoolType(res, name);
      } catch (_) {
        // mirror down or blocked: try the next one
      }
    }
    try {
      const res = await fetch(localUrl, { headers, credentials: "same-origin" });
      if (res.ok || round > 0) return withPoolType(res, name);
    } catch (err) {
      if (round > 0) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

// Pool files are named by their content hash, so a stored copy never goes stale:
// serve it from Cache Storage, and fetch and store it only the first time.
// Copies are stored under the hub's own pool URL, whichever source they came from.
const POOL_CACHE = "hub-pool-v1";

async function fetchPooled(url, request) {
  const range = request.headers.get("range");
  let cache = null;
  try {
    cache = await caches.open(POOL_CACHE);
    const hit = await cache.match(url);
    if (hit) return range ? sliceResponse(hit, range) : hit;
  } catch (_) {
    cache = null; // Cache Storage unavailable (private mode, quota): plain network
  }

  if (range) {
    // Stream the requested part now; store the whole file in the background for next time.
    if (cache) storeInBackground(cache, url);
    return fetchFromSources(url, range);
  }
  const res = await fetchFromSources(url);
  if (cache && res.status === 200) cache.put(url, res.clone()).catch(() => {});
  return res;
}

const storing = new Set();
function storeInBackground(cache, url) {
  const key = String(url);
  if (storing.has(key)) return;
  storing.add(key);
  fetchFromSources(url)
    .then((res) => (res.status === 200 ? cache.put(url, res) : null))
    .catch(() => {})
    .finally(() => storing.delete(key));
}

// Answers a Range request ("bytes=start-end") from a whole cached file.
async function sliceResponse(full, range) {
  const blob = await full.blob();
  const m = /bytes=(\d*)-(\d*)/.exec(range);
  if (!m) return new Response(blob, { status: 200, headers: full.headers });
  let start, end;
  if (m[1] === "") { start = Math.max(0, blob.size - Number(m[2])); end = blob.size - 1; } // suffix: last N bytes
  else { start = Number(m[1]); end = m[2] === "" ? blob.size - 1 : Math.min(Number(m[2]), blob.size - 1); }
  if (start >= blob.size || start > end) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${blob.size}` } });
  }
  const headers = new Headers(full.headers);
  headers.set("Content-Range", `bytes ${start}-${end}/${blob.size}`);
  headers.set("Content-Length", String(end - start + 1));
  headers.set("Accept-Ranges", "bytes");
  return new Response(blob.slice(start, end + 1), { status: 206, headers });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== SCOPE_URL.origin || !url.pathname.startsWith(SCOPE_URL.pathname)) return;

  const match = url.pathname.slice(SCOPE_URL.pathname.length).match(BUILD_PATH_RE);
  if (!match) return;

  let versionId, assetPath;
  try {
    versionId = decodeURIComponent(match[1]);
    assetPath = decodeURIComponent(match[2]);
  } catch (_) {
    return; // malformed escape; let the network handle it
  }
  if (assetPath === "manifest.json") return;

  event.respondWith(resolveAsset(request, versionId, assetPath));
});
