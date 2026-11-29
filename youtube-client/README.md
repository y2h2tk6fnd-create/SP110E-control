# YT Client

A desktop YouTube client (Electron) with uBlock Origin's filtering built in.

## What blocks the ads

- **uBlock Origin filter lists**, the same ones uBO turns on by default, downloaded straight from
  [uBlockOrigin/uAssets](https://github.com/uBlockOrigin/uAssets): uBlock filters, Badware, Privacy,
  Quick fixes, Unbreak and Resource abuse. EasyList, EasyPrivacy and Peter Lowe's list are on too.
- **uBO scriptlets and redirect resources** (`+js(...)` rules), which handle most of YouTube's in-video ads.
- These run on the [Ghostery adblocker engine](https://github.com/ghostery/adblocker), which understands uBO
  filter syntax: network blocking, cosmetic filtering and scriptlet injection.
- **An auto-skipper** that skips any video ad that gets past the filters. You can turn it off in the Blocker menu.

Lists are cached and refreshed every 12 hours. To refresh them right away, use **Blocker → Update filter lists now**.
The window title shows how many requests have been blocked.

## Run

```bash
npm install
npm start
```

## macOS on Apple Silicon

The app is tuned for M-series Macs:

- **Native arm64 build.** There's no Rosetta, and it needs macOS 12 or later.
- **Hardware video decoding.** By default, YouTube isn't offered AV1 on chips that can't decode it in hardware
  (M1 and M2), so playback stays on the media engine instead of the CPU. M3 and later chips keep AV1.
  You can change this under **Playback → Video Codec**:
  - **Automatic**: the default described above.
  - **H.264 only**: uses the least battery, but YouTube caps H.264 at 1080p.
  - **Any**: lets YouTube choose.
- **Mac-style window.** The title bar is hidden and the traffic lights sit in YouTube's header, which you can
  drag to move the window. Closing the window keeps the app in the Dock. It also has native full screen and
  two-finger swipe for back and forward (this needs "Swipe between pages" on in Trackpad settings).
- **Keyboard shortcuts:** ⌘L search, ⌘[ / ⌘] back and forward, ⇧⌘P Picture in Picture, ⇧⌘C copy the video link.
- **Battery-friendly.** The ad auto-skipper does nothing while the window is hidden. The Mac is kept awake only
  while sound is playing. Media keys and Now Playing work through macOS.
- Window size and position, and all your settings, are remembered.

Build it on the Mac:

```bash
npm install
npm run dist:mac
```

This makes `dist/YT Client-1.0.0-arm64.dmg` and a `.zip`. The app is ad-hoc signed, which Apple Silicon needs
before it will run an app. Builds you make yourself open normally. If you copy the app to another Mac, the first
time you'll need to right-click it and choose **Open**, or run `xattr -cr "/Applications/YT Client.app"`.

## Build an installer (other platforms)

```bash
npm run dist
```

This makes an AppImage on Linux, an NSIS installer on Windows or a DMG on macOS, in `dist/`.

## Notes

- Sign-ins are kept in a persistent session, so you stay logged in.
- Links that leave YouTube or Google open in your normal browser.
- Why not the uBlock Origin extension itself? Electron supports only a small part of the Chrome
  extension APIs, and uBO needs more than that (blocking webRequest, storage, its popup and dashboard UI).
  So this app runs uBO's filter lists and scriptlets in an engine made for Electron.
