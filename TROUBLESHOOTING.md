# Troubleshooting

Field notes from real deployments, kept in full because the "why" is usually more useful
than the fix alone. Each entry names the version it was fixed/mitigated in.

## Trigger / event stream

### Automatic AOA/VMD trigger never fires, but "Test capture" works fine (mitigated 1.1.2+)

A field report showed the System Log filling with `VapixEvents error: Error: Status code:
500`, repeating roughly every 10s continuously for 90+ minutes across several restarts,
with zero automatic bursts the whole time. That error comes from the **WebSocket
handshake itself** being rejected by the camera — before this app's topic filter or any
AOA/VMD-specific logic ever runs — so it's the camera's own VAPIX event stream that's
unhealthy, not the trigger-matching code. `camstreamerlib` retries this handshake forever
on a fixed 10s timer by design (correct resilience), but if the camera-side rejection
never clears, every retry fails the same way and no live event is ever delivered.
Meanwhile "Test capture" keeps working because it's a plain HTTP call to `jpg/image.cgi`,
unrelated to this WebSocket — easy to mistake for "the trigger logic is broken" when it's
really "the event connection never came back up".

What changed:
- **1.1.2**: the System Log now logs once when the connection comes up (`VapixEvents
  connected — automatic AOA/VMD triggering is active`) and once every 2 minutes while it
  stays down, instead of a wall of raw error lines. The SIGINT shutdown path (runs on
  every settings save, and on Stop) now waits ~250ms before exiting instead of exiting in
  the same tick as closing the WebSocket, since that close is asynchronous.
- **1.1.7**: the dashboard's Live Log panel shows two separate pills — **camera**
  (reachable via plain HTTP, checked every 20s) and **events** (this WebSocket only).
  They can disagree: camera "ok" + events "down" means the camera is fine, only this one
  optional listener isn't.
- **1.1.6**: added an Action Rule bypass — see the main README's Action Rule section —
  for exactly this situation, since it doesn't depend on this WebSocket at all.

If the 500s recur continuously: try a full camera reboot first (clears any currently-
stuck state), then check whether another ACAP/process is also holding the VAPIX event
WebSocket open. Note that a package **restart** (Stop/Start, or a settings-triggered
reload) is not the same as a camera **reboot** — the former was confirmed in the field to
not clear this on its own; only a full device reboot is a real test of whether it's
transient.

### "Triggered" appears in the Live Log but no burst shows up (fixed 1.1.8, 1.1.10)

"Triggered" is logged the moment a capture is *decided*, before any snapshot is actually
taken — it doesn't mean the burst succeeded. Two related issues:

- **1.1.8**: every `triggered` line is now always followed by either `burst captured (N
  shots)` or `capture FAILED`, logged from the real outcome. Previously, if every
  snapshot in the burst failed (e.g. the camera timing out under load), the whole burst
  was silently discarded with only a `Burst ... discarded — no shots captured` line in
  the System Log.
- **1.1.10**: `captureBurst()` used to accept any 200 OK response from `jpg/image.cgi` as
  a successful shot without checking the body was a real JPEG. Under load, a request
  could come back 200 with a truncated/garbage body instead of throwing — silently
  producing a burst with the right shot count but an unrenderable image. Now the
  response is checked for `res.ok` and a real JPEG marker before being accepted; anything
  else is treated as a failed attempt (`Snapshot N/M failed: Response wasn't a valid JPEG
  (X bytes)`).

### Automatic trigger never fires even though the scenario clearly crosses (not a bug — AOA scenario type)

AOA scenario **types** matter. A "Cross line counting" scenario reports running totals
per object class (`totalHuman`, `totalCar`, `total`, `triggerTime`, `resetTime`, `reason`,
…) with no `active`/`state` field, so this app's rising-edge trigger logic — which only
looks for `data.active`/`data.state` — will never fire against it, by design; that's a
counting event, not an alarm. A plain **"Line crossing"** scenario (AOA's internal API
calls this type `fence`) is what emits the `active`/`state` toggle this app listens for.
If the Live Log / System Log shows events being received (`New event topic observed:
... Device1Scenario<N>`) but nothing captures, double-check the scenario is actually type
Line Crossing, not a counting/occupancy scenario reused from something else.

### Live Log shows "No activity yet" even though a burst clearly exists (fixed 1.1.9)

The Live Log used to be in-memory only, so it reset on every settings-save restart while
the Dashboard's bursts (`bursts.json`, a separate file) stayed intact — a burst could be
sitting right there with the log insisting nothing happened. 1.1.9 persists the log to
`eventlog.json` and adds a visible `App started/restarted` marker at every restart, so
old and new activity are never ambiguous.

### Settings dropdowns stuck on "Loading…" forever (fixed 1.1.4)

