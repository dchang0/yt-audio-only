# Audio Only Mode for YouTube

A Firefox extension (Manifest V3) that plays YouTube videos as audio-only to save bandwidth and battery.

## Features

- Audio-only playback on desktop `www.youtube.com` and mobile `m.youtube.com`.
- Desktop player toggle button and mobile floating toggle button.
- Selects the active/default audio language track and the lowest-bitrate usable audio stream.
- Uses the page's existing player response first, with a custom player API fallback when the page response has no direct audio URLs.
- Recovers from expired/403/stalled audio streams with retries and falls back to normal video playback if needed.
- Blocks video-only googlevideo media requests while audio-only is enabled.
- The toggle state is saved as the default for newly loaded pages; each existing tab keeps its own runtime mode.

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
- If YouTube returns only SABR streams without direct audio URLs, the extension uses its player API fallback.

## Known limitations

The extension tries the page's player response, then custom VisionOS and iOS player requests, and selects from audio formats that have a direct URL or a `signatureCipher` it can decipher. It does not try every possible extraction approach:

- Only VisionOS and iOS are used as fallback clients. Android, TVHTML5, MWEB, and embedded clients sometimes expose usable URLs when Apple clients do not, although some now require PO tokens or attestation.
- HLS and DASH manifest URLs (`streamingData.hlsManifestUrl` / `dashManifestUrl`) are ignored. Some live streams have no separate audio entry in `adaptiveFormats` but may provide an audio rendition through a manifest.
- Only formats whose `mimeType` starts with `audio/` are considered. Videos with only muxed (audio+video) progressive formats are rejected as having no audio; using one would restore sound but would also download video.
- Recovery retries the same deterministic format/track/client selection rather than rotating to another audio format or skipping a failing itag/track.
- URLs with the `n` throttling parameter are used unmodified if no unthrottled URL exists, which can cause stalls or slow playback.
- Legacy `format.cipher` is not handled, and the `signatureCipher` decipher relies on parsing `base.js` with regular expressions that can break when YouTube changes its player code.
- Rentals/DRM-protected, region-restricted, sign-in-restricted, or genuinely silent videos with no audio track have no usable audio stream to extract and will fall back to normal video playback.
- The `no-audio-formats` failure reason currently combines "response has zero audio formats" (likely genuinely silent/unavailable) with "audio formats exist but have no direct URL/cipher" (often SABR-only and potentially recoverable). Detailed logging of raw audio format counts and available URL fields would distinguish these cases.

## Options

Open the extension's options page from the browser add-ons manager:

- **Audio-only mode** — default/current enabled state.
- **Block video media requests** — per-tab blocking of video-only googlevideo downloads while a tab is actively in audio-only mode.
- **Verbose console logging** — enable `[YAO]` debug logs in the page console.

## Additional behavior

- Works in embedded YouTube iframes (`all_frames` enabled), with per-frame activity reporting so blocking is scoped to tabs that are actively using audio-only.
- Keeps playback alive when the tab is hidden and auto-dismisses YouTube "continue watching"/error prompts.
- If audio-only fails for a video, the extension notifies you with a brief toast, stops blocking video for that tab, and restores normal video playback.
- Changing the setting in one tab never starts or stops playback in other tabs; it only affects newly loaded pages.

## License

This project is licensed under the **Mozilla Public License 2.0 (MPL-2.0)**. See [LICENSE](LICENSE) for the full text.
