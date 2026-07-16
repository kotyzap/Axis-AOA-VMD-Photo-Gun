# AOA Photo Gun

**Turn any AXIS Object Analytics line-crossing alarm into an automatic burst-photo
capture, with a web dashboard to pick the sharpest shot.**

[![version](https://img.shields.io/badge/version-1.2.0-fa520f)](#)
[![platform](https://img.shields.io/badge/platform-AXIS%20Q1656%20%2F%20FW12%20%2F%20ARTPEC--8-1c1c1e)](#)
[![license](https://img.shields.io/badge/license-MIT-17a34a)](LICENSE)

A [CamScripter](https://www.camstreamer.com/camscripter) microapp: it watches an AXIS
Object Analytics **line crossing** scenario (or Video Motion Detection profile) running
on the camera itself, and every time something crosses your line it grabs a multi-shot
burst at full resolution. No cloud, no separate server — it runs on the camera and is
reachable from its own web UI.

<img width="2604" height="1632" alt="aoa-photo-gun-dashboard-wakeboard-burst-capture" src="https://github.com/user-attachments/assets/350ac410-806d-4726-b95c-2f809a0662aa" />


Originally built to catch planes crossing a strip of sky from a balcony (hence the
name's history — see below), but the trigger is generic: any AOA line-crossing scenario
or VMD profile works, for any subject.

## Features

- **Automatic burst capture** — configurable shot count, spacing, cooldown, resolution,
  and capture delay (e.g. wait until the subject is further into frame)
- **Two trigger paths** — the camera's live VAPIX event stream, or (as a resilient
  fallback) an AXIS Action Rule hitting a plain HTTP endpoint, so triggering doesn't
  depend on one connection type
- **Live Log** — near-real-time feed of every event received, whether it matched your
  filter, and whether it actually fired a capture (or why not), plus separate
  camera-reachable / event-stream-connected health indicators
- **Operator dashboard** — browse bursts newest-first, full-screen single-shot preview
  with keyboard navigation, pick the sharpest shot, multi-select bulk download
- **FTP export** — push a burst's shots straight to an FTP server with a timestamped
  naming convention, no manual download step required
- **View Area aware** — capture from a cropped/zoomed View Area instead of the full
  sensor overview
- **CamStreamer Cloud support** — optional remote access to the dashboard via
  `device-connect.net`
- **Survives restarts** — bursts, settings, and the diagnostic log all persist to disk

## Quick start

Requires Node.js ≥ 18 locally, and the **CamScripter** ACAP already installed on the
camera.

```bash
git clone <this-repo>
cd <cloned-folder>
npm install
npm run zip:package        # compiles TypeScript, bundles node_modules, produces photogun.zip
```

Install the zip:

```bash
curl --user root:<password> -F file=@photogun.zip \
     http://<CAMERA_IP>/local/camscripter/package/install.cgi
```

(or upload it through CamScripter's own web UI: **Apps → CamScripter → Install
package**).

Then open `http://<CAMERA_IP>/local/camscripter/package/photogun/index.html` →
**Settings**, and:

1. Set the camera IP (`127.0.0.1` if the app runs on the same camera you're watching),
   user, and password.
2. Under **Trigger**, hit **Refresh list** and pick your AOA scenario or VMD profile.
3. Optionally pick a **View Area** to capture from, tune burst count/spacing/cooldown,
   and set up FTP export.
4. Save — the app restarts itself automatically.

Full configuration walkthrough, including the Action Rule fallback trigger and Video
Motion Detection setup, is in [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md) (or see
the annotated source in `main.ts`, which doubles as documentation).

## How it works

- `main.ts` connects to the camera's VAPIX event stream and watches for any topic
  matching your configured filter. AOA/VMD emit a stateful `active: true → false` event;
  the app triggers on the **rising edge** only, and ignores repeat triggers during the
  cooldown window.
- As a fallback trigger path, an AXIS **Action Rule** can hit a plain HTTP endpoint
  (`/trigger.cgi`) directly — useful on units where the event WebSocket handshake is
  unreliable, since the two paths share the same cooldown guard and either one firing is
  enough.
- On trigger, it captures N JPEGs via VAPIX (`jpg/image.cgi`), validates each response is
  a real image before accepting it, and stores them under
  `PERSISTENT_DATA_PATH/photos/<timestamp>/shotN.jpg`. A JSON index tracks bursts and
  picks; oldest bursts are pruned automatically past a configurable limit.
- The dashboard (`html/`) polls the app's own HTTP API through CamScripter's
  authenticated proxy, so it works both locally and through CamStreamer Cloud if enabled.
- Everything (bursts, settings, the Live Log) is plain JSON on disk — no database, no
  external services required.

## Project layout

```
main.ts                 # the whole backend: HTTP API, VAPIX event listener, capture logic, FTP export
html/
├── index.html          # dashboard UI
└── app.js              # dashboard logic
docs/                    # GitHub Pages site + configuration guide
├── index.html
├── CONFIGURATION.md
└── img/
manifest.json            # CamScripter package manifest
package.json
TROUBLESHOOTING.md        # detailed field notes, one per issue found on real hardware
```

## Contributing

Issues and pull requests welcome — this started as a personal project for watching
planes from a balcony, but the trigger logic works for any AOA/VMD use case. If you hit
something not covered in [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md), please open an issue
with the relevant CamScripter System Log lines (prefixed `[photogun]`).

## License

[MIT](LICENSE) — do whatever you like with it.
