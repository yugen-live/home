'use strict';
// cli.js — the Yūgen console. This is what Windows/start.vbs opens.
// Starts the web server, prints the addresses it answers on, and offers an
// ani-cli style flow (search -> pick -> episodes -> play in browser).

const readline = require('readline');
const { spawn } = require('child_process');

const { createServer, networkUrls } = require('./server');
const store = require('./store');
const providers = require('./providers');
const { searchTitles } = providers;

const PORT_START = Number(process.env.YUGEN_PORT) || 8585;

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
};
const paint = (code, s) => `${code}${s}${C.reset}`;

const BANNER = `
  ${paint(C.cyan + C.bold, '╔══════════════════════════════════════════════════╗')}
  ${paint(C.cyan + C.bold, '║')}  ${paint(C.bold, 'Yūgen')}${paint(C.cyan, ' .')}  ${paint(C.dim, 'ani-cli · served on your network')}      ${paint(C.cyan + C.bold, '║')}
  ${paint(C.cyan + C.bold, '╚══════════════════════════════════════════════════╝')}
`;

let serverInfo = null;
let rl = null;
let busy = false;

// ---------------------------------------------------------------------------
// helpers

// Open the system browser on any desktop OS the app runs on: Windows
// (cmd start), macOS (open) and Linux/ChromeOS-Crostini (xdg-open). A missing
// opener just means no window pops up — the URL is still printed, so we
// swallow the failure rather than crashing the console.
function openBrowser(url) {
  const cmd =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* no opener available — the URL was printed already */
  }
}

function ask(question) {
  return new Promise((resolve) => rl.question(question, resolve));
}

async function runBusy(fn) {
  if (busy) {
    console.log(paint(C.yellow, '  busy — finish the current action first (or press Ctrl+C).'));
    return;
  }
  busy = true;
  rl.pause();
  try {
    await fn();
  } catch (err) {
    console.log(paint(C.red, `  ✗ ${err.message}`));
  } finally {
    busy = false;
    rl.resume();
    rl.prompt();
  }
}

function printHelp() {
  console.log(`
  ${paint(C.bold, 'commands')}
    search <query>      ani-cli style: search, pick, pick episode, play in browser
    open                open the web player in your browser
    ip                  show all addresses this server is reachable on
    quality <q>         set default quality  (best, 1080, 720, 480, 360)
    dub | sub           switch audio mode (English dub / Japanese sub)
    english | romaji    show English titles, or the original romaji titles
    provider <name>     force a source provider  (auto | hianime | anidb |
                        anineko | gogo) — hianime is ani-cli's own source
                        and the default, so  auto  is usually what you want
    sources             show provider health
    history             list watch history   (history del <n> to remove one)
    clear-history       wipe all history
    fav                 list favorites
    help                this help
    quit                stop the server and exit
`);
}

// ---------------------------------------------------------------------------
// ani-cli style flow

async function flowSearch(query) {
  const items = await searchTitles(query);
  if (!items.length) {
    console.log(paint(C.red, '  No results. Try a different title.'));
    return;
  }
  console.log(paint(C.bold, `  ${items.length} results — pick a number:`));
  items.forEach((it, i) => {
    const score = it.score ? ` ${paint(C.yellow, `★${it.score}`)}` : '';
    const year = it.year ? ` ${paint(C.dim, String(it.year))}` : '';
    console.log(`  ${paint(C.cyan, String(i + 1).padStart(2))}. ${it.title}${year}${score}`);
  });
  const pick = (await ask('  select [1]: ')).trim();
  const idx = pick === '' ? 0 : parseInt(pick, 10) - 1;
  if (isNaN(idx) || idx < 0 || idx >= items.length) {
    console.log(paint(C.red, '  Invalid selection.'));
    return;
  }
  const item = items[idx];
  await flowEpisodes(item);
}

