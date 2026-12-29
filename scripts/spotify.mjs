#!/usr/bin/env node
/**
 * Keeps six private Spotify playlists in step with the album picks:
 *
 *   Focus, Enjoy, Explore      — the day's pick in that category, whole,
 *                                replaced when a new one is published;
 *   Focus/Enjoy/Explore Archive — every album ever picked in the category,
 *                                oldest first, new ones appended.
 *
 * Reads albums/latest.json and recommendation_history.csv from the store
 * checkout, and records what it has done in spotify.json beside them: the
 * playlists' ids, the album each daily playlist holds, and the albums each
 * archive already has. That file is what makes runs cheap and repeatable.
 * Playlists are found by id, never by name, so one of your own that happens
 * to be called "Focus" is never touched. The caller (spotify.yml) commits it.
 *
 * Needs SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET and SPOTIFY_REFRESH_TOKEN
 * (see spotify-auth.mjs); without any of them it does nothing.
 */

import { readFile } from "node:fs/promises";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import * as store from "./store.mjs";
import { parseCsv } from "./sections/likes.mjs";

const API = "https://api.spotify.com/v1";
const STATE = "spotify.json";
const CATEGORIES = [
  { id: "focus", name: "Focus" },
  { id: "familiar_artist", name: "Enjoy" },
  { id: "new_artist", name: "Explore" },
];
const MAX_WAIT_S = 60;   // longest Retry-After worth sitting out
const PER_REQUEST = 100; // Spotify's cap on items per add or replace

const { SPOTIFY_CLIENT_ID: ID, SPOTIFY_CLIENT_SECRET: SECRET, SPOTIFY_REFRESH_TOKEN: SEED } = process.env;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const warn = msg => console.log(`::warning::${msg}`);

/** Raised when Spotify wants us to stop for now; the next run carries on. */
class Throttled extends Error {}

/* ------------------------------- state ------------------------------- */

const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
let state;

async function loadState() {
  const s = await store.json(config, STATE) || {};
  state = { version: 1, playlists: {}, daily: {}, archive: {}, ...s };
}
const saveState = () => store.write(config, STATE, JSON.stringify(state, null, 1) + "\n");

/* ------------------------------- token ------------------------------- */

/* Spotify may answer a refresh with a replacement refresh token, which
 * retires the old one. A workflow can't rewrite its own secrets, so the
 * replacement is kept in the state file, encrypted with a key derived from
 * the client secret (the repository is public). `seed` fingerprints the
 * secret it descends from, so re-authorizing takes precedence over it. */
const seedPrint = () => createHash("sha256").update(`ultrafilter:${SEED}`).digest("hex").slice(0, 16);
const tokenKey = () => Buffer.from(hkdfSync("sha256", SECRET, "ultrafilter", "spotify refresh token", 32));

function seal(text) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", tokenKey(), iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
function unseal(b64) {
  const buf = Buffer.from(b64, "base64");
  const d = createDecipheriv("aes-256-gcm", tokenKey(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}

async function accessToken() {
  let refresh = SEED;
  if (state.token?.seed === seedPrint()) {
    try { refresh = unseal(state.token.sealed); }
    catch { warn("spotify.json's stored token can't be read (did the client secret change?); using the secret"); }
  }
  for (let attempt = 1; ; attempt++) {
    let res, doc = {};
    try {
      res = await fetch("https://accounts.spotify.com/api/token", {
        method: "POST",
        signal: AbortSignal.timeout(20000),
        headers: { Authorization: "Basic " + Buffer.from(`${ID}:${SECRET}`).toString("base64") },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }),
      });
      doc = await res.json().catch(() => ({}));
    } catch (err) {
      if (attempt === 3) throw err;
    }
    if (res?.ok && doc.access_token) {
      if (doc.refresh_token && doc.refresh_token !== refresh) {
        state.token = { seed: seedPrint(), sealed: seal(doc.refresh_token) };
        await saveState();
      }
      return doc.access_token;
    }
    if (doc.error === "invalid_grant") {
      throw new Error("Spotify's sign-in has expired (it lasts six months) or was revoked. "
        + "Run `node scripts/spotify-auth.mjs` to approve it again.");
    }
    if (doc.error === "invalid_client") {
      throw new Error("Spotify rejected SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET.");
    }
    if (attempt === 3) throw new Error(`Spotify token request failed: HTTP ${res?.status} ${doc.error || ""}`);
    await sleep(2000 * attempt);
  }
}

