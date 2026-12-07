'use strict';
// party.js — watch parties: one leader drives, everybody else follows.
//
// A room holds the authoritative playback state (which episode, playing or
// paused, and where the playhead is against the *server's* clock). Followers
// never guess: they are sent the state and a timestamp, so each client can
// compute where the leader should be right now and correct its own player.
//
// Rooms live in memory and only in memory. A party is a live session between
// people who are all watching at this moment; persisting one would mean offering
// to resume a party nobody is attending. A restart therefore ends parties, which
// is the honest outcome — there is nobody left to sync with.
//
// Transport is Server-Sent Events rather than polling: the state changes rarely
// (a play, a pause, a seek, a new episode) but has to land *promptly* when it
// does, and one long-lived response per viewer is cheaper on a phone than a
// request every second. SSE is one-way, which is exactly the shape of this
// feature: the leader writes, the room reads.

const crypto = require('crypto');

/** Nobody needs a party of fifty; this also caps the number of open streams. */
const MAX_MEMBERS = 12;
/** A room nobody has touched in this long is abandoned. */
const ROOM_TTL = 6 * 60 * 60 * 1000;
/** Heartbeat interval for the SSE streams, in ms. */
const HEARTBEAT_MS = 15000;

/**
 * The room code is read aloud and typed on a phone, so it avoids every pair of
 * characters people confuse when they hear them: no O/0, no I/1, no S/5, no
 * B/8, no Z/2. Twenty-eight symbols over four places is ~600k codes, which is
 * plenty for rooms that live for an evening.
 */
const CODE_ALPHABET = 'ACDEFGHJKLMNPQRTUVWXY34679';
const rooms = new Map();

