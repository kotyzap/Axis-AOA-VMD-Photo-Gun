# AOA Photo Gun

### Turn AXIS AOA Line Crossing into a Photo Studio.

Your AXIS camera already knows when something crosses the line you drew in Object
Analytics. AOA Photo Gun is the missing piece: the moment that happens, it fires a
full-resolution burst, gives you a dashboard to pick the sharpest frame, and gets the
photo wherever it needs to go — all running on the camera itself, no cloud subscription,
no extra server.

---

## See it running

![AOA Photo Gun dashboard showing a real 3-shot burst of a wakeboarder catching air, captured automatically off an AXIS Object Analytics line-crossing alarm](docs/img/aoa-photo-gun-dashboard-wakeboard-burst-capture.png)

*A real burst, picked automatically off a real line-crossing alarm — not a mockup.*

<table>
<tr>
<td width="50%">

![Live Log panel, color-coded per event: green for a match that triggered a burst, amber for a match ignored during cooldown, gray for a non-match](docs/img/aoa-photo-gun-live-log-event-diagnostics.png)
*Live Log — every event, and why it did or didn't fire.*

</td>
<td width="50%">

![Trigger source dropdown listing real AXIS Object Analytics scenarios and Video Motion Detection profiles fetched live from the camera](docs/img/aoa-photo-gun-trigger-source-scenario-picker.png)
*Pick your scenario by name — fetched straight from the camera.*

</td>
</tr>
</table>

## The problem

AXIS Object Analytics is very good at knowing *that* something crossed a line. It is not
in the business of taking a great photo of it. By the time you've opened the camera's
live view, whatever crossed the line is gone — and if you were trying to catch it on
camera, digging through hours of recorded video afterward to find the one usable frame
is not anyone's idea of a good time.

## The idea

Point an AOA line-crossing scenario (or a Video Motion Detection profile) at whatever
you want to catch — a runway approach, a driveway, a doorway, a wildlife trail, a loading
dock — and let the camera do the rest. AOA Photo Gun watches for the alarm and grabs a
tuned burst of full-resolution stills right as it happens, then gets out of your way
until the next one.

## What you get

**A burst, not a guess.** Configurable shot count, spacing, and an optional delay before
the first shot, so you can tune the capture to how fast your subject actually moves
through frame instead of hoping one frame lands right.

**A dashboard built for deciding, not just browsing.** Every burst shows up newest-first
with a one-click pick, a full-screen single-shot preview for when the inline thumbnail
isn't enough to tell frames apart, and multi-select bulk download when you need more
than one.

**Two ways to trigger, so one bad connection doesn't cost you the shot.** The primary
path listens to the camera's live event stream directly. A secondary path — an AXIS
Action Rule calling a plain HTTP endpoint — works independently, so a flaky event
connection on a given unit or firmware doesn't mean losing automatic capture entirely.

**Live, honest diagnostics.** A running log shows every event as it arrives, whether it
matched your filter, and whether it actually produced a burst or was skipped — and why.
Separate status indicators for "is the camera reachable" and "is the live event listener
connected" mean you're never left guessing which part of the system to blame.

**Get the photo out, automatically.** Configure FTP once, and every burst can push
straight to your server with a clean, timestamped filename — no manual download step
standing between the capture and wherever it needs to live.

**Runs where the camera runs.** Built as a CamScripter microapp: no separate box, no
ongoing cloud cost, no footage leaving your network unless you tell it to. Optional
CamStreamer Cloud support if you do want remote access to the dashboard.

## Who it's for

- **Hobbyists** who just want the camera to catch the thing crossing the line — planes,
  trains, the neighbor's cat, whatever line you drew — without babysitting a live view.
- **Integrators and installers** who need a reliable, self-hosted capture pipeline built
  on standard VAPIX/AOA primitives, with the kind of field-tested resilience (dual
  trigger paths, response validation, restart-safe state) that real deployments demand.
- **Anyone who's ever missed the shot** because by the time they noticed the alert, the
  moment was already gone.

## Under the hood, briefly

TypeScript, running directly on the AXIS camera via CamScripter. No database — bursts,
settings, and diagnostics are plain JSON on disk, so everything survives a reboot. Open
source, MIT-licensed, and built the way real hardware demands: every fix in its history
came from an actual field report, not a hypothetical.

---

**Get started:** see the [README](README.md) for setup, or the
[configuration guide](docs/CONFIGURATION.md) for the full walkthrough.
