#!/usr/bin/env node
/**
 * The morning task's repeat check: has an album been recommended before, or
 * its artist too recently? Reads recommendation_history.csv from the store.
 *
 *   node scripts/history-cli.mjs artists "Yussef Dayes" "Oscar Peterson"
 *       every past pick involving each artist, and whether the 90 days are up
 *   node scripts/history-cli.mjs verify store/albums/2027-01-03.json
 *       checks a day's picks; exits 1 if any of them breaks a rule
 *
 * Artists match by the people credited, not the whole string: "Yussef Dayes"
 * finds "Tom Misch & Yussef Dayes", "Oscar Peterson" the "Oscar Peterson Trio".
 */

import { readFile } from "node:fs/promises";
import * as store from "./store.mjs";
import { parseCsv } from "./sections/likes.mjs";

const REST_DAYS = 90;

const norm = s => String(s ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/ø/g, "o").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Everyone an artist credit names, plus the credit as a whole. */
function names(credit) {
  const parts = String(credit).split(/\s*(?:[;,/&+]|\s(?:and|with|feat\.?|featuring|ft\.?|x|y|e)\s)\s*/i);
  const tidy = s => norm(s).replace(/^the /, "")
    .replace(/ (?:trio|quartet|quintet|sextet|septet|octet|ensemble|orchestra|big band|band|group)$/, "");
  return new Set([credit, ...parts].map(tidy).filter(Boolean));
}
const sharesArtist = (a, b) => { const x = names(a); return [...names(b)].some(n => x.has(n)); };

/** A title without edition notes: "Cat (Remastered)" and "Cat" are one album. */
const title = s => norm(String(s).replace(/\s*[([].*$/, "")) || norm(s);
const albumId = url => String(url ?? "").match(/\/album\/([A-Za-z0-9]{22})/)?.[1];

const days = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 864e5);
const describe = r => `${r.date} ${r.artist} — ${r.album}`;

/** What is wrong with recommending `pick` on `date`, given the earlier rows. */
export function problems(pick, date, history) {
  const before = history.filter(r => r.date < date);
  const out = [];
  const same = before.filter(r =>
    (albumId(r.spotify_url) && albumId(r.spotify_url) === albumId(pick.spotify_url))
    || (title(r.album) === title(pick.album) && sharesArtist(r.artist, pick.artist)));
  if (same.length) out.push(`already recommended: ${same.map(describe).join("; ")}`);
  const recent = before.filter(r => !same.includes(r)
    && days(r.date, date) <= REST_DAYS && sharesArtist(r.artist, pick.artist));
  if (recent.length) out.push(`artist featured in the last ${REST_DAYS} days: ${recent.map(describe).join("; ")}`);
  return out;
}

export async function load(config) {
  const text = await store.text(config, config.albums?.historyPath || "recommendation_history.csv");
  if (text == null) throw new Error("no recommendation history in the store");
  const [header, ...rows] = parseCsv(text);
  for (const c of ["date", "artist", "album", "spotify_url"]) {
    if (!header.includes(c)) throw new Error(`the history CSV has no ${c} column`);
  }
  return rows.map(r => Object.fromEntries(header.map((h, i) => [h, r[i]]))).filter(r => r.date);
}

async function main([command, ...args]) {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  if (command === "artists" && args.length) {
    const history = await load(config);
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
    for (const a of args) {
      const past = history.filter(r => sharesArtist(r.artist, a));
      const free = !past.some(r => days(r.date, today) <= REST_DAYS);
      console.log(`${free ? "FREE" : "TOO RECENT"}  ${a}`);
      for (const r of past) console.log(`    not again: ${describe(r)}`);
    }
    return 0;
  }
  if (command === "verify" && args.length === 1) {
    const doc = JSON.parse(await readFile(args[0], "utf8"));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(doc.date) || !doc.albums?.length) throw new Error(`${args[0]} isn't a day's album file`);
    const history = await load(config);
    let bad = 0;
    for (const pick of doc.albums) {
      const found = problems(pick, doc.date, history);
      if (found.length) bad++;
      console.log(`${found.length ? "REJECT" : "ok    "}  ${pick.header}: ${pick.artist} — ${pick.album}`);
      for (const f of found) console.log(`    ${f}`);
    }
    return bad ? 1 : 0;
  }
  console.error("usage: history-cli.mjs artists <name>… | verify <albums/DATE.json>");
  return 2;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  process.exit(await main(process.argv.slice(2)));
}
