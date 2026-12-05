'use strict';
/* downloads.js — the client's one view of what is kept on the stick.
 *
 * Two faces of the same machine, so they live together:
 *
 *   • the QUEUE you fill — queueEpisodes() adds episodes, queuedEpisodes() asks
 *     which of a title's episodes are waiting. They are the only two places that
 *     talk to /api/queue's add and list shapes.
 *   • the SHELF that shows it — loadDownloadShelf() draws the Home slot: the
 *     queue's progress and pause state, and the episodes already on disk.
 *
 * Keeping the transport here means a view never invents its own URL or its own
 * idea of "queued"; app.js's title page and watch page both ask these functions.
 * Loaded before app.js; its shared helpers ($, api, esc, icon, toast, posterUrl,
 * sectionHead, bindCards) and `viewSeq` are app.js globals resolved at call
 * time. */

// One poll handle for the whole shelf: re-entering Home (or the background
// repaint) must replace the timer, not add a second one that never stops.
let dlRowTimer = null;

/** Which of a title's episodes are waiting in the download queue. */
async function queuedEpisodes(malId) {
  const q = await api('/api/queue').catch(() => null);
  const out = new Set();
  for (const it of ((q && q.items) || [])) {
    if (String(it.malId) === String(malId)) out.add(String(Number(it.ep)));
  }
  return out;
}

/**
 * Add episodes to the queue. `items` are the { id, ep, ... } rows the route
 * expects; this owns the transport, the caller owns what a row says.
 * Returns how many were actually accepted (already-queued and already-saved
 * episodes are refused server-side, so it can be fewer than asked for).
 */
async function queueEpisodes(items, { lang = 'sub', height = 0 } = {}) {
  const r = await api('/api/queue', {
    method: 'POST',
    body: JSON.stringify({ items, lang, height }),
  });
  return Number(r.added) || 0;
}

/**
 * The shelf that lives on the disk: the "On this device" downloads and the
 * pre-download queue that is filling it.
 *
 * Both are read on every Home visit because both are disk state, not a cached
 * payload — a download that finished while the viewer was away has to show, not
 * the snapshot from before it started. A stick with neither prints nothing at
 * all, which is the right amount of UI for "no downloads yet".
 */
