const DB_NAME = "FNFVSliceMods";
const DB_VERSION = 2;
const MOD_STORE = "mods";
const LEGACY_STORE = "files";
const POLYMOD_META = "_polymod_meta.json";
const SW_RELOAD_FLAG = "fnfHubSwReload";

const statusEl = document.getElementById("statusBar");
const select = document.getElementById("versionSelect");
const gameFrame = document.getElementById("gameFrame");
const welcomeOverlay = document.getElementById("welcomeOverlay");
const homeBtn = document.getElementById("homeBtn");
const launchBtn = document.getElementById("launchBtn");
const moonVersion = document.getElementById("moonVersion");
const modDrawer = document.getElementById("modDrawer");

function setStatus(text) {
  statusEl.textContent = text;
}

// ---------------------------------------------------------------------------
// IndexedDB: one record per mod, holding a normalized zip ready for Polymod.
// ---------------------------------------------------------------------------

let dbPromise = null;

function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        // v1 stored loose extracted files that the game could never read.
        if (db.objectStoreNames.contains(LEGACY_STORE)) db.deleteObjectStore(LEGACY_STORE);
        if (!db.objectStoreNames.contains(MOD_STORE)) db.createObjectStore(MOD_STORE, { keyPath: "id" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

// Runs one request in its own transaction and resolves when the transaction commits.
async function runStore(mode, makeRequest) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MOD_STORE, mode);
    const req = makeRequest(tx.objectStore(MOD_STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error || req.error);
    tx.onabort = () => reject(tx.error || new Error("Transaction aborted"));
  });
}

const getAllMods = () => runStore("readonly", (s) => s.getAll());
const putMod = (record) => runStore("readwrite", (s) => s.put(record));
const clearMods = () => runStore("readwrite", (s) => s.clear());
const deleteMod = (id) => runStore("readwrite", (s) => s.delete(id));

// ---------------------------------------------------------------------------
// Service worker: routes deduplicated assets to the shared pool.
// ---------------------------------------------------------------------------

// The service worker is only needed for builds that dedupe_builds.py has
// processed (they have a manifest.json). Every other build is served as plain
// files, so a browser that blocks service workers, like Firefox or Zen in
// private mode or with strict privacy settings, can still play them.
let swReady = false;
let swProblem = null;

function waitForController(timeoutMs) {
  if (navigator.serviceWorker.controller) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(!!navigator.serviceWorker.controller), timeoutMs);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      clearTimeout(timer);
      resolve(true);
    }, { once: true });
  });
}

async function initServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    swProblem = "this browser has service workers turned off (private window or privacy settings)";
    return;
  }

  try {
    await navigator.serviceWorker.register("./sw.js");
    await navigator.serviceWorker.ready;
  } catch (err) {
    console.warn("[hub] service worker unavailable:", err);
    swProblem = "the browser refused to start the service worker (private window or privacy settings)";
    return;
  }

  // A hard reload (Ctrl+Shift+R) leaves this page uncontrolled. Reload normally once to recover.
  if (!(await waitForController(1500))) {
    if (!sessionStorage.getItem(SW_RELOAD_FLAG)) {
      sessionStorage.setItem(SW_RELOAD_FLAG, "1");
      location.reload();
      return;
    }
    swProblem = "the page was hard-refreshed; reload it normally";
    return;
  }

  sessionStorage.removeItem(SW_RELOAD_FLAG);
  swReady = true;
}