/* -------------------------------- API -------------------------------- */

let bearer;

async function api(method, path, body) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(path.startsWith("https:") ? path : API + path, {
        method,
        signal: AbortSignal.timeout(20000),
        headers: { Authorization: `Bearer ${bearer}`, ...(body && { "Content-Type": "application/json" }) },
        body: body && JSON.stringify(body),
      });
    } catch (err) {
      // An add or create that timed out may have gone through: don't repeat it.
      if (method === "POST" || attempt === 3) throw err;
      await sleep(2000 * attempt);
      continue;
    }
    const text = await res.text();
    if (res.ok) return text ? JSON.parse(text) : {};
    if (res.status === 429) {
      const wait = Number(res.headers.get("retry-after")) || 5;
      if (text.includes("QUOTA_EXCEEDED")) throw new Throttled("Spotify's usage quota is spent");
      if (wait > MAX_WAIT_S || attempt === 5) throw new Throttled(`Spotify asked for a ${wait}s pause`);
      await sleep(wait * 1000);
      continue;
    }
    if (res.status >= 500 && method !== "POST" && attempt < 3) {
      await sleep(2000 * attempt);
      continue;
    }
    const err = new Error(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
}

async function albumTracks(id) {
  const uris = [];
  let next = `/albums/${id}/tracks?limit=50`;
  while (next) {
    const page = await api("GET", next);
    // A track swapped for its local equivalent is added by its original URI.
    for (const t of page.items) uris.push(t.linked_from?.uri || t.uri);
    next = page.next;
  }
  await sleep(100);
  return uris;
}

