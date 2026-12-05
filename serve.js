'use strict';
// serve.js — headless entry point.
//
// Starts the web app and nothing else: no banner, no browser, no interactive
// console. Use it when Yūgen should run like a service (Preview tab, Task
// Scheduler, `node server/serve.js` in a terminal tab, or a container) instead
// of through the ani-cli style console in cli.js.
//
//   YUGEN_PORT=8585   preferred port (falls back to the next free one)
//   YUGEN_HOST=0.0.0.0
//   YUGEN_QUIET=1     silence the request log

const fs = require('fs');
const path = require('path');
const { createServer, networkUrls } = require('./server');

// Hosting platforms set PORT. A local install can set YUGEN_PORT instead.
const PREFERRED = Number(process.env.PORT) || Number(process.env.YUGEN_PORT) || 8585;
const HOST = process.env.YUGEN_HOST || '0.0.0.0';
const QUIET = process.env.YUGEN_QUIET === '1';

// Make the persistence locations before the store opens them. On a host this
// is usually a mounted volume such as /var/data.
const dataFile = process.env.YUGEN_DATA_FILE;
if (dataFile) fs.mkdirSync(path.dirname(path.resolve(dataFile)), { recursive: true });
if (process.env.YUGEN_OFFLINE_DIR) {
  fs.mkdirSync(path.resolve(process.env.YUGEN_OFFLINE_DIR), { recursive: true });
}
const store = require('./store');


/** Try the preferred port, then the next few, so a busy port never fails boot. */
async function listen() {
  for (let port = PREFERRED; port < PREFERRED + 20; port++) {
    try {
      return await createServer({
        port,
        host: HOST,
        onLog: QUIET
          ? () => {}
          : (entry) =>
              console.log(
                `${entry.method} ${entry.path} -> ${entry.status} (${entry.ms}ms)${entry.ip ? ` ${entry.ip}` : ''}`
              ),
      });
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
    }
  }
  throw new Error(`no free port between ${PREFERRED} and ${PREFERRED + 20}`);
}

listen()
  .then(({ port }) => {
    console.log(`Yūgen listening on http://localhost:${port}/`);
    // Which shelf this run is serving. Two apps share one file, and "my list is
    // empty" is almost always the other file being read.
    console.log(`  shelf ${store.DATA_FILE}`);
    const addresses = networkUrls(port);
    for (const address of addresses) {
      console.log(`  on ${address.kind === 'private-network' ? 'your private VPN' : 'your network'}: ${address.url}/`);
    }
    if (!addresses.length) {
      console.log('  no network interface detected — connect to Wi-Fi/Ethernet or configure a private VPN');
    }
    // Warm the caches that the first visitor would otherwise pay for: the home
    // page (popular + genre list + the five home genre rows) and the top
    // abbreviation searches. Runs in the background — boot never waits on the
    // network. Genre ids are Jikan's stable catalogue ids.
    const providers = require('./providers');
    setTimeout(() => {
      providers
        .popular()
        .then(() => providers.searchTitles('attack on titan'))
        .then(() => providers.searchTitles('naruto'))
        .then(() => providers.searchTitles('my hero academia'))
        .then(() => providers.genres())
        .then(() => Promise.all([
          providers.discover(1, 1),  // Action
          providers.discover(22, 1), // Romance
          providers.discover(10, 1), // Fantasy
          providers.discover(4, 1),  // Comedy
          providers.discover(24, 1), // Sci-Fi
        ]))
        .then(() => console.log('cache warm-up complete'))
        .catch(() => {});
    }, 1500);
  })
  .catch((err) => {
    console.error(`Yūgen failed to start: ${err.message}`);
    process.exit(1);
  });