// True when the build's assets were moved into the shared pool, so they can only be served by sw.js.
async function needsAssetPool(versionId) {
  try {
    const res = await fetch(`./builds/${encodeURIComponent(versionId)}/manifest.json`, { method: "HEAD", cache: "no-cache" });
    return res.ok;
  } catch (_) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Versions and launching.
// ---------------------------------------------------------------------------

async function isInstalled(path) {
  try {
    const res = await fetch(path, { method: "HEAD", cache: "no-cache" });
    return res.ok;
  } catch (_) {
    return false;
  }
}

// "v0.6.3" or "0.6.3" -> "0.6"; mods only load in builds whose minor version matches their api_version.
function minorVersion(version) {
  const m = /^v?(\d+)\.(\d+)/.exec(version || "");
  return m ? `${m[1]}.${m[2]}` : null;
}

async function loadVersions() {
  try {
    const res = await fetch("./versions.json", { cache: "no-cache" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const versions = await res.json();
    const installed = await Promise.all(versions.map((v) => isInstalled(v.path)));
    select.replaceChildren();

    // One <optgroup> per engine, in the order engines first appear in versions.json.
    const groups = new Map();
    versions.forEach((v, i) => {
      const engine = v.engine || "Other";
      if (!groups.has(engine)) {
        const group = document.createElement("optgroup");
        group.label = engine;
        groups.set(engine, group);
        select.appendChild(group);
      }
      const opt = document.createElement("option");
      opt.value = v.id;
      opt.dataset.path = v.path;
      opt.dataset.engine = engine;
      opt.dataset.label = v.label;
      // modFormat: which mod loader the build was compiled with (older entries say hubMods: true for Polymod).
      const modFormat = v.modFormat || (v.hubMods ? "polymod" : null);
      if (modFormat) opt.dataset.modFormat = modFormat;
      opt.textContent = installed[i] ? v.label : `${v.label} (not installed)`;
      opt.disabled = !installed[i];
      groups.get(engine).appendChild(opt);
    });

    const firstInstalled = [...select.options].find((o) => !o.disabled);
    if (firstInstalled) {
      select.value = firstInstalled.value;
      setStatus("Ready");
    } else {
      setStatus("No builds installed yet: put an HTML5 build in builds/<id>/");
    }
  } catch (err) {
    console.error(err);
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "Failed to load versions.json";
    select.replaceChildren(opt);
    setStatus("Error loading versions.json");
  }
  updateMoon();
}

// The moon shows what PLAY will start, and goes dark when nothing is playable.
function updateMoon() {
  const opt = select.selectedOptions[0];
  const playable = !!(opt && opt.value && !opt.disabled);
  launchBtn.disabled = !playable;
  moonVersion.textContent = playable ? `${opt.dataset.engine} ${opt.dataset.label}` : "nothing installed";
}

// Exposed on this window; the patched game reads window.parent.FNF_HUB_MODS on startup.
// Only mods in the build's own format are handed over:
//   polymod (V-Slice): [{id, bytes: ArrayBuffer of the zip}]   — Polymod unzips it
//   psych:             [{id, files: [{path, bytes}]}]          — already unpacked
async function stageModsForGame(format) {
  const mods = (await getAllMods()).filter((m) => modFormatOf(m) === format);
  if (format === "psych") {
    window.FNF_HUB_MODS = await Promise.all(mods.map(async (m) => {
      const zip = await JSZip.loadAsync(m.zip);
      const entries = Object.values(zip.files).filter((e) => !e.dir);
      const files = await Promise.all(entries.map(async (e) => ({ path: e.name, bytes: await e.async("arraybuffer") })));
      return { id: m.id, files };
    }));
  } else {
    window.FNF_HUB_MODS = await Promise.all(mods.map(async (m) => ({ id: m.id, bytes: await m.zip.arrayBuffer() })));
  }
  return mods.length;
}

const swInit = initServiceWorker();

launchBtn.addEventListener("click", async () => {
  const versionId = select.value;
  const path = select.selectedOptions[0]?.dataset.path;
  if (!versionId || !path) return;

  await swInit;
  if (!swReady && (await needsAssetPool(versionId))) {
    setStatus(`Cannot launch ${versionId}: its assets are in the shared pool, and ${swProblem || "the service worker is not running"}`);
    return;
  }

  const format = select.selectedOptions[0]?.dataset.modFormat || null;
  let modCount = 0;
  window.FNF_HUB_MODS = [];
  if (format) {
    setStatus("Preparing mods...");
    try {
      modCount = await stageModsForGame(format);
    } catch (err) {
      console.error(err);
      window.FNF_HUB_MODS = [];
      setStatus("Could not read installed mods; launching without them");
    }
  }

  const installed = (await getAllMods().catch(() => [])).length;
  if (installed && !format) {
    setStatus(`Launching ${versionId} without mods: this build was not compiled with the hub mod patch`);
  } else {
    setStatus(`Launching ${versionId}${modCount ? ` with ${modCount} mod(s)` : ""}...`);
  }
  welcomeOverlay.classList.add("hidden");
  homeBtn.classList.remove("hidden");
  gameFrame.classList.add("running");
  gameFrame.src = path;
});

// Each build navigates the frame to a new document, so hook its window every time one loads.
gameFrame.addEventListener("load", () => {
  try {
    const win = gameFrame.contentWindow;
    if (win && win.location.href !== "about:blank") installKeyRemap(win);
  } catch (err) {
    console.warn("[hub] could not attach keybinds to the game frame:", err);
  }
});

select.addEventListener("change", () => {
  updateMoon();
  refreshModList();
});

homeBtn.addEventListener("click", () => {
  gameFrame.src = "about:blank";
  gameFrame.classList.remove("running");
  welcomeOverlay.classList.remove("hidden");
  homeBtn.classList.add("hidden");
  setStatus("Ready");
  if (window.redrawSwirls) window.redrawSwirls();
});

// ---------------------------------------------------------------------------
// Mod drawer.
// ---------------------------------------------------------------------------

document.getElementById("modsToggleBtn").onclick = () => {
  document.getElementById("keysDrawer").classList.add("hidden");
  modDrawer.classList.toggle("hidden");
};
document.getElementById("closeDrawerBtn").onclick = () => modDrawer.classList.add("hidden");

async function refreshModList() {
  const list = document.getElementById("modList");
  let mods;
  try {
    mods = await getAllMods();
  } catch (err) {
    console.error(err);
    list.textContent = "Could not read the mod database.";
    return;
  }

  if (!mods.length) {
    const empty = document.createElement("div");
    empty.className = "mod-empty";
    empty.textContent = "No mods installed yet.";
    list.replaceChildren(empty);
    return;
  }

  const opt = select.selectedOptions[0];

  list.replaceChildren(...await Promise.all(mods.map(async (m) => {
    const meta = m.meta || (await backfillMeta(m));
    const format = modFormatOf(m);
    const item = document.createElement("div");
    item.className = "mod-item";

    const info = document.createElement("div");
    info.className = "mod-info";
    const name = document.createElement("span");
    name.textContent = meta.title || m.id;
    name.title = m.id;
    const detail = document.createElement("small");
    const bits = [MOD_FORMATS[format].label];
    if (meta.apiVersion) bits.push(`API ${meta.apiVersion}`);
    if (meta.luaScripts) bits.push(`${meta.luaScripts} Lua script${meta.luaScripts > 1 ? "s" : ""} won't run`);
    detail.textContent = bits.join(" · ");
    info.append(name, detail);

    const side = document.createElement("div");
    side.className = "mod-side";
    const tag = document.createElement("span");
    tag.className = "mod-tag";
    const status = modStatus(format, meta, opt);
    tag.textContent = status.text;
    tag.title = status.why || "";
    if (status.warn) tag.classList.add("warn");

    const remove = document.createElement("button");
    remove.className = "mod-remove";
    remove.textContent = "✕";
    remove.title = `Remove ${m.id}`;
    remove.addEventListener("click", async () => {
      try {
        await deleteMod(m.id);
        setStatus(`Removed mod: ${m.id}`);
      } catch (err) {
        console.error(err);
        setStatus(`Failed to remove ${m.id}`);
      }
      refreshModList();
    });

    side.append(tag, remove);
    item.append(info, side);
    return item;
  })));
}

// Mod formats the hub understands, by what the build's loader expects.
const MOD_FORMATS = {
  polymod: { label: "V-Slice" },
  psych: { label: "Psych" },
};
const PSYCH_PACK = "pack.json";
// Top-level folders a Psych Engine mod is made of.
const PSYCH_DIRS = new Set(["weeks", "songs", "data", "images", "characters", "stages", "scripts", "custom_events",
  "custom_notetypes", "music", "sounds", "shaders", "fonts", "videos", "achievements"]);

// Mods installed before formats existed were all V-Slice mods.
function modFormatOf(record) {
  return record.format || "polymod";
}

// Whether a mod will load in the selected build, and why not.
function modStatus(format, meta, opt) {
  const buildFormat = opt?.dataset.modFormat || null;
  if (!buildFormat) return { text: "NO MOD SUPPORT", warn: true, why: "This build was not compiled with the hub mod patch" };
  if (format !== buildFormat) {
    return { text: `FOR ${MOD_FORMATS[format].label.toUpperCase()}`, warn: true, why: `A ${MOD_FORMATS[format].label} mod; the selected build loads ${MOD_FORMATS[buildFormat].label} mods` };
  }
  if (format === "polymod") {
    const modMinor = minorVersion(meta.apiVersion);
    const buildMinor = minorVersion(opt.value);
    if (modMinor && buildMinor && modMinor !== buildMinor) {
      return { text: `NEEDS v${modMinor}`, warn: true, why: `Made for API ${meta.apiVersion}; the selected build only loads ${buildMinor}.x mods` };
    }
  }
  if (meta.fromGame) {
    return { text: "FROM GAME", warn: true, why: "Content taken from a compiled game: its art, songs, charts and scripts load, "
      + "but anything built into its .exe (new menus or mechanics) can't" + (meta.luaScripts ? ", and Lua scripts don't run yet" : "") };
  }
  if (meta.luaScripts) return { text: "PARTIAL", warn: true, why: "Lua scripts can't run in the browser yet; everything else loads" };
  return { text: "READY" };
}

async function readModMeta(zip, format) {
  const empty = { title: null, apiVersion: null, luaScripts: 0 };
  try {
    if (format === "psych") {
      const pack = zip.file(PSYCH_PACK);
      const json = pack ? JSON.parse(await pack.async("string")) : {};
      const luaScripts = Object.keys(zip.files).filter((p) => /\.lua$/i.test(p)).length;
      return { title: json.name || null, apiVersion: null, luaScripts };
    }
    const metaFile = zip.file(POLYMOD_META);
    const json = metaFile ? JSON.parse(await metaFile.async("string")) : {};
    return { title: json.title || null, apiVersion: json.api_version || null, luaScripts: 0 };
  } catch (_) {
    return empty;
  }
}

// Mods installed before metadata was stored: read it once and save it.
async function backfillMeta(record) {
  let meta;
  try {
    meta = await readModMeta(await JSZip.loadAsync(record.zip), modFormatOf(record));
  } catch (_) {
    return { title: null, apiVersion: null, luaScripts: 0 };
  }
  try {
    await putMod({ ...record, meta });
  } catch (_) {
    // Showing the list matters more than caching the metadata.
  }
  return meta;
}

// Polymod uses the folder name as the mod id, so keep it path-safe.
function modIdFromFileName(fileName) {
  return fileName.replace(/\.zip$/i, "").replace(/[^A-Za-z0-9_\-.]/g, "_").replace(/^\.+/, "") || "mod";
}

// The shallowest folder holding a file with this name, as a "folder/" prefix ("" for the zip root).
function shallowestFolderWith(paths, fileName) {
  const hits = paths.filter((p) => p.split("/").pop().toLowerCase() === fileName.toLowerCase())
    .sort((a, b) => a.split("/").length - b.split("/").length);
  return hits.length ? hits[0].slice(0, hits[0].length - hits[0].split("/").pop().length) : null;
}

// Works out which engine a mod zip is for, and where the mod itself starts:
// many zips wrap everything in one or more top-level folders.
function detectMod(zip) {
  const paths = Object.keys(zip.files).filter((p) => !zip.files[p].dir && !p.startsWith("__MACOSX/"));

  const polymodRoot = shallowestFolderWith(paths, POLYMOD_META);
  if (polymodRoot !== null) return { format: "polymod", prefix: polymodRoot };

  const packRoot = shallowestFolderWith(paths, PSYCH_PACK);
  if (packRoot !== null) return { format: "psych", prefix: packRoot };

  // No pack.json: the mod root is the shallowest folder whose children look like a Psych mod.
  let best = null;
  for (const p of paths) {
    const parts = p.split("/");
    for (let depth = 0; depth < parts.length - 1; depth++) {
      if (PSYCH_DIRS.has(parts[depth].toLowerCase())) {
        const prefix = parts.slice(0, depth).map((s) => s + "/").join("");
        if (best === null || prefix.length < best.length) best = prefix;
        break;
      }
    }
  }
  if (best !== null) return { format: "psych", prefix: best };
  return null;
}

// Repacks the files under `prefix` (minus the prefix) as a mod zip; `rename` can remap or drop (null) paths.
async function repack(entries, prefix, format, rename = (p) => p) {
  const out = new JSZip();
  let count = 0;
  for (const entry of entries) {
    if (!entry.name.startsWith(prefix)) continue;
    const path = rename(entry.name.slice(prefix.length));
    if (!path) continue;
    out.file(path, await entry.async("uint8array"));
    count++;
  }
  if (count === 0) return null;
  // STORE (no compression): Polymod's in-memory zip reader handles it most reliably, and it unpacks fastest.
  const blob = await out.generateAsync({ type: "blob", compression: "STORE" });
  return { blob, format, meta: await readModMeta(out, format) };
}

// ---------------------------------------------------------------------------
// Game folders. Many mods ship as a whole game: an .exe next to assets/ (and
// often mods/). The .exe's compiled code can't run in a browser, but its
// content can: mods in its mods/ folder import as they are, and a Psych-based
// game's assets/ folder becomes a Psych mod (images, songs, charts, scripts).
// ---------------------------------------------------------------------------

const GAME_MARKERS = /(^|\/)([^/]+\.exe|lime\.ndll|[^/]+\.dll)$/i;

// The folder holding the game's .exe (the shallowest), or null if this is not a game folder.
function gameRoot(paths) {
  const exes = paths.filter((p) => GAME_MARKERS.test(p)).sort((a, b) => a.split("/").length - b.split("/").length);
  if (!exes.length) return null;
  const root = exes[0].slice(0, exes[0].length - exes[0].split("/").pop().length);
  return paths.some((p) => p.startsWith(root + "assets/") || p.startsWith(root + "mods/")) ? root : null;
}

// Every mod inside the game's mods/ folder, by its own format.
function modsInGameFolder(paths, root) {
  const base = root + "mods/";
  const names = new Set(paths.filter((p) => p.startsWith(base) && p.split("/").length > base.split("/").length)
    .map((p) => p.slice(base.length).split("/")[0]));
  const found = [];
  for (const name of names) {
    const prefix = base + name + "/";
    const inside = paths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length));
    if (inside.some((p) => p.toLowerCase() === POLYMOD_META)) found.push({ name, prefix, format: "polymod" });
    else if (inside.some((p) => p.toLowerCase() === PSYCH_PACK || PSYCH_DIRS.has(p.split("/")[0].toLowerCase()) && p.includes("/"))) {
      found.push({ name, prefix, format: "psych" });
    }
  }
  return found;
}

// A game asset path ("shared/images/x.png", "week2/data/...", "songs/...") as a
// Psych mod path ("images/x.png"): drop leading library folders up to the first
// folder a Psych mod has. Null for files a mod can't use.
function psychModPathFromAsset(path) {
  const parts = path.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    if (PSYCH_DIRS.has(parts[i].toLowerCase())) return parts.slice(i).join("/");
  }
  return null;
}