async function flowEpisodes(item) {
  console.log(paint(C.dim, `  loading episodes for ${item.title}…`));
  let data;
  try {
    data = await providers.episodesFor(item.malId);
  } catch (err) {
    console.log(paint(C.red, `  ✗ ${err.message}`));
    return;
  }
  const eps = data.mapping.episodes;
  const shown = eps.slice(0, 40);
  console.log(
    paint(C.bold, `  ${data.mapping.title} — ${eps.length} episodes via ${data.mapping.providerLabel}`) +
      (eps.length > 40 ? paint(C.dim, ` (showing first 40)` ) : '')
  );
  for (let i = 0; i < shown.length; i += 10) {
    console.log('   ' + shown.slice(i, i + 10).map((e) => paint(C.cyan, String(e.number).padStart(4))).join(' '));
  }
  const input = (await ask('  episode (or 1-5 range, empty = 1) [1]: ')).trim();
  const [a, b] = input.split('-').map((s) => parseInt(s, 10));
  let range;
  if (input === '') range = [1, 1];
  else if (b != null && !isNaN(b)) range = [a, b];
  else if (!isNaN(a)) range = [a, a];
  else {
    console.log(paint(C.red, '  Invalid episode.'));
    return;
  }
  for (let ep = range[0]; ep <= range[1]; ep++) {
    const url = `http://localhost:${serverInfo.port}/#/watch/${item.malId}/${ep}`;
    console.log(paint(C.green, `  ▶ Opening EP ${ep} in your browser — ${url}`));
    openBrowser(url);
    if (ep < range[1]) await new Promise((r) => setTimeout(r, 900));
  }
}

// ---------------------------------------------------------------------------
// commands

async function cmdSearch(args) {
  if (!args.length) {
    console.log(paint(C.yellow, '  usage: search <query>'));
    return;
  }
  await flowSearch(args.join(' '));
}

async function cmdHistory() {
  const hist = store.listHistory();
  if (!hist.length) {
    console.log(paint(C.dim, '  No watch history yet.'));
    return;
  }
  hist.forEach((h, i) => {
    const pct = h.duration && h.position ? ` ${paint(C.dim, `${Math.round((h.position / h.duration) * 100)}%`)}` : '';
    console.log(`  ${paint(C.cyan, String(i + 1).padStart(2))}. ${h.title} — EP ${h.ep}${pct}`);
  });
  const del = (await ask('  remove one? (number / n): ')).trim().toLowerCase();
  const n = parseInt(del, 10);
  if (del === 'n' || del === '' || del === 'no') return;
  if (!isNaN(n) && n >= 1 && n <= hist.length) {
    store.deleteHistoryEntry(hist[n - 1].malId);
    console.log(paint(C.green, `  Removed "${hist[n - 1].title}".`));
  } else {
    console.log(paint(C.red, '  Nothing removed.'));
  }
}

async function cmdFav() {
  const favs = store.listFavorites();
  if (!favs.length) {
    console.log(paint(C.dim, '  No favorites yet — tap the heart in the web player.'));
    return;
  }
  favs.forEach((f, i) => {
    console.log(`  ${paint(C.cyan, String(i + 1).padStart(2))}. ${f.title}`);
  });
}

/**
 * One status line per backend, in the order they are tried, labelled the way
 * the web UI labels them — ani-cli first, metadata last.
 */
function printStatuses(statuses) {
  const seen = new Set();
  for (const { name, label, source } of providers.statusMeta()) {
    const s = statuses[name];
    if (!s) continue;
    seen.add(name);
    const mark = source ? '' : paint(C.dim, ' (metadata)');
    console.log(
      `  ${label.padEnd(12)}${s.ok ? paint(C.green, 'online') : paint(C.red, s.detail)}${mark}`
    );
  }
  for (const [name, s] of Object.entries(statuses)) {
    if (seen.has(name)) continue;
    console.log(`  ${name.padEnd(12)}${s.ok ? paint(C.green, 'online') : paint(C.red, s.detail)}`);
  }
}

async function cmdProvider(args) {
  const want = (args[0] || '').toLowerCase();
  if (!want) {
    const statuses = await providers.providerStatus(true);
    printStatuses(statuses);
    const pref = store.getSettings().provider;
    console.log(paint(C.dim, `  preferred provider: ${pref || 'auto (fallback chain)'}`));
    return;
  }
  const known = ['auto', ...providers.STREAM_PROVIDERS.map((p) => p.name)];
  if (!known.includes(want)) {
    console.log(paint(C.yellow, `  provider must be ${known.join(' | ')}`));
    return;
  }
  // Store 'auto' literally, not `undefined`. Clearing the key would let the
  // default (ani-cli) reapply on the next read, so "auto" would silently revert
  // to the pinned source instead of walking the whole fallback chain.
  store.setSettings({ provider: want });
  console.log(paint(C.green, `  provider preference set to ${want}.`));
}

async function cmdQuality(args) {
  const q = (args[0] || '').toLowerCase();
  if (!['best', '1080', '720', '480', '360'].includes(q)) {
    console.log(paint(C.yellow, '  usage: quality best | 1080 | 720 | 480 | 360'));
    return;
  }
  store.setSettings({ quality: q });
  console.log(paint(C.green, `  default quality → ${q}.`));
}

async function cmdSources() {
  printStatuses(await providers.providerStatus(true));
}

// ---------------------------------------------------------------------------
// boot

