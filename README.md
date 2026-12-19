# PeekPin Chrome Extension

Open-source Manifest V3 companion extension for **PeekPin** on macOS.

Select any element on any web page and pin it as a live, interactive desktop card in PeekPin — with zero bundling, zero obfuscation, and zero external network calls.

## Why Open Source?

To pin authenticated web pages seamlessly into PeekPin desktop cards, this extension requests powerful browser permissions (`cookies`, host access to `http://*/*` and `https://*/*`, `scripting`, `tabs`, `nativeMessaging`).

Because trust should be verifiable rather than assumed, the entire extension lives here as **plain, dependency-free JavaScript** — no bundler, no minification, so the code you read is the code that runs.

## Install

Install from the [Chrome Web Store](https://chromewebstore.google.com/detail/nopmmmjkkhkeebpihcfldiejmkcbocnb), then keep the [PeekPin](https://peekpin.com) macOS app running. To audit or modify the code, load this repository unpacked instead (see [Development](#development)) — it gets the same extension ID as the store build.

## Quick Security Audit (5 Minutes)

You can verify the extension's security posture directly from the source files:

1. **Zero external network requests**: Search the repository for `fetch(`, `XMLHttpRequest`, `WebSocket`, or `sendBeacon` — there are none.
2. **Zero remote code / `eval`**: All scripts injected via `chrome.scripting` are local files inside `content/`.
3. **Local-only IPC**: The only outbound channel is Chrome Native Messaging to the local host `com.peekpin.bridge` (see `background.js`).
4. **Scoped session reading**: Cookies and Web Storage are only read for the specific origin when you explicitly pin an element or trigger session resync from PeekPin. Resync requests from the desktop app are refused for any site you have never pinned in this browser profile, so a process that reaches the local bridge cannot use the extension to read other sites' sign-ins. Pages pinned from an incognito window never carry their sign-in into the card.

See [PRIVACY.md](./PRIVACY.md) for the full breakdown of every permission.

## Repository Structure

```text
.
├── manifest.json             # MV3 manifest (its "key" pins the store extension ID)
├── background.js             # Service worker: Native Messaging bridge, tab detach & session collection
├── content/
│   ├── picker.js             # In-page element hover/drag picker & CSS selector generator
│   ├── identity-runtime.js   # Page keys, element anchors and view state shared with WebKit
│   ├── mirror.js             # Live DOM/style mirror & input replay for pinned elements
│   └── mirror-runtime.js     # Shared mirror runtime helpers
├── _locales/
│   ├── en/messages.json      # English strings
│   └── zh_CN/messages.json   # Simplified Chinese strings
├── icons/                    # Toolbar & store icons
├── scripts/package.mjs       # Builds the Chrome Web Store zip
├── PRIVACY.md                # Privacy policy & permission justification
└── LICENSE                   # MIT License
```

## How It Works

1. Start selection from PeekPin (default `⌥⌘P`) or click the extension toolbar icon (`⌥⇧P`).
2. `content/picker.js` highlights hovered DOM elements (scroll or `↑`/`↓` to change nesting level, drag for a custom region, `F` for freeze mode, `Esc` to exit).
3. On click, `background.js` sends the element metadata, initial snapshot, and local session data for that site to the PeekPin macOS app over `com.peekpin.bridge`.
4. While the source tab stays open, `content/mirror.js` streams lightweight DOM mutations and replays pointer/keyboard/scroll interactions until PeekPin takes over standalone or the card is closed.

## Development

1. Build and launch the PeekPin macOS app once. On launch it registers the Native Messaging host `com.peekpin.bridge` with Chrome.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose this directory.
3. The `"key"` in `manifest.json` is the Chrome Web Store public key, so the unpacked extension gets the same ID as the store build, `nopmmmjkkhkeebpihcfldiejmkcbocnb` — the only ID the PeekPin app allows to connect. Keep it in the manifest, or the bridge will refuse the connection.

## Packaging for the Chrome Web Store

No build step or dependencies are needed — only Node.js and `zip`:

```sh
node scripts/package.mjs        # → dist/peekpin-extension-<version>.zip
```

The script copies the runtime files, strips the `"key"` (the store rejects uploads that carry one), and refuses to package if any runtime script contains a network request or dynamic code execution.

## Requirements

- macOS 14+ with the **PeekPin** desktop app installed.
- Chrome or a Chromium-based browser that supports Chrome Native Messaging.

## License

[MIT](./LICENSE)