// Path + size of every stock Psych asset, to leave out of mods converted from a
// Psych game: those files are already in the hub's Psych build.
let psychStockIndex;
async function loadPsychStockIndex() {
  if (psychStockIndex !== undefined) return psychStockIndex;
  try {
    const res = await fetch("./builds/psych-stock-index.json", { cache: "no-cache" });
    psychStockIndex = res.ok ? await res.json() : null;
  } catch (_) {
    psychStockIndex = null;
  }
  return psychStockIndex;
}

async function modsFromGameFolder(zip, paths, root, fileName) {
  const entries = Object.values(zip.files).filter((e) => !e.dir && !e.name.startsWith("__MACOSX/"));
  const results = [];

  for (const m of modsInGameFolder(paths, root)) {
    const mod = await repack(entries, m.prefix, m.format);
    if (mod) results.push({ ...mod, id: modIdFromFileName(m.name) });
  }
  if (results.length) return results;

  // No mods folder: convert the game's own assets into a Psych mod.
  const assetsPrefix = root + "assets/";
  const looksPsych = paths.some((p) => p.startsWith(assetsPrefix) && /\/(weeks|stages|characters)\/[^/]+\.json$/i.test(p))
    || paths.some((p) => p === root + "modsList.txt");
  if (!looksPsych) return results;

  const stock = await loadPsychStockIndex();
  const sizes = new Map(entries.map((e) => [e.name, e._data?.uncompressedSize]));
  let skipped = 0;
  const mod = await repack(entries, assetsPrefix, "psych", (p) => {
    const modPath = psychModPathFromAsset(p);
    if (!modPath) return null;
    const size = sizes.get(assetsPrefix + p);
    if (stock && size != null && stock[modPath.toLowerCase()] === size) {
      skipped++;
      return null;
    }
    return modPath;
  });
  if (mod) {
    mod.meta.fromGame = true;
    mod.meta.title = mod.meta.title || fileName.replace(/\.zip$/i, "");
    console.info(`Converted ${fileName}: left out ${skipped} stock Psych files`);
    results.push({ ...mod, id: modIdFromFileName(fileName) });
  }
  return results;
}