"Trigger source" and "View area" are friendly overlays on top of the raw saved values
(topic filter string, numeric channel) — those raw values load from `settings.json`
immediately and are never at risk. But the dropdowns themselves used to show a bare
"Loading…" placeholder until a live fetch to the camera succeeded, with no timeout — if
the camera was slow, mid-reboot, or in the persistent VAPIX-500 state above, that
placeholder never went away, looking exactly like the saved selection had been lost.
1.1.4 shows the saved value immediately as a selectable "Current: …" option before the
fetch even starts, adds an 8s timeout, and keeps the saved value selectable even if the
live list never loads or has no match for it.

## HTTP / proxy quirks specific to this camera's CamScripter setup

### `settings.cgi` returns 400 "no action specified" (fixed 1.0.3)

The dashboard was calling `settings.cgi?package_name=photogun` without CamScripter's
required `action=get`/`action=set` query parameter. Both calls now include it.

```bash
curl -v -u root:<password> "http://<CAMERA_IP>/local/camscripter/package/settings.cgi?package_name=photogun&action=get"
```

### "Test capture" always 405s, even though GET routes work fine (fixed 1.0.5)

`test_capture.cgi`, `pick.cgi` and `delete.cgi` used to be POST-only, unlike every other
CamStreamer/CamOverlay/CamSwitcher/VAPIX endpoint on this camera, which all use GET with
query-string params (even for state-changing actions) and reserve POST for file uploads.
On real hardware, POST to these three never reached the microapp process at all — no
trace in the System Log — while GET to other routes on the same proxied path worked,
pointing at the camera's proxy chain not forwarding POST correctly. All three now accept
GET as the primary path (still accepting POST too):

```bash
curl -u root:<password> "http://<CAMERA_IP>/local/camscripter/proxy/photogun/test_capture.cgi"
curl -u root:<password> "http://<CAMERA_IP>/local/camscripter/proxy/photogun/pick.cgi?id=<burst_id>&shot=2"
curl -u root:<password> "http://<CAMERA_IP>/local/camscripter/proxy/photogun/delete.cgi?id=<burst_id>"
```

### Thumbnails show as blank boxes / `photo.cgi` returns 502 Bad Gateway (fixed 1.0.6)

`photo.cgi` used to stream the JPEG straight from disk with no `Content-Length` header,
which falls back to `Transfer-Encoding: chunked`. On real hardware this consistently came
back as 502 through the camera's proxy chain, even though the exact same request worked
fine with no proxy in between — pointing at a lightweight embedded reverse proxy not
handling chunked upstream responses. Fixed by reading the file fully and sending an
explicit `Content-Length`.

### `bursts.cgi`/`scenarios.cgi`/`test_capture.cgi` all 500 (or 405) together (hardened 1.0.4)

On real hardware this showed up as the VAPIX event WebSocket erroring during startup,
which — because that connection used to be established *before* the HTTP server — could
leave the dashboard's HTTP side never fully initialized. 1.0.4 reorders startup so the
HTTP server and every route are created and listening **first**; a bad/unreachable
camera can now only ever disable the automatic trigger, never the dashboard. It also
logs each startup stage so a System Log dump shows exactly how far startup got.

If you still see this: fully **stop** the `photogun` package in CamScripter's app list
and **start** it again (not just re-save settings) to clear a stale process.

### One thumbnail 404s while another in the same burst shows a real photo (fixed 1.0.8)

Shots were saved as `shot<attempt number>.jpg`, but `burst.shots` counted only
*successful* captures. If an early attempt failed and later ones succeeded, the burst
reported `shots: 2` but the files on disk were `shot2.jpg`/`shot3.jpg` — the dashboard,
which renders `shot1.jpg..shotN.jpg` based on that count, requested a file that never
existed while a real photo was never shown. Files are now numbered by successful-save
order, always contiguous from `shot1.jpg`.

## General

- **"Test capture" fails**: the response reports the real error (camera unreachable,
  wrong credentials) instead of silently claiming success. Check Camera IP/user/password
  in Settings first.
- **Settings tab shows blank fields after switching tabs** (fixed 1.0.2): Settings now
  loads once per session instead of re-fetching (and discarding unsaved edits) on every
  tab switch. Use **Reload from camera** to force a refresh.
- **Scenario list is empty / shows an error**: save Camera IP/user/password first (the
  picker needs those to reach AOA), make sure AXIS Object Analytics has at least one
  scenario configured, then hit **Refresh list**.
- **Stale process after updating the package**: a settings save only sends `SIGINT` to
  the running process — it doesn't guarantee a hung process from a previous version gets
  replaced. If the dashboard behaves like an older version even after uploading a new
  zip, fully **stop** the package and **start** it again, rather than just re-saving
  settings.
