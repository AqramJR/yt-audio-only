# YT Audio Only — Data Saver

A tiny browser extension that turns YouTube into an **audio player**: the picture
is hidden, playback quality is locked to the **lowest available video level
(144p)** so the stream costs a fraction of the data, and the screen is replaced by
**audio-reactive visuals** that dance with the music.

![Audio-only mode with reactive visuals](docs/preview.png)

You toggle it with a **headphones button inside the YouTube player controls**, and
the choice is remembered across videos, tabs and restarts.

---

## Install (Chrome / Edge / Brave / Opera / Vivaldi)

1. Open `chrome://extensions` (Edge: `edge://extensions`).
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked** and select this repo's folder (the one containing
   `manifest.json`).
4. Open any YouTube video. A headphones icon appears in the player's bottom-right
   controls, next to the captions/settings buttons.

## Install (Firefox 128+)

1. Open `about:debugging#/runtime/this-firefox`.
2. **Load Temporary Add-on…** → pick `manifest.json` in this folder.

---

## How to use

| Action | Result |
| --- | --- |
| Click the headphones button | Audio-only mode ON (button turns red, a dot appears) |
| Click it again | Back to normal video |
| Switch video / tab / fullscreen | Mode is reapplied automatically |

When ON you get a dark "Audio only" screen showing the track title instead of the
video frame. Playback, seeking, playlists, keyboard shortcuts and captions all keep
working normally.

---

## Audio-reactive visuals

The screen is not static — it listens to the actual audio:

* **Spectrum ring** around the headphones icon: radial bars that follow the
  frequency content, colored red → violet, with a soft glow that pulses on bass.
* **Mirrored equalizer** along the bottom, bass in the middle, highs at the edges.
* Bars have fast attack and slow release, so they feel like a real VU meter.

How it is done (and why it is safe):

* `HTMLMediaElement.captureStream()` is used to **tap a copy** of the audio for the
  `AnalyserNode`. The element keeps playing to your speakers normally.
* `AudioContext.createMediaElementSource()` is deliberately **not** used: it reroutes
  the element's output through the audio graph, which can silence YouTube if the
  context is suspended.
* If the browser refuses to hand over the audio (unsupported API, or a stream that
  stays silent for more than ~3.5 s), the visuals switch to a **synthetic** pattern
  instead of freezing — and switch back automatically if real data appears.
* `prefers-reduced-motion` is respected: the animation drops to 2 fps of gentle
  movement instead of a busy 30 fps.
* Rendering is capped at 30 fps and the canvas backing store is clamped, so the
  visualizer stays light on CPU.

Turn the visuals off (static screen, zero extra CPU) by setting
`const SHOW_VISUALS = false;` in `page.js`.

---

## How it saves data

YouTube sends audio and video as two separate streams (DASH), and it is the
**video stream that eats the bandwidth**. This extension locks the video stream to
the lowest level YouTube offers:

| Mode | Approx. data per minute |
| --- | --- |
| 1080p | 8 – 15 MB |
| 720p | 5 – 10 MB |
| 480p | 3 – 5 MB |
| **144p (this mode)** | **~0.7 – 1.1 MB** |
| Audio stream alone | ~0.1 – 0.2 MB |

So audio-only typically cuts data usage by **~10×** compared with 1080p, and by
**~4–5×** compared with 480p. Ambient mode, the poster frame and the video's GPU
rendering are also disabled while it is on.

---

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Manifest V3 definition (no background script needed) |
| `page.js` | Runs in YouTube's own JS world: player API, quality lock, overlay, visuals, toggle button |
| `content.js` | Isolated world bridge: saves/loads the toggle state in `chrome.storage.local` |
| `styles.css` | Button style, hidden video, "Audio only" screen |
| `icons/` | Toolbar/store icons |

The state lives in `chrome.storage.local` under the key `enabled`, and every open
YouTube tab listens for changes, so turning it on in one tab applies everywhere.

---

## Tuning

* **Change the quality floor** — in `page.js`, edit `QUALITY_ORDER`. It is ordered
  lowest → highest, and the first level the video actually offers is used:
  `['tiny', 'small', 'medium', 'large']` (`tiny` = 144p, `small` = 240p).
* **Change the text on the overlay** — edit `ensureOverlay()` in `page.js` and the
  `#yao-overlay` rules in `styles.css`.
* **Move the button** — in `ensureButton()`, replace `controls.firstElementChild`
  with another reference point (e.g. `controls.querySelector('.ytp-settings-button')`).

---

## Notes & limitations

* **It is not a true zero-video stream.** YouTube's player needs the video track to
  buffer or it stalls on an infinite spinner, so blocking video segments outright
  breaks playback. Locking to 144p is the reliable maximum saving.
* Quality locking is applied by re-checking the player every second. If YouTube
  refuses a manual quality (rare, e.g. live streams), the mode still hides the
  picture; data savings are then smaller.
* Ads are not touched — they still play (hidden) in audio-only mode.
* On the mobile site (`m.youtube.com`) there are no desktop player controls, so no
  button is injected; use the desktop site.
* Requires Chrome/Edge 111+ (for `"world": "MAIN"` content scripts). Older
  Chromium builds fall back to script-tag injection automatically.

---

## License

MIT © AqramJR — see [LICENSE](LICENSE).