// One zip can hold one mod or, for a game folder, several.
async function modsFromZip(file) {
  const zip = await JSZip.loadAsync(file);
  const paths = Object.keys(zip.files).filter((p) => !zip.files[p].dir && !p.startsWith("__MACOSX/"));

  const root = gameRoot(paths);
  if (root !== null) {
    const mods = await modsFromGameFolder(zip, paths, root, file.name);
    if (!mods.length) {
      throw new Error("this is a compiled game (.exe) with no mods/ folder and no Psych content to convert. "
        + "Its changes are built into the .exe, which can't run in a browser");
    }
    return mods;
  }

  const found = detectMod(zip);
  if (!found) {
    throw new Error(`not a V-Slice mod (no ${POLYMOD_META}), a Psych Engine mod (no ${PSYCH_PACK} or mod folders), or a game folder`);
  }
  const entries = Object.values(zip.files).filter((e) => !e.dir && !e.name.startsWith("__MACOSX/"));
  const mod = await repack(entries, found.prefix, found.format);
  if (!mod) throw new Error("the mod folder is empty");
  return [{ ...mod, id: modIdFromFileName(file.name) }];
}

async function handleZipFile(file) {
  if (/\.exe$/i.test(file.name)) {
    setStatus(`${file.name} is a program, and browsers can't run programs. Zip the whole game folder (the .exe with its assets and mods folders) and drop that zip here instead`);
    return;
  }
  if (/\.(rar|7z)$/i.test(file.name)) {
    setStatus(`${file.name}: .rar and .7z can't be opened in the browser yet. Extract it, zip the folder, and drop the .zip`);
    return;
  }
  if (!/\.zip$/i.test(file.name)) {
    setStatus(`${file.name} is not a .zip file`);
    return;
  }

  setStatus(`Unpacking ${file.name}...`);
  try {
    const mods = await modsFromZip(file);
    for (const { blob, format, meta, id } of mods) {
      await putMod({ id, format, zip: blob, meta, size: blob.size, installedAt: Date.now() });
    }
    if (mods.length === 1) {
      const { format, meta, id } = mods[0];
      const status = modStatus(format, meta, select.selectedOptions[0]);
      const label = MOD_FORMATS[format].label;
      setStatus(status.warn
        ? `Installed ${label} mod ${id}: ${status.why}`
        : `Installed ${label} mod: ${id} (applies on next PLAY)`);
    } else {
      setStatus(`Installed ${mods.length} mods from ${file.name}: ${mods.map((m) => m.id).join(", ")}`);
    }
  } catch (err) {
    console.error(err);
    setStatus(`Failed to install ${file.name}: ${err.message || err}`);
  }
  refreshModList();
}

