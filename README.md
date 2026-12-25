# Audio Only Mode for YouTube

A Firefox extension (Manifest V3) that plays YouTube videos as audio-only to save bandwidth and battery.

## Features

- Audio-only playback on desktop `www.youtube.com` and mobile `m.youtube.com`.
- Desktop player toggle button and mobile floating toggle button.
- Selects the active/default audio language track and the lowest-bitrate usable audio stream.
- Uses the page's existing player response first, with a custom player API fallback when the page response has no direct audio URLs.
- Recovers from expired/403/stalled audio streams with retries and falls back to normal video playback if needed.
- Blocks video-only googlevideo media requests while audio-only is enabled.
- Toggle state is stored locally and UI-synced across tabs without controlling playback in other tabs.

## Install locally (Floorp/Firefox)

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select `manifest.json` from this folder.
4. Reload any open YouTube tab.
5. Click the toggle button in the player controls (desktop) or the floating button (mobile).

## Files

- `manifest.json` — extension metadata, permissions, content script registration.
- `background.js` — default storage value and video-request blocking while audio-only is enabled.
- `content.js` — audio source resolution, track selection, switching, recovery, and UI handling.
- `content.css` — toggle button styles.
- `icons/` — extension icons.

## Notes

- Temporary add-ons are removed when the browser restarts.
- Live streams without separate audio formats are not supported.
- If YouTube returns only SABR streams without direct audio URLs, the extension uses its player API fallback.

## Options

Open the extension's options page from the browser add-ons manager:

- **Audio-only mode** — default/current enabled state.
- **Block video media requests** — per-tab blocking of video-only googlevideo downloads while a tab is actively in audio-only mode.
- **Verbose console logging** — enable `[YAO]` debug logs in the page console.

## Additional behavior

- Works in embedded YouTube iframes (`all_frames` enabled), with per-frame activity reporting so blocking is scoped to tabs that are actively using audio-only.
- Keeps playback alive when the tab is hidden, ignores media-session pause requests, and auto-dismisses YouTube "continue watching"/error prompts.
- If audio-only fails for a video, the extension notifies you with a brief toast, stops blocking video for that tab, and restores normal video playback.
- Toggle state is UI-synced across tabs but never starts/stops playback in other tabs.

## License

This project is licensed under the **Mozilla Public License 2.0 (MPL-2.0)**. See [LICENSE](LICENSE) for the full text.
