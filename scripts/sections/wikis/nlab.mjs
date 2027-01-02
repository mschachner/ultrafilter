/**
 * nLab tab: a handful of random nLab entries with their "Idea" sections.
 *
 * ncatlab.org answers 403 to GitHub Actions runners (since 2026-12-31), so
 * the build never contacts it. It reads the nLab's own file mirror,
 * github.com/ncatlab/nlab-content-html, which holds one directory per page:
 * `name` is the page's name and `content.html` the page as the site renders
 * it. Directories are numbered, not named, so the build first collects every
 * `name` with a partial git clone (the names alone, a few MB), then reads the
 * pages it wants from raw.githubusercontent.com. Links still go to the nLab.
 *
 * Candidates are shuffled with a seed fixed by the date, so the same day's
 * rebuilds agree even before anything is published; the build keeps the ones
 * that have a real Idea section and aren't people, reference, or meta pages.
 * The die on the page draws from the pool fetched here.
 *
 * `resolve(url)` turns a page URL the morning task picked into the same
 * item shape, through the same extractor; `candidates(n)` lists page names
 * for the task to choose from.
 */

import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fetchText, htmlToText, shuffled, firstSentence } from "../../lib.mjs";

const BASE = "https://ncatlab.org";
const MIRROR = "ncatlab/nlab-content-html";
const RAW = `https://raw.githubusercontent.com/${MIRROR}/HEAD/`;

const run = promisify(execFile);
const pageUrl = name => `${BASE}/nlab/show/${encodeURIComponent(name).replace(/%20/g, "+")}`;

// Page-name patterns that are never articles.
const SKIP_NAME = /( > history| > (comments|discussion)|^Sandbox|^HomePage$|^Home Page$|^nlab\b|\bSandbox\b|^Reference$|^Latest changes|^\d{4}$)/i;
const SKIP_CATEGORY = /^(people|reference|meta|redirect|empty|nlab|svg|maths and physics|joke)$/i;

/** Every page in the mirror, as a Map from its name to its directory. */
async function readMirror() {
  const dir = await mkdtemp(join(tmpdir(), "nlab-"));
  const git = (...args) => run("git", args, {
    timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  try {
    await git("clone", "-q", "--depth", "1", "--filter=blob:none", "--no-checkout",
      `https://github.com/${MIRROR}.git`, dir);
    await git("-C", dir, "sparse-checkout", "set", "--no-cone", "/pages/**/name");
    await git("-C", dir, "checkout", "-q", "HEAD");
    const paths = (await readdir(join(dir, "pages"), { recursive: true }))
      .filter(p => p.endsWith("/name"));
    const pages = new Map();
    for (const p of paths) {
      const name = (await readFile(join(dir, "pages", p), "utf8")).trim();
      if (name) pages.set(name, `pages/${dirname(p)}`);
    }
    return pages;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// One clone serves both the draw and the morning task's lead.
let mirror;
const mirrorPages = () => (mirror ??= readMirror());

async function allPages() {
  return [...(await mirrorPages()).keys()].filter(name => !SKIP_NAME.test(name));
}

/** The Idea section (falling back to Definition) as text, or null. Its
 *  <math> elements become $…$ TeX (see htmlToText), which the page typesets. */
function ideaText(page) {
  // The context sidebar carries its own h2s; the article proper starts at
  // the "Contents" heading when the page has one.
  const c = page.indexOf('<h1 id="contents">');
  const html = c === -1 ? page : page.slice(c);
  const heads = [...html.matchAll(/<h2[^>]*>\s*([^<]*)<\/h2>/g)];
  const pick = heads.find(h => /^idea$/i.test(h[1].trim()))
    || heads.find(h => /^(definition|statement|summary)s?$/i.test(h[1].trim()));
  if (!pick) return null;
  const start = pick.index + pick[0].length;
  const next = html.indexOf("<h2", start);
  const seg = html.slice(start, next === -1 ? undefined : next)
    .replace(/<div class="(un_defn|un_remark|un_example|un_theorem|un_prop)[\s\S]*?<\/div>/g, "")
    .replace(/<table[\s\S]*?<\/table>/g, "");
  // Paragraph by paragraph, so the extract stops at a sensible boundary.
  const paras = [...seg.matchAll(/<p>([\s\S]*?)<\/p>/g)]
    .map(p => htmlToText(p[1]))
    .filter(t => t.length > 30);
  if (!paras.length) return null;
  let text = "";
  for (const p of paras) {
    text += (text ? " " : "") + p;
    if (text.length > 500) break;
  }
  return text;
}

async function entry(name) {
  const path = (await mirrorPages()).get(name);
  if (!path) throw new Error(`"${name}" isn't a page name in the nLab mirror`);
  const html = await fetchText(`${RAW}${path}/content.html`);
  const cat = html.match(/class="property">category:\s*(?:<a[^>]*>)?\s*([^<]+)/);
  if (cat && cat[1].split(/,\s*/).some(c => SKIP_CATEGORY.test(c.trim()))) return null;
  if (/This page is a redirect/i.test(html)) return null;
  const extract = ideaText(html);
  if (!extract || extract.length < 80) return null;
  const titleMatch = html.match(/<title>\s*([\s\S]*?)\s+in nLab\s*<\/title>/);
  const title = htmlToText(titleMatch ? titleMatch[1] : name);
  return { title, description: firstSentence(extract), extract, url: pageUrl(name) };
}

/** The page name an nLab URL points at, or null. */
function nameFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname !== "ncatlab.org") return null;
    const m = u.pathname.match(/^\/nlab\/show\/(.+)$/);
    return m ? decodeURIComponent(m[1].replace(/\+/g, " ")) : null;
  } catch { return null; }
}

export async function resolve(url) {
  const name = nameFromUrl(url);
  if (!name) throw new Error(`not an nLab page URL: ${url}`);
  const e = await entry(name);
  if (!e) throw new Error(`"${name}" has no usable Idea section (or is a redirect or meta page)`);
  return e;
}

/** `n` random page names (with URLs), for the morning task to choose among. */
export async function candidates(n, seed) {
  const names = await allPages();
  return shuffled(names, seed).slice(0, n).map(name => ({
    title: name,
    url: pageUrl(name),
  }));
}

export async function build(cfg, { today }) {
  const want = cfg.poolSize ?? 12;
  const names = await allPages();
  if (names.length < 100) throw new Error(`mirror listed only ${names.length} names`);
  const order = shuffled(names, `nlab:${today.key}`);
  const items = [];
  let tried = 0;
  for (const name of order) {
    if (items.length >= want || tried >= want * 4) break;
    tried++;
    try {
      const e = await entry(name);
      if (e) items.push(e);
    } catch (err) {
      console.log(`      nlab skip "${name}" — ${err.message || err}`);
    }
  }
  if (items.length < 3) throw new Error(`only ${items.length} usable entries after ${tried} pages`);
  return { items, perPage: 3, pool: names.length };
}
