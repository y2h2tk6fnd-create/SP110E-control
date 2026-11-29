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

## Build an installer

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
