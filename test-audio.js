'use strict';
/* Offline regression tests for sub/dub selection. */
const providers = require('./providers');

let pass = 0;
let fail = 0;
function ok(condition, label) {
  if (condition) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${label}`);
  }
}

const episodes = [
  { id: 'ep1-sub', number: 1, lang: 'sub' },
  { id: 'ep1-dub', number: 1, lang: 'dub' },
  { id: 'ep2-sub', number: 2, lang: 'sub' },
];
const partialDub = { episodes, languages: { sub: true, dub: true }, dubCount: 1 };
const dubOne = providers.resolveEpisodeLanguage(partialDub, 1, 'dub');
const dubTwo = providers.resolveEpisodeLanguage(partialDub, 2, 'dub');
const subOne = providers.resolveEpisodeLanguage(partialDub, 1, 'sub');
ok(dubOne.episode.id === 'ep1-dub' && dubOne.lang === 'dub', 'a dubbed episode selects its dub variant');
ok(dubTwo.episode.id === 'ep2-sub' && dubTwo.lang === 'sub', 'an explicitly sub-only episode falls back to sub');
ok(subOne.episode.id === 'ep1-sub' && subOne.lang === 'sub', 'sub selection chooses the matching episode variant');

const tickerDubButUnlabelledEpisode = providers.resolveEpisodeLanguage({
  episodes: [{ id: 'episode-7', number: 7 }],
  languages: { sub: true, dub: true },
  dubCount: 12,
}, 7, 'dub');
ok(tickerDubButUnlabelledEpisode.lang === 'dub', 'series dub availability does not force unrelated episodes to sub');

const noDubAtAll = providers.resolveEpisodeLanguage({
  episodes: [{ id: 'episode-1', number: 1 }],
  languages: { sub: true, dub: false },
  dubCount: null,
}, 1, 'dub');
ok(noDubAtAll.lang === 'sub', 'a confirmed no-dub title falls back to sub');

console.log(`\n ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
