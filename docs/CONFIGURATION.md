# Configuration guide

## 1. Configure the trigger on the camera

1. Open the camera's web UI → **Apps** → make sure **AXIS Object Analytics** is running.
2. Open AXIS Object Analytics → **New scenario** → **Line crossing**.
3. Draw the line across the area you care about, set a direction filter if you only
   want one-way crossings, and set the object type filter (e.g. "Vehicle", "Human", or
   "Any" — test with a real crossing and adjust if it's unreliable for your subject).
4. Name it and save. Note the scenario number — it maps to the VAPIX event topic
   `tnsaxis:CameraApplicationPlatform/ObjectAnalytics/Device1Scenario<N>`. You don't need
   to configure an Action Rule for the default setup — the app listens to the raw event
   itself (see the Action Rule section below for an alternative/fallback path).

### Optional: AXIS Video Motion Detection (VMD) as an additional/alternative trigger

If AOA's object classification is missing detections (e.g. subjects too small/distant to
classify reliably), you can trigger off plain motion in a configured area instead of, or
in addition to, an AOA scenario:

1. Open the camera's web UI → **Apps** → make sure **AXIS Video Motion Detection** is
   running (preinstalled on AXIS OS 6.50+, just needs starting).
2. Configure a profile with its include area drawn over your zone of interest, and tune
   the ignore filters (short-lived object filter, etc.) to cut down on false triggers.
3. In this app's Settings → **Trigger source**, hit **Refresh list** and pick the VMD
   profile by name — it shows up alongside your AOA scenarios in the same dropdown.

Both AOA and VMD use the same stateful active/inactive event shape, so they share the
same trigger logic — you can leave the trigger source on "Any trigger (AOA + VMD)" to
react to whichever fires first.

### Optional: Action Rule trigger (bypasses the VAPIX event WebSocket entirely)

The app normally listens for AOA/VMD alarms over a long-lived VAPIX event WebSocket
(`/vapix/ws-data-stream`). On some units/firmware states that connection's handshake
gets rejected by the camera (see `TROUBLESHOOTING.md`) while every *plain HTTP* call to
the camera keeps working fine. If you're seeing that, have the camera call this app
directly instead, over plain HTTP, whenever your scenario alarms:

1. Camera web UI → **System** → **Events** → **Rules** → **Add a rule**.
2. **Condition**: your AOA scenario or VMD profile alarm — whichever one you'd otherwise
   point the topic filter at in Settings.
3. **Action**: **Send notification through HTTP** (naming varies by firmware version) →
   Method **GET** → URL:
   ```
   http://127.0.0.1/local/camscripter/proxy/photogun/trigger.cgi
   ```
   → **Username**/**Password**: the same camera user/password configured in this app's
   Settings (usually `root`) → Save.
4. Trigger the scenario for real — the Live Log panel should show a
   `topic: action-rule ... MATCHED → burst triggered` line.

This path respects the same cooldown/burst-in-progress guard as the WebSocket listener,
so it's safe to enable both at once — whichever one actually delivers the event fires
the burst, and the other is naturally ignored by the cooldown if it's a moment behind.

## 2. Build the package

```bash
npm install
npm run zip:package
```

Produces `photogun.zip` — TypeScript is compiled and `node_modules` are bundled in,
since the camera has no internet access to `npm install` itself.

## 3. Install on the camera

Requires the **CamScripter** ACAP already installed.

```bash
curl --user root:<password> -F file=@photogun.zip \
     http://<CAMERA_IP>/local/camscripter/package/install.cgi
```

Or upload `photogun.zip` through CamScripter's web UI (**Apps → CamScripter → Install
package**).

## 4. Configure the app

Open `http://<CAMERA_IP>/local/camscripter/package/photogun/index.html` → **Settings**:

- **Camera IP**: `127.0.0.1` if running on the same camera it watches
- **Port**: `80` by default, auto-switches to `443` when you tick TLS
- **Camera user/password**: `root` by default — save this first, since the scenario
  picker needs it to talk to AOA
- **Trigger source**: click **Refresh list** to fetch configured AOA scenarios and VMD
  profiles by name, or leave "Any" to react to all of them
- **Trigger topic filter**: advanced/raw field, filled in automatically by the picker
  above — `ObjectAnalytics` matches any scenario, `Device1Scenario1` matches only
  scenario 1, `VMD` matches any motion profile, etc.
- **View area to capture**: click **Refresh list** to fetch configured View Areas and
  pick which one snapshots are taken from — useful if your zone of interest is only a
  slice of the full sensor
- **Delay before first shot**: wait this long after the trigger fires before capturing
  (e.g. so a moving subject is further into frame)
- **Burst**: shot count / spacing / cooldown — tune to how fast your subject moves
  through frame
- **Snapshot resolution**: `1920x1080` by default
- **FTP upload (optional)**: host/port/user/password/remote directory — each burst gets
  an **Upload to FTP** button once configured, naming files
  `<YYYY-MM-DD-HH-mm>-photo1.jpg` (`-photo2.jpg`, `-photo3.jpg`, ...)
- **CamStreamer cloud (optional)**: paste your `device-connect.net` URL + device access
  token to also reach the dashboard remotely

Saving settings restarts the microapp automatically.

## Using the dashboard

- **Live log**, just below the tabs: recent trigger activity in near-real-time, plus
  separate **camera** (plain HTTP reachability) and **events** (VAPIX WebSocket) status
  pills — these can disagree, and that's useful: camera "ok" + events "down" means only
  the optional live-event listener has a problem, not the camera itself.
- **Dashboard tab**: newest bursts first. Click a thumbnail to pick it (green outline);
  click again to unpick. Each thumbnail also has a select checkbox (independent of the
  pick) for bulk download, and a full-screen preview button.
- **Full-screen preview**: click the expand icon on any thumbnail for a large,
  one-at-a-time view of all shots in that burst, with keyboard/arrow navigation and
  Pick/Download actions.
- **Test capture** button in the header fires a burst on demand, to verify the wiring
  without waiting for a real trigger.