function makeCode() {
  for (let attempt = 0; attempt < 40; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

const now = () => Date.now();

/** The playback position the leader should be at, right now, given the clock. */
function projectedPosition(room) {
  const s = room.state;
  if (!s.playing) return Number(s.position) || 0;
  const elapsed = (now() - (s.serverTs || now())) / 1000;
  const at = (Number(s.position) || 0) + Math.max(0, elapsed);
  // Never project past the end: a follower that seeks beyond the duration gets
  // an error from the player, and "ended" has to come from the leader's own
  // ended event rather than a guess about the runtime.
  if (s.duration && at > s.duration) return Number(s.duration);
  return at;
}

function publicMember(m) {
  return { id: m.id, name: m.name, joinedAt: m.joinedAt };
}

function snapshot(room) {
  return {
    code: room.code,
    leaderId: room.leaderId,
    hostId: room.hostId,
    members: [...room.members.values()].map(publicMember),
    state: { ...room.state, position: Number(projectedPosition(room).toFixed(2)), serverTs: now() },
  };
}

/** Every open response for a room, plus the ones that are still connecting. */
function publish(room, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const stream of [...room.streams]) {
    try {
      stream.res.write(payload);
    } catch {
      // A dead socket is not an error here; the close handler will clean it up.
      room.streams.delete(stream);
    }
  }
}

function sweep() {
  const cutoff = now() - ROOM_TTL;
  for (const [code, room] of rooms) {
    const active = [...room.members.values()].some((m) => (m.lastSeen || 0) > cutoff);
    if (!active && room.streams.size === 0) rooms.delete(code);
  }
}

let sweepTimer = null;
function startSweeper() {
  if (sweepTimer) return;
  sweepTimer = setInterval(sweep, 5 * 60 * 1000);
  // The timer must not hold the process open on its own — a server that refuses
  // to exit because of a housekeeping interval is a bad citizen on a USB stick.
  if (sweepTimer.unref) sweepTimer.unref();
}

function roomFor(code) {
  return rooms.get(String(code || '').toUpperCase()) || null;
}

/**
 * Start a room. The creator is the leader, which is the whole point: someone
 * presses play and everybody else lands on the same frame.
 */
function create({ account, name, memberId, state = {} }) {
  startSweeper();
  sweep();
  const code = makeCode();
  const id = String(memberId || crypto.randomBytes(8).toString('hex'));
  const room = {
    code,
    hostId: account ? account.id : null,
    // Leadership is an id, not a flag on the member, so handing it over is one
    // assignment and cannot end up with two leaders.
    leaderId: id,
    createdAt: now(),
    updatedAt: now(),
    state: {
      malId: state.malId == null ? null : String(state.malId),
      ep: Number(state.ep) || null,
      lang: state.lang === 'dub' ? 'dub' : 'sub',
      title: String(state.title || '').slice(0, 200),
      playing: Boolean(state.playing),
      position: Number(state.position) || 0,
      duration: Number(state.duration) || 0,
      serverTs: now(),
      // Bumped on every accepted change so a client can tell "this is news" from
      // "this is the same state resent on reconnect".
      seq: 1,
    },
    members: new Map(),
    streams: new Set(),
    messages: [],
  };
  const member = {
    id,
    name: String(name || 'Someone').slice(0, 40),
    accountId: account ? account.id : null,
    joinedAt: now(),
    lastSeen: now(),
  };
  room.members.set(id, member);
  rooms.set(code, room);
  return { room, memberId: id, isLeader: true };
}

function join(code, { account, name, memberId }) {
  const room = roomFor(code);
  if (!room) return { error: 'No watch party with that code — check it with whoever started it' };
  const id = String(memberId || crypto.randomBytes(8).toString('hex'));
  let member = room.members.get(id);
  if (!member) {
    if (room.members.size >= MAX_MEMBERS) return { error: `That party is full (${MAX_MEMBERS} people)` };
    member = {
      id,
      name: String(name || 'Someone').slice(0, 40),
      accountId: account ? account.id : null,
      joinedAt: now(),
      lastSeen: now(),
    };
    room.members.set(id, member);
  }
  member.lastSeen = now();
  room.updatedAt = now();
  publish(room, 'members', { members: [...room.members.values()].map(publicMember), leaderId: room.leaderId });
  return { room, memberId: id, isLeader: room.leaderId === id };
}

function leave(code, memberId) {
  const room = roomFor(code);
  if (!room) return false;
  const member = room.members.get(String(memberId));
  if (!member) return false;
  room.members.delete(member.id);
  // The leader walking out must not freeze the party: the next person in the
  // room takes over, which is what everyone expects to happen.
  if (room.leaderId === member.id) {
    const next = [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0];
    room.leaderId = next ? next.id : null;
  }
  if (!room.members.size) {
    for (const stream of room.streams) { try { stream.res.end(); } catch { /* gone */ } }
    rooms.delete(room.code);
  } else {
    publish(room, 'members', { members: [...room.members.values()].map(publicMember), leaderId: room.leaderId });
  }
  return true;
}

/**
 * Accept a playback change. Only the leader's changes are honoured — a follower
 * seeking its own player must not drag the room backwards.
 */
function setState(code, memberId, patch = {}) {
  const room = roomFor(code);
  if (!room) return { error: 'That watch party has ended' };
  const member = room.members.get(String(memberId));
  if (!member) return { error: 'You are not in this watch party' };
  if (room.leaderId !== member.id) return { error: 'Only the leader can control the party' };
  const s = room.state;
  const episodeChanged =
    patch.malId != null && String(patch.malId) !== String(s.malId) ||
    patch.ep != null && Number(patch.ep) !== Number(s.ep);
  if (patch.malId != null) s.malId = String(patch.malId);
  if (patch.ep != null) s.ep = Number(patch.ep) || null;
  if (patch.lang) s.lang = patch.lang === 'dub' ? 'dub' : 'sub';
  if (patch.title != null) s.title = String(patch.title).slice(0, 200);
  if (typeof patch.position === 'number' && Number.isFinite(patch.position)) s.position = patch.position;
  if (typeof patch.duration === 'number' && Number.isFinite(patch.duration)) s.duration = patch.duration;
  if (typeof patch.playing === 'boolean') s.playing = patch.playing;
  // The timestamp is taken HERE, never trusted from the client: a phone with a
  // skewed clock would otherwise decide everyone else is minutes behind.
  s.serverTs = now();
  s.seq += 1;
  // A new episode always starts paused at zero from the room's point of view;
  // whatever the leader's player reports next will refine it.
  if (episodeChanged && patch.position == null) s.position = 0;
  room.updatedAt = now();
  const out = { ...s, position: Number(projectedPosition(room).toFixed(2)), serverTs: now() };
  publish(room, 'state', out);
  return { state: out };
}

function setLeader(code, memberId, targetId) {
  const room = roomFor(code);
  if (!room) return { error: 'That watch party has ended' };
  const member = room.members.get(String(memberId));
  if (!member) return { error: 'You are not in this watch party' };
  if (room.leaderId !== member.id) return { error: 'Only the leader can hand the party over' };
  const target = room.members.get(String(targetId));
  if (!target) return { error: 'That person is not in this watch party' };
  room.leaderId = target.id;
  room.updatedAt = now();
  publish(room, 'members', { members: [...room.members.values()].map(publicMember), leaderId: room.leaderId });
  return { leaderId: target.id };
}

/**
 * Attach one open SSE response. Returns a detach function for the route's close
 * handler; the heartbeat keeps proxies and phone radios from dropping a stream
 * that has had nothing to say for a while.
 */
function attach(code, memberId, res) {
  const room = roomFor(code);
  if (!room) return null;
  const member = room.members.get(String(memberId));
  if (member) member.lastSeen = now();
  const stream = { res, memberId: String(memberId) };
  room.streams.add(stream);
  const beat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* closed */ }
  }, HEARTBEAT_MS);
  if (beat.unref) beat.unref();
  return () => {
    clearInterval(beat);
    room.streams.delete(stream);
    // Touching the room on disconnect is what lets a follower close a tab
    // without leaving a member listed forever.
    if (member) member.lastSeen = now();
  };
}

function membersSeen(code, memberId) {
  const room = roomFor(code);
  if (!room) return false;
  const member = room.members.get(String(memberId));
  if (member) member.lastSeen = now();
  return Boolean(member);
}

function size() {
  return rooms.size;
}

module.exports = {
  MAX_MEMBERS,
  create,
  join,
  leave,
  setState,
  setLeader,
  attach,
  membersSeen,
  snapshot,
  roomFor,
  size,
  makeCode,
  projectedPosition,
};
