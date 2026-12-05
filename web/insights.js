'use strict';
/* insights.js — the two read-only summary views: your stats and the airing week.
 *
 * Both ask the server for something it already computed (server/stats.js,
 * server/calendar.js) and only draw it; there is no state here beyond the
 * request, and nothing here touches the player or the catalogue. That is why
 * they live in their own file rather than in the middle of app.js: a page of
 * derived numbers has no reason to sit beside the watch page.
 *
 * Loaded before app.js and registered in its router by name (see the `routes`
 * table). The shared UI helpers it draws with ($, esc, icon, api, sectionHead,
 * emptyState, errorBox, cardHtml, bindCards, posterUrl, fmtDate) are app.js
 * globals, resolved when a view is rendered rather than when this file loads. */

/** Seconds as a person says them: "3h 12m", "48m", "—". */
function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (!s) return '—';
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/**
 * "What have I actually watched?" — all of it computed on the shelf itself.
 *
 * The server does the arithmetic (server/stats.js) and takes the viewer's own
 * timezone so "today" and the streak land on their clock. This page only draws:
 * four headline numbers, a quarter of daily activity, the genres the time went
 * to, and a sub/dub split.
 */
async function statsView() {
  // The browser's own offset, so a day boundary is the viewer's midnight.
  const tz = new Date().getTimezoneOffset();
  let data;
  try {
    data = await api(`/api/stats?tz=${encodeURIComponent(tz)}`);
  } catch (err) {
    $('#app').innerHTML = `<div class="page">${errorBox('Could not work out your stats', err.message || String(err))}</div>`;
    return;
  }

  // Register for the live ticker before any early return, so a stats page left
  // open starts counting the moment something is watched. Only a real change
  // repaints; an identical answer is left exactly as it is.
  onLiveReload(async () => {
    let fresh;
    try { fresh = await api(`/api/stats?tz=${encodeURIComponent(tz)}`); } catch { return; }
    if (JSON.stringify(fresh) === JSON.stringify(data)) return;
    await statsView();
  });

  const cards = [
    { label: 'Time watched', value: fmtDuration(data.seconds), icon: 'clock' },
    { label: 'Episodes finished', value: String(data.episodesWatched || 0), icon: 'check' },
    { label: 'Titles', value: String(data.titles || 0), icon: 'tv' },
    { label: 'Day streak', value: `${data.streakDays || 0}`, icon: 'spark' },
  ];

  let html = '<div class="page">';
  html += `<div class="page-head"><div><h1 class="page-title">Your stats</h1><p class="page-sub">${data.episodesWatched
    ? `Counted from ${data.titles} title${data.titles === 1 ? '' : 's'} on this device${data.since ? ` since ${esc(fmtDate(data.since))}` : ''}.`
    : 'Nothing watched yet.'}</p></div>`;
  html += '<a class="btn ghost small" href="#/history">History</a></div>';

  if (!data.episodesWatched && !data.activeDays) {
    html += emptyState('clock', 'Nothing watched yet', 'Play an episode and your time, streak and favourite genres show up here. Everything is counted on this device — nothing is sent anywhere.');
    html += '</div>';
    $('#app').innerHTML = html;
    return;
  }

  html += '<div class="stat-grid">';
  for (const c of cards) {
    html += `<div class="stat-card"><div class="sc-ic">${icon(c.icon, 18)}</div><div class="sc-val">${esc(c.value)}</div><div class="sc-lbl">${esc(c.label)}</div></div>`;
  }
  html += '</div>';

  // ---- the quarter view: twelve columns of seven days ----------------------
  const days = data.heatmap || [];
  const firstDow = days.length ? new Date(`${days[0].day}T00:00:00Z`).getUTCDay() : 0;
  let heat = '';
  for (let i = 0; i < firstDow; i += 1) heat += '<span class="heat-cell pad"></span>';
  for (const d of days) {
    const n = d.episodes || 0;
    heat += `<span class="heat-cell l${Number(d.level) || 0}" title="${esc(d.day)} — ${n} episode${n === 1 ? '' : 's'}${d.seconds ? ` · ${fmtDuration(d.seconds)}` : ''}"></span>`;
  }
  html += '<section class="stat-sec">';
  html += sectionHead('Last 12 weeks', `${data.activeDays} active day${data.activeDays === 1 ? '' : 's'}`, null, 'clock');
  html += `<div class="heat-wrap"><div class="heat-grid">${heat}</div>
    <div class="heat-legend"><span>less</span><span class="heat-cell l0"></span><span class="heat-cell l1"></span><span class="heat-cell l2"></span><span class="heat-cell l3"></span><span class="heat-cell l4"></span><span>more</span></div>
  </div>`;
  html += '</section>';

  // ---- what the time went to -------------------------------------------------
  const genres = data.topGenres || [];
  if (genres.length) {
    const max = Math.max(1, ...genres.map((g) => g.count));
    html += '<section class="stat-sec">';
    html += sectionHead('What you watch', 'by genre, per title', null, 'spark');
    html += '<div class="genre-list">';
    for (const g of genres) {
      html += `<div class="genre-row"><span class="gr-name">${esc(g.name)}</span><span class="gr-track"><i style="width:${Math.round((g.count / max) * 100)}%"></i></span><span class="gr-count">${g.count}</span></div>`;
    }
    html += '</div></section>';
  }

  // ---- sub or dub ------------------------------------------------------------
  const sub = (data.lang && data.lang.sub) || 0;
  const dub = (data.lang && data.lang.dub) || 0;
  const total = sub + dub;
  if (total) {
    const subPct = Math.round((sub / total) * 100);
    html += '<section class="stat-sec">';
    html += sectionHead('Audio', total ? `${total} episode${total === 1 ? '' : 's'} tracked` : '', null, 'audio');
    html += `<div class="lang-split"><div class="ls-bar"><i class="ls-sub" style="width:${subPct}%"></i><i class="ls-dub" style="width:${100 - subPct}%"></i></div>
      <div class="ls-key"><span><b>${sub}</b> subtitled (${subPct}%)</span><span><b>${dub}</b> dub (${100 - subPct}%)</span></div></div>`;
    html += '</section>';
  }

  // ---- the shows the time went into ------------------------------------------
  const titles = data.topTitles || [];
  if (titles.length) {
    html += '<section class="stat-sec">';
    html += sectionHead('Most watched', 'by time on this device', null, 'film');
    html += '<div class="top-list">';
    for (const t of titles) {
      html += `<a class="top-item" href="#/anime/${esc(t.malId)}">
        ${t.poster ? `<img src="${esc(posterUrl(t.poster))}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />` : '<img alt="" />'}
        <span class="ti-body"><span class="ti-title">${esc(t.title || ('MAL ' + t.malId))}</span>
        <span class="ti-sub">${t.episodes} episode${t.episodes === 1 ? '' : 's'} · ${fmtDuration(t.seconds)}</span></span>
        <span class="ti-go">${icon('arrow', 15)}</span>
      </a>`;
    }
    html += '</div></section>';
  }

  html += '</div>';
  $('#app').innerHTML = html;
}

/**
 * The airing week: the Home "New episodes" feed, grouped by the day a show
 * airs. Built from the same cached provider call, so it costs nothing extra.
 */
async function calendarView() {
  const tz = new Date().getTimezoneOffset();
  let data;
  try {
    data = await api(`/api/calendar?tz=${encodeURIComponent(tz)}`);
  } catch (err) {
    $('#app').innerHTML = `<div class="page">${errorBox('Could not load the schedule', err.message || String(err))}</div>`;
    return;
  }

  // The airing week is the view most worth keeping live: it rolls over at
  // midnight and a show's next episode appears while the page sits open.
  onLiveReload(async () => {
    let fresh;
    try { fresh = await api(`/api/calendar?tz=${encodeURIComponent(tz)}`); } catch { return; }
    if (JSON.stringify(fresh) === JSON.stringify(data)) return;
    await calendarView();
  });

  const days = data.days || [];
  const unscheduled = data.unscheduled || [];
  let html = '<div class="page">';
  html += `<div class="page-head"><div><h1 class="page-title">New episodes</h1><p class="page-sub">${data.total ? `${data.total} title${data.total === 1 ? '' : 's'} airing this season.` : 'Nothing airing right now.'}</p></div>`;
  html += '<a class="btn ghost small" href="#/">Home</a></div>';

  if (!days.some((d) => d.items.length) && !unscheduled.length) {
    html += emptyState('tv', 'No schedule right now', 'The catalogue is not reporting airing shows — MyAnimeList being down is the usual reason. The rest of the app still works.');
    html += '</div>';
    $('#app').innerHTML = html;
    return;
  }

  for (const d of days) {
    if (!d.items.length) continue;
    html += `<section class="cal-day${d.today ? ' today' : ''}">`;
    html += `<h2 class="cal-day-name">${esc(d.name)}${d.today ? ' <span class="cal-today">today</span>' : ''}<span class="cal-count">${d.items.length}</span></h2>`;
    html += `<div class="row">${d.items.map((it) => cardHtml(it, { lang: 'new' })).join('')}</div>`;
    html += '</section>';
  }
  if (unscheduled.length) {
    // Entries whose catalogue carries no broadcast day — still airing, just not
    // on a stated day. Listed rather than dropped; a missing day is a missing
    // day, not a reason to hide a show.
    html += '<section class="cal-day">';
    html += '<h2 class="cal-day-name">Airing this season<span class="cal-count">' + unscheduled.length + '</span></h2>';
    html += `<div class="row">${unscheduled.map((it) => cardHtml(it, { lang: 'new' })).join('')}</div>`;
    html += '</section>';
  }

  html += '</div>';
  $('#app').innerHTML = html;
  bindCards($('#app'));
}
