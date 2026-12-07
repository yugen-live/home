'use strict';
// updater.js — self-update checks for Yūgen.
//
// Two update channels, both non-blocking and both surfacing in the UI:
//
//   1. APP UPDATES — this deployment reads a small manifest (app-update.json)
//      next to the server: { "version": 8, "note": "…" }. Bump the version
//      after editing code so /api/update-status reports the pending build and
//      a hard reload picks up the new client/server code. The manifest makes
//      portable/USB deployments (no git, no npm) first-class: edit one JSON
//      file on the stick and every paired device sees it. The client keeps
//      this QUIET — no popup — because the shelf is opened many times a day
//      and an interstitial toast every visit is noise.
//
//   2. UPSTREAM SOURCE UPDATES — the ani-cli project moves its endpoints and
//      mirrors regularly. Yūgen checks ani-cli's GitHub for a newer
//      release than the version recorded in the manifest and reports it in
//      the footer status bar, so "the sources changed upstream" is visible
//      instead of mysterious. Checking is informational: endpoint/mirror
//      overrides can be pinned locally in providers/sources.json, which the
//      providers read before their baked-in defaults.

const fs = require('fs');
const path = require('path');
const { withRetry } = require('./lib/fetchx');

// The running build's version. Keep it in step with app-update.json: an
// *older* value here makes `updateAvailable` permanently true, which is what
// used to spawn a reload toast on every visit. The client no longer raises
// one (the update watcher is silent by design now), but the reported state
// should still be honest rather than perpetually stale.
const APP_VERSION = 2;
const MANIFEST_PATH = path.join(__dirname, 'app-update.json');
const SOURCES_OVERRIDE_PATH = path.join(__dirname, 'providers', 'sources.json');
const ANI_CLI_RELEASES = 'https://api.github.com/repos/pistil/ani-cli/releases/latest';

const CHECK_INTERVAL = 30 * 60 * 1000; // every 30 minutes

let lastCheck = 0;
let aniCliLatest = null; // { tag, url } | null
let aniCliFailed = false;

function readManifest() {
  try {
    const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    return {
      version: Number(raw.version) || APP_VERSION,
      note: String(raw.note || ''),
      aniCliVersion: raw.aniCliVersion ? String(raw.aniCliVersion) : null,
    };
  } catch {
    return { version: APP_VERSION, note: '', aniCliVersion: null };
  }
}

/** Local endpoint/mirror overrides the providers honour (sources.json). */
function readSourceOverrides() {
  try {
    const raw = JSON.parse(fs.readFileSync(SOURCES_OVERRIDE_PATH, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

/** Best-effort check of ani-cli's latest GitHub release. Never throws. */
async function checkAniCliRelease(currentVersion) {
  try {
    const res = await withRetry(
      () =>
        fetch(ANI_CLI_RELEASES, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'yugen-updater' },
          signal: AbortSignal.timeout(10000),
        }),
      { attempts: 2 }
    );
    if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
    const json = await res.json();
    const tag = String(json.tag_name || '').trim();
    aniCliLatest = tag ? { tag, url: String(json.html_url || '') } : null;
    aniCliFailed = false;
  } catch {
    aniCliFailed = true; // offline or rate-limited — stay quiet, retry later
  }
  lastCheck = Date.now();
  return aniCliLatest;
}

function startUpdater({ onLog = () => {} } = {}) {
  const manifest = readManifest();
  // First check in the background after boot; then on the interval.
  setTimeout(() => {
    checkAniCliRelease(manifest.aniCliVersion).then((rel) => {
      if (rel && manifest.aniCliVersion && rel.tag !== manifest.aniCliVersion) {
        onLog(`ani-cli upstream is at ${rel.tag} (recorded: ${manifest.aniCliVersion})`);
      }
    });
  }, 4000).unref();
  setInterval(() => {
    checkAniCliRelease(manifest.aniCliVersion);
  }, CHECK_INTERVAL).unref();
  return manifest;
}

/** Payload for /api/update-status. */
function updateStatus() {
  const manifest = readManifest();
  const upstream = aniCliLatest
    ? {
        tag: aniCliLatest.tag,
        url: aniCliLatest.url,
        // Compare loosely: "v4.11" vs recorded "4.11" both normalize fine for
        // a visibility feature — we never auto-apply anything.
        newer: manifest.aniCliVersion ? aniCliLatest.tag.replace(/^v/, '') !== manifest.aniCliVersion : false,
        checked: true,
        failed: false,
      }
    : { tag: null, url: null, newer: false, checked: lastCheck > 0, failed: aniCliFailed };
  return {
    app: { version: APP_VERSION, latest: manifest.version, note: manifest.note, updateAvailable: manifest.version > APP_VERSION },
    aniCli: { recorded: manifest.aniCliVersion, ...upstream },
    sourceOverrides: Object.keys(readSourceOverrides()),
  };
}

module.exports = { startUpdater, updateStatus, readSourceOverrides, APP_VERSION };