document.getElementById("modUpload").addEventListener("change", (e) => {
  const file = e.target.files[0];
  e.target.value = ""; // allow re-selecting the same file
  if (file) handleZipFile(file);
});

const dropZone = document.getElementById("dropZone");
dropZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropZone.classList.add("dragging");
});
dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragging"));
dropZone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropZone.classList.remove("dragging");
  if (e.dataTransfer.files[0]) handleZipFile(e.dataTransfer.files[0]);
});

document.getElementById("clearModsBtn").addEventListener("click", async () => {
  try {
    await clearMods();
    setStatus("All mods cleared");
  } catch (err) {
    console.error(err);
    setStatus("Failed to clear mods");
  }
  refreshModList();
});

// ---------------------------------------------------------------------------
// Keybinds.
//
// Funkin's web builds read only KeyboardEvent.keyCode (see lime's
// HTML5Application.handleKeyEvent). The launcher shares an origin with the
// game frame, so it catches each chosen key before the game sees it and
// re-sends it as the matching arrow key. That works for every build without
// patching the game, and arrow keys still work because they pass through.
// ---------------------------------------------------------------------------

const KEYBINDS_STORAGE = "fnfHubKeybinds";
const LANES = [
  { id: "left", label: "LEFT", arrow: "←", keyCode: 37, key: "ArrowLeft" },
  { id: "down", label: "DOWN", arrow: "↓", keyCode: 40, key: "ArrowDown" },
  { id: "up", label: "UP", arrow: "↑", keyCode: 38, key: "ArrowUp" },
  { id: "right", label: "RIGHT", arrow: "→", keyCode: 39, key: "ArrowRight" },
];
const PRESETS = {
  arrows: null,
  dfjk: {
    left: { keyCode: 68, label: "D" },
    down: { keyCode: 70, label: "F" },
    up: { keyCode: 74, label: "J" },
    right: { keyCode: 75, label: "K" },
  },
  askl: {
    left: { keyCode: 65, label: "A" },
    down: { keyCode: 83, label: "S" },
    up: { keyCode: 75, label: "K" },
    right: { keyCode: 76, label: "L" },
  },
};
// Keys the launcher will not take over: they drive menus, pausing and the browser.
const RESERVED_KEYCODES = new Set([8, 9, 13, 27, 37, 38, 39, 40, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123]);