const norm = s => String(s).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** The same title, allowing one side a suffix: "Cat" and "Cat (Remastered)". */
const sameTitle = (a, b) => {
  const strip = s => norm(s.replace(/\s*[([].*$/, "")) || norm(s);
  return norm(a) === norm(b) || strip(a) === strip(b);
};

/** The Spotify album id of a pick, searching when it only has a search link; null if not found. */
async function albumId(pick) {
  const m = String(pick.spotify_url || "").match(/open\.spotify\.com\/(?:intl-[a-z]+\/)?album\/([A-Za-z0-9]{22})/);
  if (m) return m[1];
  const q = encodeURIComponent(`${pick.artist} ${pick.album}`);
  const found = (await api("GET", `/search?type=album&limit=10&q=${q}`)).albums?.items || [];
  const byArtist = found.filter(a => a?.artists?.some(x => norm(x.name) === norm(pick.artist)));
  return (byArtist.find(a => norm(a.name) === norm(pick.album))
    || byArtist.find(a => sameTitle(a.name, pick.album)))?.id || null;
}

async function playlist(name, description) {
  if (!state.playlists[name]) {
    const made = await api("POST", "/me/playlists", { name, description, public: false });
    state.playlists[name] = made.id;
    await saveState();
    console.log(`ok    spotify — created "${name}"`);
  }
  return `/playlists/${state.playlists[name]}/items`;
}

/* ------------------------------- syncs ------------------------------- */

async function syncDaily({ id, name }, latest) {
  const pick = latest?.albums?.find(a => a.category === id);
  if (!pick) throw new Error(`no ${name} pick in albums/latest.json`);
  const label = `${pick.artist} — ${pick.album}`;
  const album = await albumId(pick);
  if (!album) throw new Error(`"${label}" wasn't found on Spotify, so the ${name} playlist is unchanged`);
  if (state.daily[id] === album) return console.log(`--    spotify — ${name} already has ${label}`);

  const uris = await albumTracks(album);
  if (!uris.length) throw new Error(`"${label}" has no tracks on Spotify, so the ${name} playlist is unchanged`);
  const items = await playlist(name, `The day's ${name} album from Ultrafilter. Replaced with each new pick.`);
  // Forget the old album first, so a replace that dies halfway is redone.
  delete state.daily[id];
  await saveState();
  await api("PUT", items, { uris: uris.slice(0, PER_REQUEST) });
  for (let i = PER_REQUEST; i < uris.length; i += PER_REQUEST) {
    await api("POST", items, { uris: uris.slice(i, i + PER_REQUEST) });
  }
  state.daily[id] = album;
  await saveState();
  console.log(`ok    spotify — ${name}: ${label} (${uris.length} tracks)`);
}

async function syncArchive({ id, name }, history) {
  const title = `${name} Archive`;
  const done = new Set(state.archive[id] || []);
  const missing = [];
  let batch = [], batchIds = [], added = 0;

  async function flush() {
    if (!batch.length) return;
    const items = await playlist(title, `Every ${name} album Ultrafilter has recommended.`);
    for (let i = 0; i < batch.length; i += PER_REQUEST) {
      await api("POST", items, { uris: batch.slice(i, i + PER_REQUEST) });
    }
    state.archive[id] = [...(state.archive[id] || []), ...batchIds];
    await saveState();
    added += batchIds.length;
    batch = []; batchIds = [];
  }

  for (const pick of history.filter(p => p.category === id)) {
    let album, uris;
    try {
      album = await albumId(pick);
      if (album && done.has(album)) continue;
      uris = album ? await albumTracks(album) : [];
    } catch (err) {
      if (err.status !== 404 && err.status !== 400) throw err;
      uris = [];   // the album's page is gone
    }
    if (!uris.length) { missing.push(`${pick.artist} — ${pick.album}`); continue; }
    // Whole albums per request, so an interrupted run never leaves half of one.
    if (batch.length + uris.length > PER_REQUEST) await flush();
    batch.push(...uris);
    batchIds.push(album);
    done.add(album);
  }
  await flush();
  if (missing.length) warn(`${title}: not found on Spotify: ${missing.join("; ")}`);
  console.log(`ok    spotify — ${title}: ${added} added, ${state.archive[id]?.length || 0} albums in all`);
}

async function readHistory() {
  const text = await store.text(config, config.albums?.historyPath || "recommendation_history.csv");
  if (text == null) throw new Error("no recommendation history in the store");
  const [header, ...rows] = parseCsv(text);
  for (const c of ["date", "category", "artist", "album", "spotify_url"]) {
    if (!header.includes(c)) throw new Error(`the history CSV has no ${c} column`);
  }
  return rows.map(r => Object.fromEntries(header.map((h, i) => [h, r[i]])))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/* -------------------------------- main ------------------------------- */

if (!ID || !SECRET || !SEED) {
  console.log("::notice::Spotify isn't set up (see \"Spotify playlists\" in the README); nothing to do.");
  process.exit(0);
}

let failed = false;
const fail = err => { failed = true; console.log(`::error::${err.message || err}`); };

try {
  await loadState();
  bearer = await accessToken();
  // The day's playlists come first: if the quota runs out, it's the archive that waits.
  const latest = await store.json(config, config.albums?.path || "albums/latest.json");
  for (const c of CATEGORIES) {
    try { await syncDaily(c, latest); }
    catch (err) { fail(err); if (err instanceof Throttled) throw err; }
  }
  const history = await readHistory();
  for (const c of CATEGORIES) {
    try { await syncArchive(c, history); }
    catch (err) {
      if (err instanceof Throttled) { warn(`${err.message}; the archives will continue on the next run`); break; }
      fail(err);
    }
  }
} catch (err) {
  if (!(err instanceof Throttled)) fail(err);
}
process.exit(failed ? 1 : 0);
