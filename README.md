# Yūgen

A self-hosted anime streaming website: a dependency-free Node server and a
responsive web client. It brings the whole Yūgen shelf to a normal browser —
search, seasons, playback, resumes, lists, history, stats, downloads, watch
parties and accounts — and it can run on a laptop, a home server or a hosted
Node service.

> **Two editions.** The full streaming site needs Node for its API, accounts and
> stream proxy (see below). `static/` is a self-contained static edition of the
> catalogue: no server, no build step, optional Firebase accounts, friends and
> chat — it can go on GitHub Pages, Netlify, Cloudflare or a USB stick. See
> [Static edition](#static-edition).

## Features

- **Home** with Continue watching, picks, currently airing rows, new episodes,
  saved downloads and a download queue.
- **Browse** by genre with search, sort, filters and infinite scroll.
- **Movies** and a **Music** shelf for opening/ending themes, with saved tracks
  and playlists.
- **Search** with suggestions, English/romaji titles and keyboard shortcuts.
- **Title pages** with franchise seasons, episode lists, episode names,
  thumbnails, filler marks, next-airing countdown, saved-episode badges,
  current-episode marking and progress.
- **Player** with HLS playback, sub/dub, quality selection, captions, autoplay,
  skip intro/outro, resume, undo, keyboard controls and source fallback.
- **First-run welcome** with a Netflix-style sign-up: choose a username, create
  a profile and land on your own shelf. Returning viewers get the profile wall.
- **Accounts** with sign-up/sign-in, guest sessions, avatars and a separate
  shelf (list, history, settings, songs, playlists, custom lists) per account.
- **My List**, custom lists, **History** with per-episode progress, **Stats**
  and an airing **Calendar**.
- **Downloads** to a persistent volume, with a queue, pause/resume, cancellation
  and offline playback.
- **Watch party** synchronisation and a source-health/fallback board.
- Mobile layout, dark design, self-hosted fonts and no client-side framework.

## Quick start

Requires **Node.js 18+**. There are no npm dependencies.

```bash
npm start
```

Open <http://localhost:8585>. There is no device key and no pairing step: Yūgen
is a normal website, so the account is the whole door. A fresh shelf opens on
the **welcome / sign-up** page: enter a username, press **Get started**, and
finish the profile with a password (or continue as a guest).

The interactive console (QR code, history, provider controls) is available with:

```bash
npm run console
```

The app does **not** read `.env` automatically. Export variables in your shell,
or set them in your host's dashboard. `.env.example` lists every option.

## Hosted deployment

The server needs a **persistent disk** for `data.json`, avatars and downloaded
episodes. Without one, accounts and history reset whenever the service restarts.

### Render

1. Push this folder to a GitHub repository.
2. In Render, choose **New → Blueprint** and point it at the repository. The
   included `render.yaml` creates the web service and a `/var/data` disk.
3. After the first deploy, set `YUGEN_ALLOWED_HOSTS` only if you add a custom
   domain; Render's `RENDER_EXTERNAL_HOSTNAME` is allowed automatically.
4. Open `https://YOUR-SERVICE.onrender.com/` and create the first account. Put
   Render's own access control (or your own proxy password) in front if the URL
   should not be public.

`render.yaml` uses the Starter plan because persistent disks are not available
on the free plan. For an ephemeral demo, remove the `disk` block and the two
`/var/data` paths.

### Docker

```bash
docker build -t yugen-web .
docker run -d --name yugen-web \
  -p 8585:8585 \
  -v yugen-web-data:/data \
  -e YUGEN_ALLOWED_HOSTS=localhost \
  yugen-web
```

Then open <http://localhost:8585>. Add your real domain to `YUGEN_ALLOWED_HOSTS`
and put a TLS proxy in front before exposing it to the internet — anyone who
reaches the URL reaches the sign-in page.

### A VPS

```bash
export YUGEN_TRUST_PROXY=1          # only behind nginx/Caddy
export YUGEN_ALLOWED_HOSTS=anime.example.com
export YUGEN_DATA_FILE=/srv/yugen-web/data.json
export YUGEN_OFFLINE_DIR=/srv/yugen-web/offline
npm start
```

Use a process manager (systemd, pm2, Docker) and a TLS reverse proxy. The app
serves plain HTTP on `YUGEN_HOST:PORT`; do not expose it directly without TLS.

## Static edition

`static/` is a complete static website: open `static/index.html` in a browser,
or serve the folder, and it works with no Node process at all. It keeps the
catalogue, the title pages and My List, adds a link importer, and can sign
people in with Firebase (email/password or Google) so a list follows the
account, with friends, presence, 1:1 chat and watch-party invites on the same
project. The live site is `https://yugen-live.github.io/`. Accounts need
`http://`/`https://` — a local server or GitHub Pages; browsers block them from
`file://`. `static/SETUP.md` has the upload steps and the database rules.

```bash
# anything that serves files works
npx serve static
# or publish the folder itself: GitHub Pages (root = static/), Netlify, Sites…
```

What it does:

- **Home, Browse, Search, title pages** — rows, genres, sort, paging, relations,
  episode lists, trailers and "where to watch" links.
- **My List** — saved in this browser (`localStorage`) with statuses (Watching,
  Plan to watch, Completed, On hold, Dropped). Signed out, nothing leaves the
  device. Signing in moves the shelf to that account in the project's Firebase
  Realtime Database (`users/<uid>`) and merges it across devices; the first
  sign-in takes the browser's list with it, and removals travel as timestamps
  so a deleted title does not come back. Each account on a device keeps its
  own list.
- **Movies** — the film shelf: every AniList title with format Movie, sorted
  by popularity, score or release date, with paging.
- **Agent** — describe what you want in plain words ("cozy fantasy, under 26
  episodes", "a film like A Silent Voice") and it reads the genres, format,
  length and year out of the sentence, queries the catalogue and ranks what
  comes back. It runs entirely in the browser; no key and no account.
- **History** — every title you open is recorded here (newest first, per
  account when signed in), with per-title removal and a clear-all.
- **Profile** — a display name and an avatar colour, used by the account chip
  and by friends, plus your shelf counts and recently viewed titles.
- **Friends** — sign in, then use the friends button in the top bar to add
  someone by email, accept requests, see who is **Active now** (green) or
  **Not available** (grey), and open a one-to-one chat. On a title page,
  **Watch party** sends friends an invite that opens that anime; the invite
  arrives as a card in the chat. Messages and presence live in the same Firebase
  project; the rules in `static/SETUP.md` keep every account to its own data.
- **Paste a link** — the **Paste a link** button (or any "Paste a link" action)
  takes an Instagram, YouTube, TikTok, X, AniList, MyAnimeList or plain web link
  — or a pasted caption — finds the anime and opens its page, where one click
  saves it. AniList and MyAnimeList links open directly; YouTube and TikTok
  titles come from their public oEmbed endpoints. Instagram and X do not expose
  a post's caption to other sites, so paste the caption too (or add the title
  after the link) and the importer will use it.

Data comes from the public [AniList](https://anilist.co) GraphQL API directly in
the browser (CORS-enabled, no key); posters are served from its CDN. There is
no playback in this edition — the stream proxy only exists in the Node app — so
title pages link out to the official streaming services AniList lists.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8585` | Port supplied by most hosting platforms. |
| `YUGEN_PORT` | `8585` | Local alternative to `PORT`. |
| `YUGEN_HOST` | `0.0.0.0` | Listen address. Use `127.0.0.1` behind a local proxy. |
| `YUGEN_DATA_FILE` | `./data.json` | Accounts, shelves, sessions and the download queue. |
| `YUGEN_OFFLINE_DIR` | `./offline` | Downloaded episode files. |
| `YUGEN_TRUST_PROXY` | `0` | `1` trusts `X-Forwarded-For` for rate limits. |
| `YUGEN_ALLOWED_HOSTS` | empty | Comma-separated public hostnames. Required for a custom domain. |
| `YUGEN_PUBLIC_HOST` | empty | Single public hostname/URL alternative. |
| `YUGEN_QUIET` | `0` | `1` silences the request log. |
| `YUGEN_FIREBASE_API_KEY` | empty | Firebase web config. Set with the three below to turn on Google/email sign-in. |
| `YUGEN_FIREBASE_AUTH_DOMAIN` | empty | Firebase web config (`<project>.firebaseapp.com`). |
| `YUGEN_FIREBASE_PROJECT_ID` | empty | Firebase web config; also the audience the server verifies. |
| `YUGEN_FIREBASE_APP_ID` | empty | Firebase web config (optional, sent to the browser). |
| `YUGEN_FIREBASE_MESSAGING_SENDER_ID` | empty | Firebase web config (optional). |
| `YUGEN_FIREBASE_STORAGE_BUCKET` | empty | Firebase web config (optional). |

**On a deployment reachable by other people, put the site behind your own
access control** (a reverse-proxy password, a VPN, or the platform's auth).
There is no built-in device key: the account sign-in protects each shelf, not
the site itself.

## Sign in with Google (Firebase)

Yūgen keeps every shelf in `data.json`, and can use **Firebase Authentication**
as the login in front of it: Google, plus email and password. The identity lives
at Firebase; the shelves, profiles and history stay on your server.

1. Create a project at <https://console.firebase.google.com>.
2. **Authentication → Sign-in method**: enable **Google** and **Email/Password**.
3. **Project settings → Your apps → Web**: register an app and copy its config.
4. **Authentication → Settings → Authorized domains**: add every host the site
   is opened on. `localhost` is already there; add your domain.
5. Put the config in `.env` (see the `YUGEN_FIREBASE_*` block in `.env.example`)
   and restart.

Nothing else is needed, and without those variables the app runs exactly as
before: local profiles only, and no Google button anywhere.

How the trust works. The browser signs in at Firebase and posts the ID token to
`/api/auth/firebase`. The server verifies the RS256 signature against Google's
published keys, checks that the audience **and** issuer are this project and that
the token has not expired, and only then creates a session. A token minted for
another project, an expired one, or one signed with an unknown key is refused.
The Firebase SDK itself is loaded from `gstatic.com` only when the sign-in
screen appears, and the CSP allows that one host for it.

### Profiles (sub-accounts)

One login holds the account itself plus up to six profiles, each with its own
history, My list, lists, settings and downloads. Add or remove them from the
avatar menu → **Add profile** / **Switch profile**.

A profile has no password of its own. It is entered by switching to it from a
signed-in session, so adding one can never widen who can get in; profiles never
appear on the local sign-in wall and are never local sign-in targets. The account
holder is the only one who can add or remove profiles, and removing one deletes
its shelf — the account's own shelf is never removable this way.

A login with Google lands back in the profile that household used last, which is
what makes signing in on a phone resume the shelf the TV left off.

## Data and backups

`data.json` is the whole site: accounts (scrypt password hashes), sessions,
per-account shelves and the download index. Keep it on a
persistent volume and back it up. `offline/` holds downloaded media and
`avatars/` holds profile pictures; both belong on the same volume.

The `.gitignore` excludes `data.json`, `offline/`, `avatars/`, logs and `.env`,
so a normal `git add .` will not publish personal data or keys. `data.filler.json`
and `data.picks.json` are public caches and are included.

## Putting it on GitHub

```bash
git init
git add .
git commit -m "Initial Yūgen site"
git branch -M main
git remote add origin https://github.com/YOUR-NAME/yugen-web.git
git push -u origin main
```

Never commit `.env` or real credentials. Set secrets in the hosting dashboard.

## Tests

```bash
npm test          # offline unit suite (87 checks)
npm run test:phase2
npm run test:e2e  # end-to-end; needs network and provider access
```

The GitHub Actions workflow runs a syntax check over every non-minified JS file
and the unit suite on each push.

## Project layout

```
server.js            HTTP server, routes, static files, stream proxy
serve.js             headless entry point (npm start)
cli.js               optional console (history, providers, search)
store.js             JSON persistence, accounts, shelves, progress
security.js          origin checks, rate limits, proxy policy
providers/           Jikan, AniList, Kitsu, AniZip and stream sources
web/                 the client (index.html, app.js, CSS, fonts, icons)
offline.js           episode capture to disk
queue.js             download queue worker
party.js             watch-party rooms
downloads-api.js     download HTTP surface
test-*.js            unit and end-to-end suites
Dockerfile           container with a /data volume
render.yaml          Render blueprint
```

## Notes

- Streams come from third-party sources, the same class of sources ani-cli uses.
  Availability, legality and quality vary by country. Use this for content you
  have the right to watch; the project is for personal use.
- Some stream hosts block datacenter IPs. A home connection or a residential/VPS
  setup may work better than a free cloud host.
- Downloaded episodes can be large; size the volume accordingly.
- Yūgen is not affiliated with any streaming service or catalogue.
