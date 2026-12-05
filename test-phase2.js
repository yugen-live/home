'use strict';
/* Unit and integration tests for the Phase-2 modules: the binge queue
   (queue.js) and the subtitle capture in offline.js.

   These are deliberately *almost* offline. The playlist parsing is pure, but the
   queue is only meaningful against a real download, so the suite stands up a
   tiny fixture HTTP server in front of offline.js and lets the queue drain
   against it. Nothing touches a CDN: the fixture is localhost, which is also
   the only way to prove the subtitle capture actually fetches and rewrites a
   caption track end to end.

     E:\\Yūgen\\Shared\\runtime\\node\\node.exe test-phase2.js                       */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

// Point BOTH the shelf and the media library at a scratch folder BEFORE
// requiring them: both resolve their paths once, at load.
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'yugen-phase2-'));
process.env.YUGEN_DATA_FILE = path.join(SCRATCH, 'data.json');
process.env.YUGEN_OFFLINE_DIR = path.join(SCRATCH, 'offline');
process.env.YUGEN_FILLER_FILE = path.join(SCRATCH, 'filler.json');

const store = require('./store');
const offline = require('./offline');
const hls = require('./hls');
const queue = require('./queue');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${label}`);
  }
}
const eq = (a, b, label) => ok(a === b, `${label}${a === b ? '' : ` (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Drive the worker by hand so a 1.5s poll interval does not become 1.5s of
 *  test time. tick() is single-flight, so racing the real timer is safe. */
async function waitFor(cond, ms = 6000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    queue.tick();
    if (cond()) return true;
    await sleep(20);
  }
  return false;
}

const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };

const VTT_EN = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello\n';
const VTT_SIGNS = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n[sign]\n';

/**
 * A source in miniature: a master with two subtitle renditions (one a playlist
 * of VTT, one a plain VTT file — the two shapes captureSubtitles has to handle)
 * and a 720p media playlist with two segments. `/slow/` is the same shape with
 * a delay on every segment, so a download can be caught mid-flight.
 */
function fixtureFiles() {
  // Every URI is relative to the playlist that names it, exactly like a real
  // master: filenames only, resolved against the master's own directory.
  const media = (n, greedy) =>
    `#EXTM3U\n#EXT-X-TARGETDURATION:10\n${Array.from({ length: n }, (_, i) =>
      `#EXTINF:10,\nseg${i}.${greedy ? 'm4s' : 'ts'}`).join('\n')}\n#EXT-X-ENDLIST\n`;
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Signs",LANGUAGE="en",FORCED=YES,URI="signs.vtt"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Japanese",LANGUAGE="ja",URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720,SUBTITLES="subs"
index.m3u8
`;
  return {
    '/v/master.m3u8': master,
    '/v/index.m3u8': media(2, false),
    '/v/seg0.ts': 'x'.repeat(120),
    '/v/seg1.ts': 'y'.repeat(120),
    '/v/en.m3u8': '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\n0.vtt\n#EXT-X-ENDLIST\n',
    '/v/0.vtt': VTT_EN,
    '/v/signs.vtt': VTT_SIGNS,
    '/slow/master.m3u8': master,
    '/slow/index.m3u8': media(6, true),
    ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`/slow/seg${i}.m4s`, 'z'.repeat(120)])),
    '/slow/en.m3u8': '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\n0.vtt\n#EXT-X-ENDLIST\n',
    '/slow/0.vtt': VTT_EN,
    '/slow/signs.vtt': VTT_SIGNS,
  };
}

(async () => {
  // ----------------------------------------------------- playlist planning

  console.log('\noffline — planning files, including a subfolder prefix');

  const media = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="../k/key.bin"\n#EXTINF:10,\nseg-1.ts\n#EXTINF:10,\n../seg-2.ts\n#EXT-X-ENDLIST';
  const plan = hls.planFiles(media, 'https://cdn.example.com/v/hd/720.m3u8', 'TOK', 'sub0/');
  eq(plan.downloads.length, 3, 'the key and both segments are queued');
  ok(plan.downloads.every((d) => d.file.startsWith('sub0/')), 'every file lands under the folder prefix');
  ok(plan.playlist.includes('seg00001.ts?k=TOK') && plan.playlist.includes('URI="sub0/key.bin?k=TOK"'),
    'the prefix is applied to the rewritten URIs too, so they resolve against the episode root');

  // --------------------------------------------------- subtitle renditions

  console.log('\noffline — reading the subtitle renditions out of a master');

  const base = 'https://cdn.example.com/v/master.m3u8';
  const masterText = fixtureFiles()['/v/master.m3u8'];
  const rends = hls.subtitleRenditions(masterText, base, 'subs');
  eq(rends.length, 2, 'only TYPE=SUBTITLES renditions are taken (the audio rendition is not)');
  eq(rends[0].name, 'English', 'the NAME attribute names the track');
  eq(rends[0].lang, 'en', 'the LANGUAGE attribute carries the language');
  eq(rends[0].url, 'https://cdn.example.com/v/en.m3u8', 'a relative URI resolves against the master');
  eq(rends[1].name, 'Signs', 'the second rendition is read too');
  ok(rends[1].forced === true && rends[0].forced === false, 'FORCED is carried, not assumed');
  eq(hls.subtitleRenditions(masterText, base, 'other').length, 0, 'a group the master does not declare yields nothing');
  eq(hls.subtitleRenditions(masterText, base, '').length, 2, 'no group means every subtitle rendition is taken');
  eq(hls.subtitleRenditions('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nx.m3u8\n', base).length, 0,
    'a master with no subtitle renditions is simply empty, not an error');

  const vars = hls.variantsOf(masterText, base);
  eq(vars.length, 1, 'the master yields its one variant');
  eq(vars[0].subsGroup, 'subs', 'and that variant remembers which subtitle group it points at');
  eq(vars[0].audioGroup, '', 'a variant with no AUDIO group says so');

  const localMaster = hls.buildLocalMaster({
    media: 'index.m3u8',
    bandwidth: 800000,
    subs: [{ name: 'English', lang: 'en', groupId: 'subs', isDefault: true, uri: 'sub0.m3u8' }],
  });
  ok(localMaster.includes('TYPE=SUBTITLES') && localMaster.includes('URI="sub0.m3u8"'),
    'the local master re-declares the captured caption track');
  ok(localMaster.includes('SUBTITLES="subs"') && localMaster.includes('\nindex.m3u8'),
    'and points its stream at the local media playlist, not the remote one');

  // ------------------------------------------------------------- the queue

  console.log('\nqueue — the shape of status(), with nothing configured');

  const empty = queue.status();
  for (const key of ['items', 'pending', 'current', 'draining', 'paused', 'pausedBy', 'pausedReason', 'holding', 'failures', 'lastError', 'lastDone', 'saved', 'maxTries', 'maxConsecutiveFailures']) {
    ok(key in empty, `status() always carries "${key}"`);
  }
  eq(empty.pending, 0, 'before anything is queued, nothing is pending');
  eq(empty.draining, false, 'and it is not draining');
  eq(empty.current, null, 'with no current job');

  // ------------------------------------------------------------- the fixture

  const files = fixtureFiles();
  let BASE = '';
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    if (pathname.startsWith('/slow/seg')) await sleep(250);
    const body = files[pathname];
    if (body === undefined) { res.writeHead(404); res.end('no'); return; }
    const type = /\.(m3u8)$/.test(pathname) ? 'application/vnd.apple.mpegurl'
      : /\.vtt$/.test(pathname) ? 'text/vtt' : 'video/mp2t';
    res.writeHead(200, { 'Content-Type': type });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  BASE = `http://127.0.0.1:${server.address().port}`;

  // -------------------------------------- fetching a playlist (hls.js)
  // Retrieval used to live in offline.js; it belongs with the reading. These
  // walk a real master down to its media playlist against the fixture — and
  // prove the one shape that cannot be saved is refused, not saved silent.

  console.log('\nhls — fetching a playlist and walking it down to the media one');

  const fetched = await hls.fetchPlaylist(`${BASE}/v/master.m3u8`, { referer: `${BASE}/` });
  ok(/^#EXTM3U/.test(fetched.trim()), 'fetchPlaylist returns the fetched text');

  const walked = await hls.resolveMedia({ url: `${BASE}/v/master.m3u8`, referer: `${BASE}/`, height: 720 });
  eq(walked.height, 720, 'the chosen variant is kept for its height');
  eq(walked.chosen.subsGroup, 'subs', 'and its subtitle group rides along for the caption pass');
  ok(walked.mediaUrl.endsWith('/v/index.m3u8'), 'the media playlist is the variant the master pointed at');
  ok(/^#EXTM3U/.test(walked.master.trim()), 'the untouched master comes back too, since captions live only there');

  // A demuxed variant would save as silent video, so it must be refused with a
  // reason rather than handed back looking fine.
  files['/demux/master.m3u8'] = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Japanese",URI="a.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720,AUDIO="a"\nindex.m3u8\n';
  let demuxErr = null;
  try { await hls.resolveMedia({ url: `${BASE}/demux/master.m3u8`, referer: `${BASE}/`, height: 720 }); }
  catch (err) { demuxErr = err.message; }
  ok(/separate track/.test(demuxErr || ''), 'a variant with demuxed audio is refused with a reason, not saved silent');

  // A body that is not a playlist is an error, not a plan with no segments.
  let notPlaylist = null;
  try { await hls.fetchPlaylist(`${BASE}/v/seg0.ts`, { referer: `${BASE}/` }); }
  catch (err) { notPlaylist = err.message; }
  ok(/not return a playlist/.test(notPlaylist || ''), 'fetchPlaylist refuses a non-playlist body');

  const resolvedFor = (malId, ep, which = 'v') => ({
    info: { title: 'Fixture Show', poster: '', episodeTitles: { [ep]: 'The Fixture' } },
    titles: { primary: 'Fixture Show', alt: '' },
    providerName: 'fixture',
    providerLabel: 'Fixture',
    offlineMeta: {
      malId: String(malId),
      titles: { primary: 'Fixture Show', alt: '' },
      info: { title: 'Fixture Show' },
      episodes: [{ number: Number(ep), id: `fx:${malId}:${ep}`, lang: 'sub' }],
      languages: { sub: true, dub: false },
      ts: Date.now(),
    },
    stream: { url: `${BASE}/${which}/master.m3u8`, referer: `${BASE}/`, tracks: [] },
  });

  const resolveFn = async (malId, ep) => {
    if (String(malId) === '9') throw new Error('the fixture source is down');
    return resolvedFor(malId, ep, String(malId) === '3' ? 'slow' : 'v');
  };
  queue.configure({ resolve: resolveFn, backoffMs: 40 });

  // ---------------------------------------------- a real download, in full

  console.log('\nqueue — draining one episode through the real downloader');

  const added = queue.add([{ malId: '1', ep: 1, title: 'Fixture Show', episodeTitle: 'The Fixture' }], { lang: 'sub', height: 720 });
  eq(added, 1, 'add() accepts an episode');
  eq(queue.status().items.length, 1, 'and it shows in the queue immediately — not only once the worker notices');

  const done = await waitFor(() => offline.savedEpisodesFor('1').includes(1));
  ok(done, 'the queue downloads the episode without being watched');
  ok(await waitFor(() => queue.status().pending === 0), 'and drops it from the queue when it is saved');

  const entry = store.getOffline('1', 1);
  eq(entry && entry.stream, 'master.m3u8', 'the saved episode plays the local master (so the captions exist at all)');
  eq(entry && entry.subtitles.length, 2, 'both caption renditions were captured');
  ok(entry.subtitles.some((s) => s.uri === 'sub0.m3u8'), 'the playlist-of-VTT rendition is written at the episode root');
  ok(entry.subtitles.some((s) => s.uri === 'sub1/subs.vtt'), 'the plain VTT rendition keeps its own subfolder');
  const dir = offline.dirFor('1', 1);
  ok(exists(path.join(dir, 'index.m3u8')), 'the media playlist is on disk');
  ok(exists(path.join(dir, 'sub0.m3u8')) && exists(path.join(dir, 'sub0', 'seg00001.vtt')),
    'a subtitle playlist and its VTT segment are captured beside it');
  ok(exists(path.join(dir, 'sub1', 'subs.vtt')), 'and a plain VTT track is captured too');
  const localMasterText = fs.readFileSync(path.join(dir, 'master.m3u8'), 'utf8');
  ok(localMasterText.includes('URI="sub0.m3u8"') && localMasterText.includes('URI="sub1/subs.vtt"'),
    'the local master names both captured tracks');
  eq(queue.status().lastDone && queue.status().lastDone.malId, '1', 'the queue records what it finished');

  // An episode already on the disk is never queued again: the list must only
  // hold work that will really happen.
  eq(queue.add([{ malId: '1', ep: 1 }]), 0, 'an episode already saved is refused, not queued');
  eq(queue.status().lastError, null, 'and no error is recorded for a no-op');

  // The worker must also run on its OWN timer. Every other case here pokes
  // tick() by hand, which would happily hide a scheduler that never fires — the
  // exact bug a live run caught. So this one waits without touching tick().
  queue.add([{ malId: '1', ep: 2 }], { lang: 'sub', height: 720 });
  const selfUntil = Date.now() + 7000;
  let onItsOwn = false;
  while (Date.now() < selfUntil) {
    if (offline.savedEpisodesFor('1').includes(2)) { onItsOwn = true; break; }
    await sleep(50);
  }
  ok(onItsOwn, 'the worker drains the queue on its own timer, with nobody poking it');
  await waitFor(() => queue.status().pending === 0);

  // --------------------------------------------------- dedupe and persist

  console.log('\nqueue — dedupe, pause and persistence');

  queue.setPaused(true);
  eq(queue.status().paused, true, 'a paused queue says so');
  eq(queue.status().draining, false, 'a paused queue is not draining');
  const twoAdds = queue.add([{ malId: '2', ep: 1 }, { malId: '2', ep: 2 }, { malId: '2', ep: 1 }], { lang: 'sub' });
  eq(twoAdds, 2, 'a duplicate episode in one batch is accepted once');
  eq(queue.status().items.length, 2, 'and the queue holds exactly the two real ones');
  eq(queue.status().paused, true, 'a pause the viewer asked for survives new work — the queue is not silently resumed');
  eq(queue.add([{ malId: '2', ep: 1 }]), 0, 'adding an episode already queued is a no-op');
  eq(queue.add([{ malId: '2', ep: 0 }]), 0, 'an item with no real episode number is refused');
  eq(queue.setPaused(false).paused, false, 'resuming clears the pause');

  // The list lives in the shelf, not in memory: a restart (here, _reset) must
  // find the same waiting list.
  queue._reset();
  eq(queue.status().items.length, 2, 'the queue survives a process restart (it is on the stick)');
  queue.configure({ resolve: resolveFn, backoffMs: 40 });
  await queue.clear();
  eq(queue.status().pending, 0, 'clear() empties the waiting list');
  // Re-add one item paused so the next test starts from a known place.
  queue.setPaused(true);
  queue.add([{ malId: '2', ep: 1 }]);
  await queue.remove('2', 1);
  eq(queue.status().pending, 0, 'removing a waiting episode takes it out at once');
  queue.setPaused(false);

  // --------------------------------------------------- cancelling mid-flight

  console.log('\nqueue — cancelling the episode that is actually downloading');

  queue.add([{ malId: '3', ep: 1 }], { lang: 'sub' });
  const caught = await waitFor(() => {
    const cur = queue.status().current;
    return Boolean(cur && cur.state === 'running');
  });
  ok(caught, 'the slow download is caught running');
  if (caught) {
    const slowDir = offline.dirFor('3', 1);
    await queue.remove('3', 1);
    eq(queue.status().pending, 0, 'cancelling removes the item from the list');
    eq(queue.status().draining, false, 'and nothing is left draining');
    const job = offline.progressFor('3', 1);
    ok(job && job.state === 'cancelled', 'the running job reports cancelled, not failed');
    ok(!exists(slowDir), 'and the half-downloaded folder is reclaimed');
  }
  queue.clear();

  // --------------------------------------- retry then drop, then stop the queue

  console.log('\nqueue — a dead source retries, gives up, then stops the queue');

  queue.add([{ malId: '9', ep: 1 }, { malId: '9', ep: 2 }, { malId: '9', ep: 3 }], { lang: 'sub' });
  const stopped = await waitFor(() => queue.status().paused, 8000);
  ok(stopped, 'the queue stops itself after consecutive failures instead of hammering all night');
  ok(/failed in a row/.test(queue.status().pausedReason), 'and the reason names the failures');
  ok(queue.status().lastError && /down/.test(queue.status().lastError), 'the last error is the source\'s own message');
  ok(!queue.status().items.some((i) => String(i.malId) === '9' && i.ep === 1),
    'the episode that ran out of retries is dropped from the list');
  ok(queue.status().items.some((i) => String(i.malId) === '9' && i.ep === 2 && i.tries === 1),
    'the episode that tripped the pause is kept, with its retry recorded');
  const left = queue.status().items.map((i) => i.ep);
  eq(left.join(','), '2,3', 'and the episodes it never reached are still waiting, not silently dropped');

  // Adding is an explicit "go": it clears a stop caused by earlier failures.
  queue.add([{ malId: '4', ep: 1 }], { lang: 'sub' });
  eq(queue.status().paused, false, 'adding new work clears a pause caused by failures');
  eq(queue.add([{ malId: '1', ep: 1 }]), 0, 'and the already-saved episode is still refused');
  await queue.clear();

  // Clearing is a reset too: an empty queue must never still look "stopped".
  queue.setPaused(true);
  queue.add([{ malId: '5', ep: 1 }], { lang: 'sub' });
  eq(queue.status().paused, true, 'a viewer pause survives new work');
  await queue.clear();
  eq(queue.status().paused, false, 'but clearing the queue lifts any pause');
  eq(queue.status().pending, 0, 'and leaves nothing waiting');

  // ------------------------------------------------------------------ done

  server.close();
  try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* fine */ }
  console.log(`\n ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('FATAL', err);
  try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* fine */ }
  process.exit(1);
});
