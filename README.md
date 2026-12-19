# HLS Recorder

A small desktop app that records an HLS live stream (an `.m3u8` link) to a video file on your computer.

Paste the link, choose where to save, and press **Record**. The app saves the stream until you press **Stop** or the stream ends. It shows the status, elapsed time, how much video has been recorded, and the file size. Stop always finishes the file cleanly, so it plays.

- **Output:** MP4 (default) or MPEG-TS (`.ts`). If the stream's codecs can't go in MP4, the app switches to `.ts` and tells you.
- **No re-encoding:** the stream is copied exactly as it arrives (FFmpeg `-c copy`). Quality is unchanged and CPU use is low.
- **Multi-quality links:** if the link is a "master" playlist with several qualities, the app records the best one.
- **Network drops:** if the connection drops during a live stream, the app reconnects automatically (up to 5 tries in a row, waiting 2–10 s between tries). It then joins all the pieces into one file.
- **Stream end:** recording stops by itself when the broadcast ends. That means the playlist gets an end marker or is removed, or no new video arrives for about 45 s and the playlist has stopped changing.
- **Clear errors:** you get a plain message for a bad link, a web page instead of a playlist, HTTP 403 (forbidden or expired), HTTP 404 (not found, or not live yet), an unreachable server, and giving up after repeated drops. Whatever was recorded before an error is kept.

Built with **Electron + FFmpeg**. FFmpeg comes bundled through the `ffmpeg-static` npm package, so the built `.app` needs nothing else installed.

> **Status of testing:** the recording engine's test suite passes on **Windows 11** and on GitHub's **macOS Apple Silicon**, **macOS Intel** and **Windows** runners. The UI was tested on Windows. CI builds the Mac `.app`/`.dmg`, checks its ad-hoc signature, and runs the bundled FFmpeg inside it. Nobody has yet **opened the Mac app's window on a real Mac**. Do that once (the Gatekeeper steps are below) before relying on it.

---

## Download the installers (built by GitHub Actions)

GitHub Actions builds the installers automatically. The workflow is [`.github/workflows/build.yml`](.github/workflows/build.yml). Each OS runs the recording tests first, then builds:

| Runner | Output |
|---|---|
| macOS, Apple Silicon | `HLS-Recorder-<version>-mac-arm64.dmg` (+ `.zip`) |
| macOS, Intel | `HLS-Recorder-<version>-mac-x64.dmg` (+ `.zip`) |
| Windows | `HLS-Recorder-<version>-win-x64.exe` (installer) |

- **To publish installers:** bump `"version"` in `package.json`, commit, then tag and push:
  ```bash
  git tag v1.0.1 && git push origin main v1.0.1
  ```
  The workflow creates a GitHub Release named after the tag and attaches all three installers. Download them from the repo's **Releases** page.
- **Every other push to `main`** (or **Actions → Build installers → Run workflow**) runs the tests and builds. It tries to keep the installers as 7-day **Artifacts** on the run's page. If the account's Actions artifact storage quota is full, that step is skipped without failing the build. Release files don't count toward that quota.

**Which Mac file?** Apple menu → About This Mac. "Chip: Apple M…" means `arm64`; "Processor: Intel" means `x64`.

### Installing on Windows

Run `HLS-Recorder-…-win-x64.exe`. The installer lets you pick the install folder and adds Start-menu and desktop shortcuts. The installer isn't code-signed, so **Windows SmartScreen** may show "Windows protected your PC". Click **More info → Run anyway**. Uninstall it from **Settings → Apps**.

### Installing on Mac