// { left: {keyCode, label}, ... } or null for plain arrow keys.
let keybinds = loadKeybinds();
// chosen keyCode -> lane, rebuilt whenever keybinds change.
let remap = buildRemap(keybinds);

function loadKeybinds() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEYBINDS_STORAGE));
    if (saved && LANES.every((l) => Number.isInteger(saved[l.id]?.keyCode))) return saved;
  } catch (_) {
    // Corrupt or missing: fall back to arrows.
  }
  return null;
}

function saveKeybinds(next) {
  keybinds = next;
  remap = buildRemap(next);
  if (next) localStorage.setItem(KEYBINDS_STORAGE, JSON.stringify(next));
  else localStorage.removeItem(KEYBINDS_STORAGE);
  renderKeyRows();
}

function buildRemap(binds) {
  const map = new Map();
  if (!binds) return map;
  for (const lane of LANES) {
    const code = binds[lane.id]?.keyCode;
    if (Number.isInteger(code) && code !== lane.keyCode) map.set(code, lane);
  }
  return map;
}

const REMAPPED = Symbol("fnfHubRemapped");

function installKeyRemap(win) {
  const handler = (e) => {
    if (e[REMAPPED]) return;
    const lane = remap.get(e.keyCode);
    if (!lane) return;

    // Swallow the original key and replay it as the lane's arrow key.
    e.stopImmediatePropagation();
    e.preventDefault();
    const replay = new win.KeyboardEvent(e.type, {
      key: lane.key,
      code: lane.key,
      repeat: e.repeat,
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      bubbles: true,
      cancelable: true,
    });
    // keyCode and which cannot be set through the constructor.
    Object.defineProperty(replay, "keyCode", { get: () => lane.keyCode });
    Object.defineProperty(replay, "which", { get: () => lane.keyCode });
    replay[REMAPPED] = true;
    (e.target || win).dispatchEvent(replay);
  };
  // Capture phase on the window runs before lime's own window listener.
  win.addEventListener("keydown", handler, true);
  win.addEventListener("keyup", handler, true);
}

