#!/usr/bin/env node
/**
 * Approves the playlist sync for your Spotify account. Run it on your own
 * computer, once to set up and again every six months, when Spotify expires
 * the approval:
 *
 *   node scripts/spotify-auth.mjs
 *
 * It asks for the Spotify app's Client ID and Client Secret, opens Spotify's
 * approval page, and stores the result as this repository's Actions secrets
 * through the GitHub CLI — or prints it to paste in by hand if `gh` isn't
 * available. Nothing is written to disk.
 */

import { createServer } from "node:http";
import { createInterface } from "node:readline/promises";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const REPO = "mschachner/ultrafilter";
const REDIRECT = "http://127.0.0.1:8888/callback"; // must match the app's settings exactly
const SCOPES = "playlist-modify-private";

const rl = createInterface({ input: process.stdin, output: process.stdout });
const id = process.env.SPOTIFY_CLIENT_ID || (await rl.question("Client ID: ")).trim();
const secret = process.env.SPOTIFY_CLIENT_SECRET || (await rl.question("Client Secret: ")).trim();
rl.close();
if (!id || !secret) { console.error("Both are needed."); process.exit(1); }

const state = randomBytes(16).toString("hex");
const authorize = "https://accounts.spotify.com/authorize?" + new URLSearchParams({
  client_id: id, response_type: "code", redirect_uri: REDIRECT, scope: SCOPES, state,
});

const code = await new Promise((resolve, reject) => {
  const server = createServer((req, res) => {
    const url = new URL(req.url, REDIRECT);
    if (url.pathname !== "/callback" || url.searchParams.get("state") !== state) {
      res.writeHead(404).end();
      return;
    }
    const got = url.searchParams.get("code");
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" })
      .end(got ? "Approved. You can close this tab and go back to the terminal." : "Spotify did not approve the request.");
    server.close();
    got ? resolve(got) : reject(new Error(`Spotify answered: ${url.searchParams.get("error")}`));
  });
  server.on("error", reject);
  server.listen(8888, "127.0.0.1", () => {
    console.log(`\nApprove the app in your browser. If it doesn't open, go to:\n${authorize}\n`);
    if (process.platform === "darwin") spawnSync("open", [authorize]);
  });
}).catch(err => { console.error(err.message); process.exit(1); });

const res = await fetch("https://accounts.spotify.com/api/token", {
  method: "POST",
  headers: { Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64") },
  body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT }),
});
const doc = await res.json().catch(() => ({}));
if (!res.ok || !doc.refresh_token) {
  console.error(`Spotify refused the sign-in: HTTP ${res.status} ${doc.error_description || doc.error || ""}`);
  process.exit(1);
}

const secrets = {
  SPOTIFY_CLIENT_ID: id,
  SPOTIFY_CLIENT_SECRET: secret,
  SPOTIFY_REFRESH_TOKEN: doc.refresh_token,
};
const saved = Object.entries(secrets).every(([name, value]) =>
  spawnSync("gh", ["secret", "set", name, "--repo", REPO], { input: value, stdio: ["pipe", "ignore", "inherit"] }).status === 0);

if (saved) {
  console.log(`Saved to ${REPO}'s Actions secrets.`);
} else {
  console.log(`\nCouldn't save through the GitHub CLI. Add these three yourself at\n`
    + `https://github.com/${REPO}/settings/secrets/actions\n`);
  for (const [name, value] of Object.entries(secrets)) console.log(`${name}\n${value}\n`);
}
console.log(`To sync now, press "Run workflow" at\nhttps://github.com/${REPO}/actions/workflows/spotify.yml`);