Open the `.dmg` and drag **HLS Recorder** into **Applications**. On first launch, see [Gatekeeper](#gatekeeper-opening-an-unsigned-app) below. The CI build is ad-hoc signed by `build/adhoc-sign.js`, so Apple Silicon Macs won't call it "damaged". Because it was downloaded, though, you still need **Open Anyway** the first time.

---

## Build the Mac app (on a Mac)

You need macOS 11 or later and **Node.js 18 or newer**. Install it from <https://nodejs.org> or with `brew install node`.

```bash
cd hls-recorder
npm install            # also downloads the FFmpeg binary for this Mac's CPU (Apple Silicon or Intel)
npm start              # optional: run the app straight away, without building
npm run dist:mac       # build the .app / .dmg for this Mac's CPU
```

When the build finishes, look in `dist/`:

- `dist/mac-arm64/HLS Recorder.app` (Apple Silicon) or `dist/mac/HLS Recorder.app` (Intel)
- `dist/HLS-Recorder-1.0.0-mac-arm64.dmg` and a `.zip` of the app

Windows installer, built on Windows: `npm run dist:win` → `dist/HLS-Recorder-1.0.0-win-x64.exe`. A local Windows build may fail with "Cannot create symbolic link: A required privilege is not held". If so, turn on **Developer Mode** (Settings → System → For developers), or run the terminal as Administrator. The GitHub build doesn't have this problem.

Open the `.dmg` and drag **HLS Recorder** into **Applications**.

**Which CPU?** `ffmpeg-static` downloads the FFmpeg binary for the machine that runs `npm install`. Building on an Apple Silicon Mac gives an Apple Silicon app, and building on an Intel Mac gives an Intel app. That is the simplest way to get the right one. To build an Intel app on an Apple Silicon Mac:

```bash
npm_config_arch=x64 npm rebuild ffmpeg-static
npm run dist:mac:x64
```

**If `npm install` warns about install scripts** (newer npm versions show `allow-scripts` warnings), check that `node_modules/ffmpeg-static/ffmpeg` exists. If it is missing, run `npm rebuild ffmpeg-static`, or install FFmpeg with `brew install ffmpeg`. The app also looks for `/opt/homebrew/bin/ffmpeg` and `/usr/local/bin/ffmpeg`. You can also point it at any binary with the `HLS_RECORDER_FFMPEG=/path/to/ffmpeg` environment variable.

### Gatekeeper: opening an unsigned app

The app isn't signed with an Apple Developer ID, so macOS may refuse to open it:

1. **If you built it on the same Mac:** it usually just opens. Files you build yourself aren't marked as "downloaded", so Gatekeeper doesn't check them.
2. **If you copied or downloaded it from somewhere else:** double-click it once and dismiss the warning. Then go to **System Settings → Privacy & Security**, scroll down, click **Open Anyway** next to "HLS Recorder was blocked", and confirm. On macOS 14 and earlier, Control-click the app → **Open** → **Open** also works. macOS 15 removed that shortcut.
3. **Or in Terminal**, remove the quarantine flag:
   ```bash
   xattr -dr com.apple.quarantine "/Applications/HLS Recorder.app"
   ```
4. **"HLS Recorder is damaged and can't be opened"** (Apple Silicon): the app's signature is invalid. Give it a local ad-hoc signature:
   ```bash
   codesign --force --deep --sign - "/Applications/HLS Recorder.app"
   ```

The first time you save into Desktop, Documents or Downloads, macOS may ask whether HLS Recorder can access that folder. Click **Allow**.

**To share the app with other Macs without these warnings**, you need an Apple Developer account ($99/year). Sign with a Developer ID certificate and notarize the app. electron-builder does both if you remove `"identity": null` from `package.json` and set `CSC_LINK`/`CSC_KEY_PASSWORD` plus `APPLE_ID`/`APPLE_APP_SPECIFIC_PASSWORD`/`APPLE_TEAM_ID`. See electron-builder's "Code Signing" and "Notarize" docs.

---

## Run without building (any OS)

```bash
npm install
npm start
```

This also works on Windows and Linux, and it's how the app was tested here.

### Command-line version

The app's recording engine also runs from a terminal:

```bash
node src/cli.js "<m3u8-link>" ~/Movies/stream.mp4                    # record until Ctrl+C or the stream ends
node src/cli.js "<m3u8-link>" ~/Movies/stream.ts --format ts         # MPEG-TS instead of MP4
node src/cli.js "<m3u8-link>" ~/Movies/test.mp4 --duration 60        # stop after 60 s
```

Press Ctrl+C once to stop. The file is finished cleanly. Add `-v` to see FFmpeg's messages.

---

## Using it

1. **Stream link:** paste the `.m3u8` address. On a web page with a player, you can find it in the browser's developer tools: **Network** tab, filter `m3u8`. For an Ant Media Server app such as `LiveApp`, the HLS link usually looks like `https://<server>:5443/LiveApp/streams/<streamId>.m3u8`, or `…/<streamId>_adaptive.m3u8` when adaptive bitrate is on. Copy the exact link the site's player uses.
2. **Save to:** a full file path. **Choose…** opens a save dialog. By default the file goes in Movies with a date-and-time name. The app never overwrites an existing file; it adds ` (2)`, ` (3)`, … instead.
3. **Format:** MP4 is recommended and plays everywhere (QuickTime, browsers, phones, editors). MPEG-TS is the stream's own container and plays in VLC and most players.
4. **Record**, then **Stop**. After saving, **Show in folder** opens the file in Finder. If you close the window while recording, the app asks whether to stop and save first.

### What happens on screen

| Status | Meaning |
|---|---|
| Checking link… | Loading the playlist to check it (this is where 403/404/bad-link errors show) |
| Recording | Video is arriving. Elapsed time, video recorded and file size update every second |
| Reconnecting… | The connection dropped. The app retries automatically |
| Saving… | Joining the pieces and writing the final MP4 (a few seconds) |
| Saved | Done. The file is complete and playable |
| Error | Shows the reason. Anything already recorded is still saved |

### Limitations

- **Gaps after a drop:** video sent while the connection was down is lost if it has already left the server's playlist window, which for live HLS is usually 10–60 s. The file then has a short jump at that point.
- **Start point:** a live recording starts at the live edge. FFmpeg starts about three segments back, so you get a few seconds from before you pressed Record.
- **Private links:** links that need cookies, login headers or DRM (FairPlay/Widevine) can't be recorded. Standard AES-128 encrypted HLS does work. Links with a token in the URL work while the token is valid.
- Subtitle and timed-metadata tracks are dropped. Video and the main audio track are kept.

---

## How it works

```
src/
  playlist.js   checks the link: URL validation, HTTP status, #EXTM3U, live vs on-demand, best-quality variant
  recorder.js   the engine (plain Node.js): runs FFmpeg, tracks progress, retries, stops cleanly, joins parts
  main.js       Electron main process: window, save dialog, connects the UI to the recorder
  preload.js    safe bridge between the UI and main.js
  index.html, renderer.js   the UI
  cli.js        command-line front end to the same engine
test/
  run-tests.js      end-to-end tests (local live stream + outage simulation + Apple bipbop)
  electron-smoke.js drives the real app window: records, stops, takes screenshots
```

- FFmpeg copies the stream into `name.part1.mp4` as **fragmented MP4**. It writes in self-contained chunks, so the file stays readable even if FFmpeg is killed or the network dies in the middle of a write.
- **Stop** sends FFmpeg its `q` command, which is a clean shutdown. If FFmpeg is stuck waiting on the network, a signal follows after 3 s.
- If FFmpeg exits during a live stream, the app checks the playlist again to decide what happened:
  - it has an end marker or returns 404 → the stream **ended**
  - it returns 403 → **error**
  - the server can't be reached, or the playlist is still updating → **reconnect** into `name.part2.mp4`, and so on
  - no new video for 45 s and the playlist hasn't changed → the broadcast **ended**
- At the end, the parts are joined with FFmpeg's concat demuxer and remuxed, without re-encoding, into one normal MP4 with `+faststart`. Then the parts are deleted. If joining ever fails, the parts are kept, and each one plays on its own.

---

## Testing

```bash
npm test                  # all end-to-end tests (one of them needs internet for Apple's bipbop sample)
npm test -- --offline     # skip the internet test
npx electron test/electron-smoke.js   # drives the real app window, saves screenshots to test-output/
```

The test suite runs a **local live HLS stream** (an FFmpeg test pattern with a tone) behind a small HTTP server. The server can return 403 and 404, and it can simulate a network outage by cutting connections. Every recording is checked with **ffprobe** and fully decoded with FFmpeg to catch corruption.

Results on Windows 11 (Node 24, FFmpeg 6.1.1 from `ffmpeg-static`):

| Test | Result |
|---|---|
| Bad link / 404 / 403 / web page instead of playlist / server offline → clear message | pass |
| Live stream → MP4, Stop after 15 s → valid H.264+AAC MP4, no decode errors, temp files removed | pass |
| Live stream → MPEG-TS | pass |
| 25 s network outage mid-recording → 3 automatic reconnects, one playable MP4 | pass |
| Broadcast stops (playlist freezes) → recording ends by itself, file saved | pass |
| Apple bipbop (public multi-quality master playlist) → 1920×1080 H.264 + AAC MP4 | pass |
| Electron UI: paste bipbop, Record, Stop → "Saved", 1080p MP4 (checked with ffprobe) | pass |

The same `npm test -- --offline` suite runs in GitHub Actions on macOS (Apple Silicon and Intel) and Windows before every build, and passes on all three.

**Not tested:** opening the built Mac app's window on a real Mac, and Gatekeeper behaviour after a download.

---

## License

MIT. See [LICENSE](LICENSE). The bundled FFmpeg binary comes from the [`ffmpeg-static`](https://github.com/eugeneware/ffmpeg-static) package and is licensed separately under the GPL. See its own license.
