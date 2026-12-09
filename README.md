# Twitter Media Assist

For your better Twitter media experience.

This fork is rebuilt for X's 2026 redesign as a Manifest V3 extension that runs in Firefox (and Firefox-based browsers such as Zen) and in Chrome. It builds on the Manifest V3 port from [upstream PR #55](https://github.com/Flkalas/TwitterMediaAssist/pull/55).

## Features

- A download button in the action bar (reply / repost / like …) of every post with photos, videos or GIFs.
- Photos at original size, and videos as a single MP4 in the best quality X offers.
- Quoted posts' media is included with the post that quotes it.
- In the full-screen media viewer, the button downloads only the item being shown.
- Right-click the button for options:
  - **Save GIFs as** MP4 (the original file), GIF (converted in the browser), or both.
  - **Ask where to save each file.**
  - **Readable file names** (`user-postId-1.jpg`) or X's own media names.

## Builds

Every push builds the extension in GitHub Actions (`.github/workflows/build.yml`). The run's artifact holds:

- `twitter-media-assist-<version>-chrome.zip`: for Chrome, unzip and *Load unpacked*, or upload it to the Chrome Web Store.
- `twitter-media-assist-<version>-firefox-unsigned.xpi`: installs permanently only in Firefox Developer Edition, Nightly or ESR with `xpinstall.signatures.required` set to `false`. Elsewhere, load it from `about:debugging`.

Pushing a tag that matches the manifest version (for example `v4.0.0`) also creates a GitHub release with these files. If the repository has the `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` secrets (API keys from <https://addons.mozilla.org/developers/addon/api/key/>), the release also includes `twitter-media-assist-<version>-firefox.xpi`. Mozilla signs it unlisted, so it installs permanently in any Firefox-based browser.

## Installing from source

- **Firefox / Zen:** open `about:debugging#/runtime/this-firefox`, click *Load Temporary Add-on…* and pick `src/manifest.json`. Temporary add-ons are removed when the browser restarts.
- **Chrome:** open `chrome://extensions`, turn on *Developer mode*, click *Load unpacked* and pick the `src` folder.

## How it works

- `page.js` runs in the page's own JavaScript context. It reads a post's media from X's Relay store, which holds every post the app has loaded, whether it came with the page or from a later API call. Each video there lists all its MP4 qualities.
- `content.js` adds the buttons, asks `page.js` for the clicked post's media and sends the files to the background script. If the store can't be read, it falls back to the images shown on the page (photos and GIFs only).
- `background.js` downloads the files through the browser's downloads API.
- `processor.js` converts GIF MP4s to real GIFs when that option is on. It runs in an offscreen document in Chrome and in the background page in Firefox.

#### Privacy Policy

This product reads the X / Twitter web page you are on. It does not collect any user data, and it has no server or database. Everything runs on your machine.

### Previous versions

- Upstream: <https://github.com/Flkalas/TwitterMediaAssist>
- Twitter Video Assist for Chrome: <https://github.com/Flkalas/TwitterVideoAssistChrome>
- <https://github.com/Flkalas/M2G>
