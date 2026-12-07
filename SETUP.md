# Put Yūgen on GitHub

The site is already built: upload the **contents of this folder** and it runs.
No install, no build step, no server.

The live address is **https://yugen-live.github.io/** (repository
`yugen-live.github.io`, uploaded at the repository root).

## 1. Upload

1. Your repository is `yugen-live/home`, so the site publishes at
   `https://yugen-live.github.io/home/`.
2. **Add file → Upload files**, then drag every file in this folder onto the
   page — `index.html`, `yugen.css`, the eight `.js` files (`api.js`,
   `library.js`, `media.js`, `profile.js`, `app.js`, `firebase-config.js`,
   `firebase-account.js`, `social.js`), the four `.woff2` fonts, `favicon.ico`,
   `yugen-banner.png`, `database.rules.json`, `SETUP.md` and `.nojekyll`. All of them flat at the repository root: no `assets/` or
   `fonts/` folder, no `static/` folder around them. The HTML loads them with
   paths like `./yugen.css`, so a folder in between gives you an unstyled page.
3. Commit.
4. **Settings → Pages → Build and deployment → Source: Deploy from a branch**,
   branch `main`, folder `/ (root)`, Save.
5. The site is at `https://yugen-live.github.io/` within a minute.

The site works immediately: browsing, search, link import and the list saved in
the browser. Accounts need step 2 below.

## 2. Turn on cloud accounts, friends and chat

Your Firebase project (`yugen-c7564`) is already wired into
`firebase-config.js`, and email + password sign-in is already enabled.

**a. Database rules** — this is what makes lists sync, and what lets friends,
chat and watch-party invites work.
Firebase console → **Realtime Database → Rules** → replace everything with the
contents of `database.rules.json` (also shown in full at the end of this file),
then **Publish**.

Until this is done the account dialog says "Saved on this device", the friends
button reports that the cloud rules are not published, and the list still
works locally — nothing is lost.

**b. Allowed domain for Google sign-in**
Firebase console → **Authentication → Settings → Authorized domains → Add domain**
→ `yugen-live.github.io`.

Without this, Google sign-in fails with a message that says exactly this.
Email + password sign-in does not need it.

**c. Google provider** (only if Google sign-in is not on yet)
Firebase console → **Authentication → Sign-in method → Google → Enable**.

## The Whael account

`local.whael@gmail.com` is the owner account. Whichever way it signs in
(Google or email + password), the site shows it as **Whael** with an `Owner`
tag, and friends see the same name. To use both sign-in methods for the same
account, sign in with the email once and press **Link Google** in the account
dialog; after that either method opens the same account.

## Friends, chat and watch parties

- **Add a friend** with the friends button in the top bar → enter their email.
  They must have signed in to this site once, so their account exists.
- **Requests** appear in the same dialog; accept or decline them there.
- **Presence**: a green dot and "Active now" means they have the site open in
  the last two minutes; grey and "Not available" means they do not. It updates
  by itself.
- **Chat**: press the speech button beside a friend. Messages are one-to-one
  and stored under both accounts, so either side can read them on any device.
- **Watch party**: open an anime and press **Watch party**, then invite
  friends. The invite arrives in your chat as a pink card with **Join**, which
  opens that title. This edition has no video player of its own, so the party
  is the shared title plus the chat — the episodes still open on the sites
  AniList lists.
- The header badge counts friend requests plus unread messages.

## What happens to the list

- Signed out: saved in this browser only (as before).
- First sign-in on a device: the browser list is merged into the account, so
  nothing is lost.
- Signed in: every save, status change and removal goes to
  `users/<uid>/list`, and follows the account to other devices.
- Removing a title records a deletion timestamp, so it does not come back from
  a device that still had it.
- Signing out returns to the browser-only list; a second account on the same
  device gets its own separate list.

## Notes

- `firebase-config.js` holds the Firebase *web* config. Those values are
  public by design; they identify the project, not authorise it. Access is
  controlled by the rules above. Optionally restrict the key to your own
  domains in Google Cloud → APIs & Services → Credentials.
- Accounts are looked up by a SHA-256 hash of the lowercased email, so the
  directory never stores or exposes the address itself. Friends see only your
  display name and whether you are active.
- These accounts are for this static site and live in Firebase. They are
  separate from the accounts the Node edition keeps in its own `data.json`.
- Accounts need `http://` or `https://` — the browser blocks them when the file
  is opened straight from disk (`file:///…/index.html`). Everything else works
  from disk.
- To preview locally before uploading, run any static server in this folder,
  e.g. `bunx serve .` and open the printed address.

## The full rules file

```json
{
  "rules": {
    "users": {
      "$uid": {
        ".read": "auth !== null && auth.uid === $uid",
        ".write": "auth !== null && auth.uid === $uid"
      }
    },
    "profiles": {
      "$uid": {
        ".read": "auth !== null",
        ".write": "auth !== null && auth.uid === $uid"
      }
    },
    "index": {
      "$key": {
        ".read": "auth !== null",
        ".write": "auth !== null && newData.val() === auth.uid && (!data.exists() || data.val() === auth.uid)"
      }
    },
    "presence": {
      ".read": "auth !== null",
      "$uid": {
        ".write": "auth !== null && auth.uid === $uid"
      }
    },
    "requests": {
      "$to": {
        ".read": "auth !== null && auth.uid === $to",
        "$from": {
          ".write": "auth !== null && (auth.uid === $from || auth.uid === $to)"
        }
      }
    },
    "friends": {
      "$owner": {
        ".read": "auth !== null && auth.uid === $owner",
        "$friend": {
          ".write": "auth !== null && (auth.uid === $owner || (auth.uid === $friend && root.child('requests').child($friend).child($owner).exists()))"
        }
      }
    },
    "chats": {
      "$owner": {
        ".read": "auth !== null && auth.uid === $owner",
        "$friend": {
          "messages": {
            "$msg": {
              ".write": "auth !== null && (auth.uid === $owner || auth.uid === $friend) && newData.child('from').val() === auth.uid && root.child('friends').child($owner).child($friend).exists()"
            }
          },
          "seenAt": {
            ".write": "auth !== null && auth.uid === $owner"
          }
        }
      }
    }
  }
}
```