async function loadDownloadShelf(seq) {
  const slot = $('#dlSlot');
  if (!slot) return;
  clearTimeout(dlRowTimer);
  // Independent reads, asked for together: either one failing must not hide the
  // other, and neither should wait on the other.
  const [offRes, qRes] = await Promise.all([
    api('/api/offline').catch(() => null),
    api('/api/queue').catch(() => null),
  ]);
  if (seq != null && seq !== viewSeq) return;
  const data = offRes || {};
  const q = qRes || {};
  const items = (data.items || []).filter((i) => !(data.jobs || []).some((j) => j.state === 'error'));
  const running = (data.jobs || []).filter((j) => j.state === 'running');
  const qItems = q.items || [];
  const qCurrent = q.current && q.current.state === 'running' ? q.current : null;
  if (!items.length && !running.length && !qItems.length && !qCurrent) {
    slot.innerHTML = '';
    return;
  }
  const mb = (bytes) => `${(bytes / (1024 * 1024)).toFixed(bytes > 1024 * 1024 * 1024 ? 0 : 1)} MB`;
  const totalBytes = items.reduce((n, i) => n + (i.bytes || 0), 0);

  let html = '';
  if (qItems.length || qCurrent) {
    const pct = qCurrent && qCurrent.total ? Math.min(99, Math.round((qCurrent.done / qCurrent.total) * 100)) : 0;
    // One honest line for the whole queue: what it is doing, or why it stopped.
    const state = q.paused
      ? `<b>Paused</b>${q.pausedReason ? ` — ${esc(q.pausedReason)}` : ''}`
      : qCurrent
        ? `Saving now: <b>EP ${esc(qCurrent.ep)}${qCurrent.total ? ` (${pct}%)` : ' …'}</b>`
        : q.holding
          ? 'Waiting for playback to finish…'
          : `${qItems.length} episode${qItems.length === 1 ? '' : 's'} waiting`;
    html += `${sectionHead('Download queue', `${qItems.length} queued${qCurrent ? ' · saving now' : ''}`, null, 'clock')}
      <div class="dl-note q-note">${icon('clock', 14)} ${state}</div>
      <div class="dl-list q-list">${qItems.map((i) => {
        const active = qCurrent && String(qCurrent.ep) === String(i.ep) && String(qCurrent.malId) === String(i.malId);
        return `
        <div class="dl-item q-item${active ? ' active' : ''}">
          <a class="dl-main" href="#/watch/${esc(i.malId)}/${esc(i.ep)}">
            <span class="dl-poster">${i.poster ? `<img src="${esc(posterUrl(i.poster))}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : ''}</span>
            <span class="dl-text">
              <span class="dl-title">${esc(i.title || 'Episode ' + i.ep)}</span>
              <span class="dl-sub">EP ${esc(i.ep)}${i.episodeTitle ? ` - (${esc(i.episodeTitle)})` : ''}${i.tries ? ` · retrying (${esc(i.tries)}/${esc(q.maxTries || 2)})` : ''}${active ? ' · saving' : ''}</span>
            </span>
          </a>
          <button class="del" data-q="${esc(i.malId)}:${esc(i.ep)}" title="Remove from the queue" aria-label="Remove from the queue">✕</button>
        </div>`;
      }).join('')}</div>
      <div class="q-actions">
        <button class="btn ghost small" data-q-pause>${q.paused ? 'Resume queue' : 'Pause queue'}</button>
        <button class="btn ghost small" data-q-clear>Clear queue</button>
      </div>`;
  }

  if (items.length || running.length) {
    html += `${sectionHead('On this device', `${items.length} episode${items.length === 1 ? '' : 's'} saved · ${mb(totalBytes)} · plays with no internet`, '#/history', 'download')}
      ${running.length ? `<div class="dl-note">${icon('clock', 14)} Saving ${running.length} episode${running.length === 1 ? '' : 's'} now: <b>${running.map((j) => `EP ${esc(j.ep)}${j.total ? ` (${Math.round((j.done / j.total) * 100)}%)` : ''}`).join(', ')}</b></div>` : ''}
      <div class="dl-list">${items.map((i) => `
        <div class="dl-item">
          <a class="dl-main" href="#/watch/${esc(i.malId)}/${esc(i.ep)}">
            <span class="dl-poster">${i.poster ? `<img src="${esc(posterUrl(i.poster))}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : ''}</span>
            <span class="dl-text">
              <span class="dl-title">${esc(i.title || 'Episode ' + i.ep)}</span>
              <span class="dl-sub">EP ${esc(i.ep)}${i.episodeTitle ? ` - (${esc(i.episodeTitle)})` : ''} · ${mb(i.bytes || 0)}${i.height ? ` · ${esc(i.height)}p` : ''}${(i.subtitles && i.subtitles.length) ? ` · ${i.subtitles.length} subtitle track${i.subtitles.length === 1 ? '' : 's'}` : ''}</span>
            </span>
          </a>
          <button class="del" data-dl="${esc(i.malId)}:${esc(i.ep)}" title="Remove this download" aria-label="Remove this download">✕</button>
        </div>`).join('')}</div>`;
  }

  slot.innerHTML = html;
  bindCards(slot);
  $$('[data-dl]', slot).forEach((b) =>
    b.addEventListener('click', async () => {
      const [malId, ep] = b.dataset.dl.split(':');
      b.disabled = true;
      await api(`/api/offline/${encodeURIComponent(malId)}/${encodeURIComponent(ep)}`, { method: 'DELETE' }).catch(() => {});
      toast('Removed from this device');
      loadDownloadShelf(seq);
    })
  );
  // Removing a queued episode is instant when it is waiting, and stops the
  // writer (reclaiming its files) when it is the one downloading.
  $$('[data-q]', slot).forEach((b) =>
    b.addEventListener('click', async () => {
      const [malId, ep] = b.dataset.q.split(':');
      b.disabled = true;
      await api(`/api/queue/${encodeURIComponent(malId)}/${encodeURIComponent(ep)}`, { method: 'DELETE' }).catch(() => {});
      toast('Removed from the queue');
      loadDownloadShelf(seq);
    })
  );
  const pauseBtn = slot.querySelector('[data-q-pause]');
  if (pauseBtn) pauseBtn.addEventListener('click', async () => {
    pauseBtn.disabled = true;
    await api('/api/queue/pause', { method: 'POST', body: JSON.stringify({ paused: !q.paused }) }).catch(() => {});
    loadDownloadShelf(seq);
  });
  const clearBtn = slot.querySelector('[data-q-clear]');
  if (clearBtn) clearBtn.addEventListener('click', async () => {
    clearBtn.disabled = true;
    await api('/api/queue', { method: 'DELETE' }).catch(() => {});
    toast('Queue cleared');
    loadDownloadShelf(seq);
  });
  // Poll only while something is actually moving. A paused or held queue will
  // not change until the viewer does something, so it does not deserve a timer.
  if (running.length || qCurrent || q.draining) {
    dlRowTimer = setTimeout(() => { if (seq == null || seq === viewSeq) loadDownloadShelf(seq); }, 2500);
  }
}