function keyLabel(e) {
  if (e.key && e.key.length === 1) return e.key === " " ? "SPACE" : e.key.toUpperCase();
  return (e.code || e.key || `KEY ${e.keyCode}`).replace(/^Key|^Digit/, "").toUpperCase();
}

let listeningLane = null;

function renderKeyRows() {
  const rows = document.getElementById("keyRows");
  rows.replaceChildren(...LANES.map((lane) => {
    const row = document.createElement("div");
    row.className = "key-row";

    const name = document.createElement("span");
    name.className = `key-lane ${lane.id}`;
    const arrow = document.createElement("span");
    arrow.className = "arrow";
    arrow.textContent = lane.arrow;
    name.append(arrow, lane.label);

    const btn = document.createElement("button");
    btn.className = "key-btn";
    if (listeningLane === lane.id) {
      btn.textContent = "PRESS A KEY";
      btn.classList.add("listening");
    } else {
      btn.textContent = keybinds?.[lane.id]?.label || lane.arrow;
    }
    btn.addEventListener("click", () => {
      listeningLane = listeningLane === lane.id ? null : lane.id;
      renderKeyRows();
    });

    row.append(name, btn);
    return row;
  }));
}

document.addEventListener("keydown", (e) => {
  if (!listeningLane) return;
  e.preventDefault();
  e.stopPropagation();

  if (e.keyCode === 27) {
    listeningLane = null;
    renderKeyRows();
    return;
  }
  if (RESERVED_KEYCODES.has(e.keyCode)) {
    setStatus(`${keyLabel(e)} is reserved (menus, pause or the browser use it); pick another key`);
    return;
  }

  // Start from the current binds, or from arrows if none are set yet.
  const next = {};
  for (const lane of LANES) {
    next[lane.id] = keybinds?.[lane.id] || { keyCode: lane.keyCode, label: lane.arrow };
  }
  const bind = { keyCode: e.keyCode, label: keyLabel(e) };

  // A key can only drive one lane: swap with whichever lane already had it.
  const clash = LANES.find((l) => l.id !== listeningLane && next[l.id].keyCode === bind.keyCode);
  if (clash) next[clash.id] = next[listeningLane];
  next[listeningLane] = bind;

  listeningLane = null;
  const allArrows = LANES.every((l) => next[l.id].keyCode === l.keyCode);
  saveKeybinds(allArrows ? null : next);
  setStatus(`Keybinds: ${LANES.map((l) => next[l.id].label).join(" ")}`);
});

document.querySelectorAll("[data-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    listeningLane = null;
    const preset = PRESETS[btn.dataset.preset];
    saveKeybinds(preset ? structuredClone(preset) : null);
    setStatus(`Keybinds: ${preset ? LANES.map((l) => preset[l.id].label).join(" ") : "arrow keys"}`);
  });
});

const keysDrawer = document.getElementById("keysDrawer");
document.getElementById("keysToggleBtn").onclick = () => {
  modDrawer.classList.add("hidden");
  keysDrawer.classList.toggle("hidden");
};
document.getElementById("closeKeysBtn").onclick = () => {
  listeningLane = null;
  keysDrawer.classList.add("hidden");
  renderKeyRows();
};

renderKeyRows();
loadVersions().then(refreshModList);
// Not an error: only builds run through dedupe_builds.py need the service worker.
swInit.then(() => {
  if (swProblem) console.info(`[hub] shared asset pool off: ${swProblem}. Builds without a manifest.json still play.`);
});
