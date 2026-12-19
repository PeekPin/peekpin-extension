# Privacy Policy — PeekPin Chrome Extension

_Last updated: 2026-12-19_

The PeekPin Chrome extension is designed to work **100% locally** on your Mac together with the PeekPin desktop application.

## What Data the Extension Accesses

When you actively select a web page element to pin (or explicitly click **Resync Sign-In** in PeekPin), the extension reads only the information needed to display and keep that pinned card working inside the local PeekPin macOS app:

- **Page structure & styles**: The selected DOM element, its CSS selector, bounding geometry, stylesheets, and live DOM mutations while mirrored.
- **Page metadata**: Page URL, page title, tab ID, and zoom level.
- **Session data for the pinned site (local-only)**: Cookies (`chrome.cookies.getAll`), `localStorage`, and `sessionStorage` for the specific site you chose to pin, so the local PeekPin desktop card can display authenticated pages you are already signed into.

## Where Your Data Goes

- **Local machine only**: All data is sent exclusively to the local PeekPin macOS app via Chrome's [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) host (`com.peekpin.bridge`).
- **Zero external network requests**: This extension contains no `fetch`, `XMLHttpRequest`, `WebSocket`, or `sendBeacon` calls and never contacts any PeekPin server or third-party service in the background. (If the PeekPin desktop app is not installed, clicking **Download from Website** opens `https://peekpin.com` in a normal browser tab.)
- **No analytics or tracking**: We do not collect usage telemetry, browsing history, crash logs, or advertising identifiers.
- **No sale or sharing of data**: Because no user data ever leaves your device, nothing is ever stored on our servers, sold, or shared with third parties.

## Storage & Retention

- Chrome stores a random local `profileID`, the origins you pin for sign-in resync, and connection state for the current session.
- To reconnect a pinned card after a restart, the extension saves a local description of its target. This can include the page URL, permalink, tab ID, DOM identifiers, selectors, geometry, short text excerpts and selected controls such as a chart period. URLs may include query parameters and fragments. The extension does not copy the site's cookies or Web Storage into this description.
- Ordinary windows use `chrome.storage.local`. At browser startup and extension installation or update, the extension removes descriptions older than 30 days. Incognito descriptions use `chrome.storage.session` only.
- You can clear web card sign-in data at any time from **PeekPin → Settings → Browser → Clear**, or uninstall the extension to remove all browser-side state immediately.

## Permissions Explained

| Permission | Why it is required |
| --- | --- |
| `nativeMessaging` | Communicate directly with the local PeekPin macOS desktop app (`com.peekpin.bridge`). |
| `tabs` | Identify the active tab, read page URL/title/zoom, and detach a tab into its own window when falling back to browser capture. |
| `scripting` | Inject the local element picker (`content/picker.js`) and DOM mirror (`content/mirror.js`, `content/mirror-runtime.js`, `content/identity-runtime.js`) into the tab you choose to pin. |
| `cookies` | Read cookies for the specific site you pin so the local PeekPin web card reflects your existing sign-in state without asking you to sign in again. |
| Host access (`http://*/*`, `https://*/*`) | Allow pinning elements and mirroring updates on any website you choose to pin. |
| `storage` | Store the local profile ID, pinned site origins, target descriptions and session state. |
| `alarms` | Periodically reconnect to the local PeekPin desktop app if it restarts. |

## Chrome Web Store Limited Use

This extension handles user data in compliance with the Chrome Web Store User Data Policy and its Limited Use requirements:

- **Single purpose only**: data is used exclusively to display and keep the web element you explicitly chose to pin in sync inside the local PeekPin app, and for no unrelated purpose.
- **No advertising or profiling**: user data is never used or transferred for personalized or re-targeted advertising, retargeting, interest-based profiling, or any other advertising purpose.
- **No sale or transfer**: no data is transmitted to any server, and user data is never sold, rented, or transferred to third parties. All data goes only to the local PeekPin app via local Native Messaging.
- **No human reading**: no person reads your user data, except when you explicitly consent to share specific data for technical support, or when required by law.

## Open-Source Verification

This extension is distributed as unbundled, human-readable JavaScript with zero third-party dependencies so anyone can audit every line of code that runs in the browser.

## Contact

For privacy questions or security reports, please open an issue in this repository.
