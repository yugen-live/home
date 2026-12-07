'use strict';
// downloads-api.js — the HTTP surface for "keep episodes on the stick".
//
// Two resources, one domain. /api/offline is a single episode you are watching
// right now: it resolves immediately and may already be running. /api/queue is a
// list that outlives the request, drained unattended by queue.js. They belong in
// one file because they share one guarantee — a queued episode and a hand
// download must produce the same folder on disk — which is why both resolve
// through the same function, injected here as `resolveForDownload`.
//
// This module owns only the request shapes. The work lives in offline.js (one
// episode) and queue.js (the waiting list), and the resolver comes from
// server.js, where the provider stack is wired. server.js routes by `owns()`.

const store = require('./store');
const offline = require('./offline');
const queue = require('./queue');

/**
 * Build the handler for the two resources.
 *
 * @param resolveForDownload  resolve one episode exactly as playing it would
 *                            (see server.js) — the shared guarantee above
 * @param readBody            parse a JSON request body
 * @param sendJson/sendError  the server's response helpers
 */
function createDownloadsApi({ resolveForDownload, readBody, sendJson, sendError }) {
  /** Paths this module answers, so the caller routes without knowing the list. */
  const owns = (p) =>
    p === '/api/offline' || p.startsWith('/api/offline/') || p === '/api/queue' || p.startsWith('/api/queue/');

  async function handle(req, res, p, { token } = {}) {
    // ---- what is saved on this device
    if (p === '/api/offline' && req.method === 'GET') {
      return sendJson(res, 200, { items: offline.savedEpisodes(), jobs: offline.listJobs() });
    }
    if (p === '/api/offline' && req.method === 'POST') {
      const body = await readBody(req);
      const malId = String(body.id || body.malId || '');
      const ep = Number(body.ep);
      if (!malId || !ep) return sendError(res, 400, 'malId and ep required');
      const existing = store.getOffline(malId, ep);
      // Files are verified, not assumed: an index entry whose folder is gone is
      // just a stale row, and this episode should be downloaded again.
      if (existing && offline.hasFiles(existing)) {
        return sendJson(res, 200, { saved: existing, job: offline.progressFor(malId, ep) });
      }
      const lang = body.lang === 'dub' ? 'dub' : 'sub';
      const height = Number(body.height) || Number(store.getSettings().downloadQuality) || 720;
      // Resolution happens inside the job, so the request returns at once and the
      // button shows progress; a source that cannot be captured surfaces its
      // reason on the job instead of as a failed request nobody is watching.
      const job = offline.start({
        malId,
        ep,
        lang,
        height,
        token,
        resolve: () => resolveForDownload(malId, ep, lang),
      });
      return sendJson(res, 200, { job });
    }
    const offlineDel = p.match(/^\/api\/offline\/([^/]+)\/(\d+)$/);
    if (offlineDel && req.method === 'DELETE') {
      return sendJson(res, 200, await offline.remove(offlineDel[1], Number(offlineDel[2])));
    }

    // ---- the binge queue: a list of episodes to save, drained unattended.
    //
    // Deliberately not the same endpoint as /api/offline: those calls are jobs
    // you are watching (they resolve now, and one of them may be running), while
    // these describe a list that outlives the request and is meant to be left
    // alone. GET always answers with a complete shape, including before anything
    // has ever been queued, so the UI never has to guess.
    if (p === '/api/queue' && req.method === 'GET') {
      return sendJson(res, 200, queue.status());
    }
    if (p === '/api/queue' && req.method === 'POST') {
      const body = await readBody(req);
      // Either a batch ({ items: [...] }) or one episode described by the body.
      const raw = Array.isArray(body.items) ? body.items : [body];
      const lang = body.lang === 'dub' ? 'dub' : 'sub';
      const height = Number(body.height) || 0;
      const items = raw.map((it) => ({
        malId: String(it.id || it.malId || ''),
        ep: Number(it.ep),
        title: it.title || '',
        episodeTitle: it.episodeTitle || '',
        poster: it.poster || '',
      }));
      if (!items.length || items.some((it) => !it.malId || !it.ep)) {
        return sendError(res, 400, 'each queued episode needs an id and an ep');
      }
      const added = queue.add(items, { lang, height });
      return sendJson(res, 200, { added, ...queue.status() });
    }
    if (p === '/api/queue' && req.method === 'DELETE') {
      return sendJson(res, 200, await queue.clear());
    }
    if (p === '/api/queue/pause' && req.method === 'POST') {
      const body = await readBody(req);
      // Resuming is always allowed; pausing reports why when the caller knows
      // (the worker sets its own reason when it stops itself after failures).
      return sendJson(res, 200, queue.setPaused(body.paused !== false, body.reason || 'paused by the viewer'));
    }
    const queueDel = p.match(/^\/api\/queue\/([^/]+)\/(\d+)$/);
    if (queueDel && req.method === 'DELETE') {
      return sendJson(res, 200, await queue.remove(queueDel[1], Number(queueDel[2])));
    }

    return sendError(res, 404, `Unknown API: ${p}`);
  }

  return { owns, handle };
}

module.exports = { createDownloadsApi };
