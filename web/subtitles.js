'use strict';
/* subtitles.js — how a caption looks.
 *
 * The look is three settings (size, background opacity, vertical position) kept
 * with the rest of the shelf, applied as CSS custom properties on the <video>
 * element so `video::cue` in anime-theme.css can read them. Nothing here knows
 * about tracks or sources — attaching the source's captions is the player's job
 * in app.js; this file only decides what they look like.
 *
 * bindSubtitleStyle() is called by the watch page once its video element and
 * Playback menu exist. Loaded before app.js; $, state and saveSettings are
 * app.js globals resolved at call time. */

/**
 * Apply the remembered caption look to a video element.
 *
 * Set as CSS custom properties on the element itself, so `video::cue` (which
 * renders inside the media element's shadow tree, and therefore inherits from
 * it) can read them and the music player's video is left alone. Position uses
 * Blink's `::-webkit-media-text-track-container`, which is the only way to move
 * native cues at all — browsers without it simply keep the default position.
 */
function applySubsStyle(video) {
  if (!video) return;
  const size = Math.min(250, Math.max(50, Number(state.settings.subsSize) || 100));
  const bg = Math.min(100, Math.max(0, Number(state.settings.subsBg) || 0));
  const shift = state.settings.subsPos === 'high' ? '-18%' : state.settings.subsPos === 'mid' ? '-9%' : '0%';
  video.style.setProperty('--subs-size', String(size / 100));
  video.style.setProperty('--subs-bg', String(bg / 100));
  video.style.setProperty('--subs-shift', shift);
}

/**
 * Wire the Playback menu's three caption selects to the video element.
 *
 * Applied to the player immediately and saved for the next episode. They affect
 * native cue rendering, so there is nothing to re-attach — the CSS variables
 * just move.
 */
function bindSubtitleStyle(video) {
  const subSize = $('#subSize');
  const subBg = $('#subBg');
  const subPos = $('#subPos');
  if (subSize) subSize.value = String(Number(state.settings.subsSize) || 100);
  if (subBg) subBg.value = String(Number(state.settings.subsBg) || 0);
  if (subPos) subPos.value = state.settings.subsPos || 'low';
  applySubsStyle(video);
  if (subSize) subSize.addEventListener('change', () => { saveSettings({ subsSize: Number(subSize.value) || 100 }); applySubsStyle(video); });
  if (subBg) subBg.addEventListener('change', () => { saveSettings({ subsBg: Number(subBg.value) || 0 }); applySubsStyle(video); });
  if (subPos) subPos.addEventListener('change', () => { saveSettings({ subsPos: subPos.value }); applySubsStyle(video); });
}