function printUrls() {
  const port = serverInfo.port;
  console.log(paint(C.bold, '  This device:') + `  http://localhost:${port}`);
  const addresses = networkUrls(port);
  const lans = addresses.filter((entry) => entry.kind === 'lan');
  const privateNetworks = addresses.filter((entry) => entry.kind === 'private-network');
  for (const lan of lans) {
    console.log(paint(C.bold, `  ${lan.interface}:`) + `      ${lan.url}`);
  }
  for (const vpn of privateNetworks) {
    console.log(paint(C.bold, `  ${vpn.interface}:`) + `      ${vpn.url}` +
      paint(C.dim, '   (reachable while you are on that network)'));
  }
  if (!lans.length && !privateNetworks.length) {
    console.log(paint(C.yellow, '  no network address found — connect to Wi-Fi/Ethernet or configure a private VPN.'));
  }
}

async function main() {
  console.log(BANNER);

  // warm the provider health cache immediately so the very first page load
  // can gate on it instead of waiting on timeouts (deduped via refreshPromise)
  providers.providerStatus(true).catch(() => {});

  // find a free port
  let created = null;
  let port = PORT_START;
  for (let tries = 0; tries < 20; tries++) {
    try {
      created = await createServer({
        port,
        host: '0.0.0.0',
        onLog: (log) => {
          const col = log.status < 400 ? C.dim : log.status < 500 ? C.yellow : C.red;
          console.log(
            `  ${paint(col, `${log.method} ${log.path}`)} ${paint(C.dim, `${log.status} ${log.ms}ms`)}`
          );
        },
      });
      break;
    } catch (err) {
      if (err.code === 'EADDRINUSE') {
        port += 1;
        continue;
      }
      throw err;
    }
  }
  if (!created) {
    console.log(paint(C.red, '  Could not find a free port. Aborting.'));
    process.exit(1);
  }
  serverInfo = created;
  const { port: finalPort } = serverInfo;

  console.log(paint(C.green + C.bold, `  server listening on 0.0.0.0:${finalPort} (LAN + localhost)`));
  console.log(paint(C.dim, `  shelf ${store.DATA_FILE}`));
  printUrls();
  console.log();

  // provider health, ani-cli's source first — the same order the web page shows
  printStatuses(await providers.providerStatus(true));
  console.log();

  rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl.setPrompt(paint(C.cyan + C.bold, 'yugen> '));

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return rl.prompt();
    const [cmd, ...args] = trimmed.split(/\s+/);
    switch (cmd.toLowerCase()) {
      case 'help': case 'h': case '?': printHelp(); break;
      case 'search': case 's': await runBusy(() => cmdSearch(args)); break;
      case 'open': openBrowser(`http://localhost:${finalPort}/`); console.log(paint(C.dim, '  opened browser')); break;
      case 'ip': printUrls(); break;
      case 'quality': case 'q': await runBusy(() => cmdQuality(args)); break;
      case 'dub': store.setSettings({ lang: 'dub' }); console.log(paint(C.green, '  audio → English dub')); break;
      case 'sub': store.setSettings({ lang: 'sub' }); console.log(paint(C.green, '  audio → Japanese subtitles')); break;
      case 'english': store.setSettings({ preferEnglish: true }); console.log(paint(C.green, '  titles → English')); break;
      case 'romaji': store.setSettings({ preferEnglish: false }); console.log(paint(C.green, '  titles → original (romaji)')); break;
      case 'provider': await runBusy(() => cmdProvider(args)); break;
      case 'sources': case 'status': await runBusy(cmdSources); break;
      case 'history': case 'hist': await runBusy(cmdHistory); break;
      case 'clear-history': store.clearHistory(); console.log(paint(C.green, '  history cleared')); break;
      case 'fav': case 'favorites': await runBusy(cmdFav); break;
      case 'quit': case 'exit': case 'q': console.log(paint(C.dim, '  goodbye 👋')); process.exit(0); break;
      default: console.log(paint(C.yellow, `  unknown command: ${cmd}  (try help)`));
    }
    rl.prompt();
  });

  rl.prompt();

  // open the browser shortly after boot (YUGEN_NO_BROWSER=1 disables)
  if (!process.env.YUGEN_NO_BROWSER) {
    setTimeout(() => {
      console.log(paint(C.dim, '  opening browser…  (type help for commands)'));
      openBrowser(`http://localhost:${finalPort}/`);
    }, 1400);
  }

  const shutdown = () => {
    console.log(paint(C.dim, '\n  stopping server…'));
    created.server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 800);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(paint(C.red, `\n  fatal: ${err.stack || err.message}`));
  process.exit(1);
});