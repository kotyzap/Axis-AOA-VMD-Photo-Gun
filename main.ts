import * as fs from 'fs';
import * as path from 'path';
import { HttpServer } from 'camstreamerlib/HttpServer';
import { VapixEvents } from 'camstreamerlib/VapixEvents';
import { CameraVapix } from 'camstreamerlib/CameraVapix';
import { Client as FtpClient } from 'basic-ftp';

// ─────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────
type Settings = {
    camera_ip: string;
    camera_port: number;
    camera_user: string;
    camera_pass: string;
    camera_tls: boolean;
    aoa_topic_filter: string;
    snapshot_resolution: string;
    capture_view_area: number;
    capture_delay_ms: number;
    burst_count: number;
    burst_interval_ms: number;
    cooldown_ms: number;
    max_stored_bursts: number;
    use_cloud: boolean;
    cloud_url: string;
    device_access_token: string;
    ftp_host: string;
    ftp_port: number;
    ftp_secure: boolean;
    ftp_user: string;
    ftp_pass: string;
    ftp_remote_dir: string;
};

type BurstRecord = {
    id: string;
    timestamp: string;
    reason: string;
    shots: number;
    picked: number | null;
};

const PACKAGE_NAME = process.env.PACKAGE_NAME ?? 'photogun';
const DATA_DIR = process.env.PERSISTENT_DATA_PATH ?? '.';
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const PHOTOS_DIR = path.join(DATA_DIR, 'photos');
const INDEX_PATH = path.join(DATA_DIR, 'bursts.json');
const EVENT_LOG_PATH = path.join(DATA_DIR, 'eventlog.json');

function log(...args: unknown[]) {
    console.log(`[${PACKAGE_NAME}]`, ...args);
}
function logErr(...args: unknown[]) {
    console.error(`[${PACKAGE_NAME}]`, ...args);
}

// Never let one bad async call take the whole process down — a dead process
// is what turns into confusing 500/502/405 responses from CamScripter's proxy
// for every endpoint at once. Log loudly instead so it's visible in the
// CamScripter System Log, and keep serving whatever still works.
process.on('uncaughtException', (err) => {
    logErr('Uncaught exception (process kept alive):', err);
});
process.on('unhandledRejection', (reason) => {
    logErr('Unhandled rejection (process kept alive):', reason);
});

try {
    if (!fs.existsSync(PHOTOS_DIR)) {
        fs.mkdirSync(PHOTOS_DIR, { recursive: true });
    }
} catch (err) {
    logErr('Could not create photos directory (photo storage may not work):', err);
}

// ─────────────────────────────────────────────
// LOAD SETTINGS
// ─────────────────────────────────────────────
let settings: Settings;
try {
    settings = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
    // Defensive defaults for settings saved by an older version of this app
    settings.capture_delay_ms ??= 0;
    settings.max_stored_bursts ??= 200;
    settings.cooldown_ms ??= 5000;
    settings.burst_interval_ms ??= 300;
    settings.burst_count ??= 3;
    settings.snapshot_resolution ??= '1920x1080';
    settings.capture_view_area ??= 1;
    settings.ftp_host ??= '';
    settings.ftp_port ??= 21;
    settings.ftp_secure ??= false;
    settings.ftp_user ??= '';
    settings.ftp_pass ??= '';
    settings.ftp_remote_dir ??= '';
    log('Settings loaded OK');
} catch (err) {
    logErr('Failed to load settings:', err);
    process.exit(1);
}

// ─────────────────────────────────────────────
// BURST INDEX (persisted list of bursts)
// ─────────────────────────────────────────────
function loadIndex(): BurstRecord[] {
    try {
        return JSON.parse(fs.readFileSync(INDEX_PATH, 'utf-8'));
    } catch {
        return [];
    }
}
function saveIndex() {
    fs.writeFileSync(INDEX_PATH, JSON.stringify(burstIndex, null, 2));
}

let burstIndex: BurstRecord[] = loadIndex();

// ─────────────────────────────────────────────
// VAPIX CLIENT (used for snapshot capture)
// ─────────────────────────────────────────────
let vapix: CameraVapix;
try {
    vapix = new CameraVapix({
        ip: settings.camera_ip,
        port: settings.camera_port,
        user: settings.camera_user,
        pass: settings.camera_pass,
        tls: settings.camera_tls,
    });
    log('CameraVapix client created');
} catch (err) {
    logErr('Failed to create CameraVapix client (snapshots/scenarios will fail, dashboard still works):', err);
    // @ts-expect-error — left undefined on purpose; every call site already
    // wraps vapix.* calls in try/catch, so this degrades instead of crashing.
    vapix = undefined;
}

// ── Camera reachability check ──
// An independent, plain-HTTP health signal for the dashboard's Live Log
// panel, deliberately using the same mechanism already proven reliable by
// scenario/view-area lookups and snapshot capture (a VAPIX param fetch) —
// NOT the event WebSocket below, so this stays accurate even while that
// WebSocket is down. That's the whole point: telling "the camera itself is
// fine, only this one optional listener is having trouble" apart from "the
// camera is genuinely unreachable" was previously impossible from the
// dashboard alone, which read as a false alarm once the Action Rule trigger
// path (also plain HTTP) was clearly working.
let cameraReachable: boolean | null = null;
let lastCameraCheckAt: string | null = null;
async function checkCameraReachable() {
    try {
        await vapix.getParameterGroup('Brand');
        cameraReachable = true;
    } catch {
        cameraReachable = false;
    }
    lastCameraCheckAt = new Date().toISOString();
}
if (vapix) {
    checkCameraReachable();
    setInterval(checkCameraReachable, 20000);
}

async function captureBurst(reason: string): Promise<void> {
    if (settings.capture_delay_ms > 0) {
        log(`Waiting capture_delay_ms=${settings.capture_delay_ms} before burst (trigger: ${reason})`);
        await new Promise((r) => setTimeout(r, settings.capture_delay_ms));
    }

    const id = new Date().toISOString().replace(/[:.]/g, '-');
    const burstDir = path.join(PHOTOS_DIR, id);
    fs.mkdirSync(burstDir, { recursive: true });
    log(`Capturing burst ${id} (trigger: ${reason})`);

    // Files are named by how many shots have *succeeded so far* (1, 2, 3, ...),
    // not by the attempt/loop index — otherwise a failed attempt in the middle
    // of a burst (e.g. attempt 1 fails, attempts 2 and 3 succeed) leaves a gap
    // (no shot1.jpg) while the burst record still reports shots: 2, and the
    // dashboard — which renders shot1.jpg..shotN.jpg based on that count —
    // ends up requesting a file that was never written while a real captured
    // file (shot3.jpg) is never shown at all.
    let savedShots = 0;
    for (let i = 0; i < settings.burst_count; i++) {
        try {
            const res = await vapix.vapixGet(
                `/axis-cgi/jpg/image.cgi?resolution=${encodeURIComponent(settings.snapshot_resolution)}` +
                    `&camera=${encodeURIComponent(String(settings.capture_view_area))}`
            );
            // vapixGet() (unlike camstreamerlib's own getCameraImage()) doesn't
            // check res.ok or validate the body — a slow/degraded camera can
            // return 200 OK with a truncated, empty, or non-JPEG body (an error
            // page, a partial write cut short) instead of throwing, which used
            // to count as a "successful" shot: written to disk, savedShots
            // incremented, burst.shots reported correctly... but the resulting
			// file is not a real image, so the dashboard just shows a blank
            // thumbnail with nothing indicating why. Reported in the field
            // alongside other camera-under-load symptoms (event WS instability,
            // snapshot timeouts). Validate before accepting it as a real shot.
            if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
            }
            const buf = Buffer.from(await res.arrayBuffer());
            const looksLikeJpeg = buf.length > 256 && buf[0] === 0xff && buf[1] === 0xd8;
            if (!looksLikeJpeg) {
                throw new Error(`Response wasn't a valid JPEG (${buf.length} bytes)`);
            }
            savedShots++;
            fs.writeFileSync(path.join(burstDir, `shot${savedShots}.jpg`), buf);
        } catch (err) {
            logErr(`Snapshot ${i + 1}/${settings.burst_count} failed:`, err);
        }
        if (i < settings.burst_count - 1) {
            await new Promise((r) => setTimeout(r, settings.burst_interval_ms));
        }
    }

    if (savedShots === 0) {
        // Nothing captured (camera unreachable / bad credentials) — don't pollute
        // the gallery, and surface this as a real failure to callers (e.g. so the
        // "Test capture" button reports an accurate error instead of a false ok:true).
        fs.rmSync(burstDir, { recursive: true, force: true });
        logErr(`Burst ${id} discarded — no shots captured`);
        // This is the specific gap that made "the trigger fired but no burst
        // ever shows up on the Dashboard" hard to diagnose from the Live Log
        // alone: the "triggered" entry is pushed the moment a capture is
        // *decided*, before any snapshot has actually been taken, so it says
        // nothing about whether captureBurst() went on to actually succeed.
        // All snapshot attempts timing out (e.g. camera under load — this has
        // happened in the field alongside the VAPIX event WebSocket issues)
        // silently discards the whole burst with only a System Log line to
        // show for it. Surface that outcome in the Live Log too.
        pushEventLog({ kind: 'event', topic: reason, active: true, matched: true, action: 'capture-failed' });
        throw new Error('No snapshots could be captured — check camera IP/user/password in Settings');
    }

    burstIndex.unshift({
        id,
        timestamp: new Date().toISOString(),
        reason,
        shots: savedShots,
        picked: null,
    });

    // Prune oldest bursts beyond the configured limit (keeps SD card usage bounded)
    while (burstIndex.length > settings.max_stored_bursts) {
        const old = burstIndex.pop();
        if (old) {
            fs.rmSync(path.join(PHOTOS_DIR, old.id), { recursive: true, force: true });
        }
    }
    saveIndex();
    log(`Burst ${id} saved (${savedShots} shot(s))`);
    pushEventLog({ kind: 'event', topic: reason, active: true, matched: true, action: 'captured', shots: savedShots });
}

// Shared between the HTTP routes (test_capture.cgi) and the line-crossing
// listener further below — declared here so both sections can reference them
// regardless of which is defined first in the file.
let lastTriggerAt = 0;
let capturing = false;

// ─────────────────────────────────────────────
// HTTP SERVER — dashboard API
// ─────────────────────────────────────────────
// Deliberately set up BEFORE the VAPIX event connection below. If the camera
// is unreachable, has bad credentials, or the event stream errors out, the
// dashboard and its API must keep working regardless — only the automatic
// line-crossing trigger depends on that connection.
const httpServer = new HttpServer();
log('HTTP server constructed');

function sendJson(res: import('http').ServerResponse, obj: unknown, status = 200) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(obj));
}

function readBody(req: import('http').IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
        req.on('end', () => resolve(body));
        req.on('error', reject);
    });
}

// Wrap onRequest so every route accepts CORS preflight (OPTIONS) and allows
// cross-origin access. Not strictly needed when the dashboard is served from
// the camera's own /local/camscripter/proxy/... path (same-origin), but it
// makes the API robust to being embedded/proxied from elsewhere, and an
// unhandled OPTIONS request would otherwise be rejected with 405 by our own
// method checks below.
function route(path: string, handler: (req: import('http').IncomingMessage, res: import('http').ServerResponse) => void) {
    httpServer.onRequest(path, (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        if (req.method === 'OPTIONS') {
            res.statusCode = 204;
            res.end();
            return;
        }
        handler(req, res);
    });
}

// Report the running package version, read straight from manifest.json (the
// same file CamScripter itself reads package_version from when installing),
// so the dashboard header always reflects whatever's actually installed
// without needing a second place to remember to bump.
route('/version.cgi', (req, res) => {
    if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
    }
    try {
        const manifestPath = path.join(__dirname, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
        sendJson(res, { version: manifest.package_version ?? null });
    } catch (err) {
        sendJson(res, { version: null, error: String(err) });
    }
});

// List all bursts for the dashboard
route('/bursts.cgi', (req, res) => {
    if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
    }
    sendJson(res, { bursts: burstIndex });
});

// Rolling feed of recent trigger-listener activity for the dashboard's "Live
// Log" panel — lets the operator see, in near-real-time, whether AOA/VMD
// events are arriving at all, whether they match the configured topic
// filter, and whether each one actually fired a burst (or was skipped, and
// why) — without needing to go dig through CamScripter's System Log. Also
// reports the event WebSocket's current up/down state (see the VapixEvents
// setup further down) so a dead connection is obvious at a glance instead of
// looking like "nothing has crossed the line yet".
route('/eventlog.cgi', (req, res) => {
    if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
    }
    sendJson(res, {
        entries: eventLog,
        connected: eventsUp,
        cameraReachable,
        lastCameraCheckAt,
    });
});

// List AOA scenarios configured on the camera, so Settings can offer a
// friendly picker instead of requiring the user to type the raw topic path.
route('/scenarios.cgi', (req, res) => {
    if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
    }
    (async () => {
        try {
            const body = JSON.stringify({
                apiVersion: '1.2',
                context: 'photogun',
                method: 'getConfiguration',
            });
            const result = await vapix.vapixPost('/local/objectanalytics/control.cgi', body, 'application/json');
            const json = (await result.json()) as {
                data?: { scenarios?: { id: number; name?: string; type?: string }[] };
                error?: { message?: string };
            };
            if (json?.error) {
                sendJson(res, { scenarios: [], error: json.error.message ?? 'AOA returned an error' });
                return;
            }
            const scenarios = (json?.data?.scenarios ?? []).map((s) => ({
                id: s.id,
                name: s.name && s.name.length > 0 ? s.name : `Scenario ${s.id}`,
                type: s.type ?? '',
            }));
            sendJson(res, { scenarios });
        } catch (err) {
            // Camera unreachable, AOA not installed, or bad credentials — report
            // gracefully so the Settings UI can show a helpful message.
            sendJson(res, { scenarios: [], error: String(err) });
        }
    })();
});

// List AXIS Video Motion Detection 4 profiles configured on the camera, so
// Settings can offer VMD as an alternative/additional trigger source to AOA
// line-crossing — useful when AOA's object classification misses small or
// distant objects that plain motion detection in a specific window would
// still catch. VMD4's event topic is
// tnsaxis:CameraApplicationPlatform/VMD/Camera<camera>Profile<uid>, with the
// same active/inactive data shape as AOA scenarios, so no changes are needed
// to the trigger-matching logic below — only to which topics get subscribed.
route('/vmdprofiles.cgi', (req, res) => {
    if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
    }
    (async () => {
        try {
            const body = JSON.stringify({
                apiVersion: '1.3',
                context: 'photogun',
                method: 'getConfiguration',
            });
            const result = await vapix.vapixPost('/local/vmd/control.cgi', body, 'application/json');
            const json = (await result.json()) as {
                data?: { profiles?: { uid: number; camera: number; name?: string }[] };
                error?: { message?: string };
            };
            if (json?.error) {
                sendJson(res, { profiles: [], error: json.error.message ?? 'VMD returned an error' });
                return;
            }
            const profiles = (json?.data?.profiles ?? []).map((p) => ({
                uid: p.uid,
                camera: p.camera,
                name: p.name && p.name.length > 0 ? p.name : `Profile ${p.uid}`,
                topic: `Camera${p.camera}Profile${p.uid}`,
            }));
            sendJson(res, { profiles });
        } catch (err) {
            // Camera unreachable, VMD not started, or bad credentials — report
            // gracefully so the Settings UI can show a helpful message.
            sendJson(res, { profiles: [], error: String(err) });
        }
    })();
});

// List the camera's configured View Areas (the virtual channels seen in the
// camera UI under Apps/System > View areas), so Settings can offer a picker
// for which one snapshots should be taken from instead of always using the
// default view. Uses the legacy param.cgi parameter group (`Image.I<N>`)
// rather than the newer View Area API's geometry-configuration endpoint,
// because `Image.I<N>` maps directly and simply to the `camera=<N+1>` URL
// option used by jpg/image.cgi (I0 -> camera=1, I1 -> camera=2, ...) — the
// same numbering already used for capture and matching the "Device1" in AOA
// scenario topics.
route('/viewareas.cgi', (req, res) => {
    if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
    }
    (async () => {
        try {
            const params = await vapix.getParameterGroup('Image');
            const areas: { channel: number; name: string }[] = [];
            for (let i = 0; i < 32; i++) {
                const base = `root.Image.I${i}`;
                if (!(`${base}.Enabled` in params) && !(`${base}.Name` in params)) {
                    continue;
                }
                if (params[`${base}.Enabled`] === 'no') {
                    continue;
                }
                const name = params[`${base}.Name`] || `View ${i + 1}`;
                areas.push({ channel: i + 1, name });
            }
            sendJson(res, { areas });
        } catch (err) {
            // Camera unreachable or bad credentials — report gracefully so the
            // Settings UI can show a helpful message instead of erroring out.
            sendJson(res, { areas: [], error: String(err) });
        }
    })();
});

// Serve a single shot's JPEG (full resolution; browser scales down for thumbnails)
route('/photo.cgi', (req, res) => {
    const u = new URL(req.url ?? '', 'http://localhost');
    const id = u.searchParams.get('id') ?? '';
    const shot = u.searchParams.get('shot') ?? '1';
    const download = u.searchParams.get('download') === '1';

    const burstDir = path.resolve(path.join(PHOTOS_DIR, id));
    const file = path.resolve(path.join(burstDir, `shot${shot}.jpg`));

    // Guard against path traversal via the id/shot query params
    if (!burstDir.startsWith(path.resolve(PHOTOS_DIR)) || !file.startsWith(burstDir) || !fs.existsSync(file)) {
        res.statusCode = 404;
        res.end('Not found');
        return;
    }

    // Read the whole file and send it with an explicit Content-Length instead
    // of streaming it (which falls back to Transfer-Encoding: chunked). Real
    // hardware testing showed chunked responses through the camera's proxy
    // chain come back as 502 Bad Gateway — a lightweight embedded reverse
    // proxy apparently doesn't handle chunked upstream responses. A single
    // JPEG is small enough that reading it fully into memory first is fine.
    const buf = fs.readFileSync(file);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Length', String(buf.length));
    if (download) {
        res.setHeader('Content-Disposition', `attachment; filename="photogun_${id}_shot${shot}.jpg"`);
    }
    res.end(buf);
});

// Zero-padded local-time formatting for FTP filenames, e.g. "2026-07-15-21-42"
// — matches the operator-facing convention requested for the FTP upload
// naming below, distinct from the ISO-with-colons `id` used for local storage
// (colons aren't safe in most filesystem/FTP-server filename contexts).
function formatBurstStamp(iso: string): string {
    const d = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}-${pad(d.getMinutes())}`;
}

// Uploads every shot in a burst to the configured FTP server as
// "<burst-timestamp>-photo1.jpg", "...-photo2.jpg", etc. A fresh FtpClient is
// created per upload rather than kept open across requests — uploads are
// infrequent (operator-triggered) and this avoids any complexity around a
// stale/dropped FTP connection silently failing later.
async function uploadBurstToFtp(burst: BurstRecord): Promise<string[]> {
    if (!settings.ftp_host) {
        throw new Error('FTP is not configured — set an FTP host in Settings first');
    }
    const client = new FtpClient();
    const uploaded: string[] = [];
    try {
        await client.access({
            host: settings.ftp_host,
            port: settings.ftp_port || 21,
            user: settings.ftp_user || undefined,
            password: settings.ftp_pass || undefined,
            secure: settings.ftp_secure,
        });
        if (settings.ftp_remote_dir) {
            await client.ensureDir(settings.ftp_remote_dir);
        }
        const stamp = formatBurstStamp(burst.timestamp);
        for (let i = 1; i <= burst.shots; i++) {
            const localFile = path.join(PHOTOS_DIR, burst.id, `shot${i}.jpg`);
            if (!fs.existsSync(localFile)) {
                continue;
            }
            const remoteName = `${stamp}-photo${i}.jpg`;
            await client.uploadFrom(localFile, remoteName);
            uploaded.push(remoteName);
        }
    } finally {
        client.close();
    }
    if (uploaded.length === 0) {
        throw new Error('No shots were found to upload for this burst');
    }
    return uploaded;
}

// Upload a burst's shots to FTP, named by the operator-facing convention
// above rather than the internal shot1.jpg/shot2.jpg files (which are
// numbered by successful-save order, not necessarily 1:1 with what's useful
// as a shared filename once it leaves this app).
route('/ftp_upload.cgi', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
        res.statusCode = 405;
        res.end();
        return;
    }
    getRequestParams(req)
        .then(async (params) => {
            const id = String(params.id ?? '');
            const burst = burstIndex.find((b) => b.id === id);
            if (!burst) {
                sendJson(res, { ok: false, error: 'burst not found' }, 404);
                return;
            }
            const uploaded = await uploadBurstToFtp(burst);
            log(`Uploaded burst ${id} to FTP: ${uploaded.join(', ')}`);
            sendJson(res, { ok: true, uploaded });
        })
        .catch((err) => {
            logErr('FTP upload failed:', err);
            sendJson(res, { ok: false, error: String(err) }, 500);
        });
});

// Every other CamStreamer/CamOverlay/CamSwitcher/VAPIX endpoint in this
// ecosystem uses GET with query-string params, even for actions that change
// state (start/stop stream, switch playlist, enable service) — POST is
// reserved for actual file uploads. Real-device testing showed POST to these
// three routes never reaches this process at all (405, with zero trace in
// the System Log), while GET to other routes on the same proxied path works
// fine — consistent with something in the camera's proxy chain not
// forwarding POST bodies/methods correctly. So these accept GET as the
// primary path (reading params from the query string) and still accept POST
// too (reading a JSON body), in case a given deployment proxies it fine.
function getRequestParams(req: import('http').IncomingMessage): Promise<Record<string, string>> {
    if (req.method === 'POST') {
        return readBody(req).then((body) => (body ? JSON.parse(body) : {}));
    }
    const u = new URL(req.url ?? '', 'http://localhost');
    const params: Record<string, string> = {};
    u.searchParams.forEach((value, key) => {
        params[key] = value;
    });
    return Promise.resolve(params);
}

// Mark a shot as the operator's pick
route('/pick.cgi', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
        res.statusCode = 405;
        res.end();
        return;
    }
    getRequestParams(req)
        .then((params) => {
            const id = String(params.id ?? '');
            const shotRaw = params.shot;
            const shot = shotRaw === undefined || shotRaw === null || shotRaw === '' ? null : Number(shotRaw);
            const rec = burstIndex.find((b) => b.id === id);
            if (!rec) {
                sendJson(res, { ok: false, error: 'burst not found' }, 404);
                return;
            }
            rec.picked = shot;
            saveIndex();
            sendJson(res, { ok: true });
        })
        .catch((err) => sendJson(res, { ok: false, error: String(err) }, 400));
});

// Delete a burst entirely (all 3 shots)
route('/delete.cgi', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
        res.statusCode = 405;
        res.end();
        return;
    }
    getRequestParams(req)
        .then((params) => {
            const id = String(params.id ?? '');
            burstIndex = burstIndex.filter((b) => b.id !== id);
            saveIndex();
            fs.rmSync(path.join(PHOTOS_DIR, id), { recursive: true, force: true });
            sendJson(res, { ok: true });
        })
        .catch((err) => sendJson(res, { ok: false, error: String(err) }, 400));
});

// Manual trigger, useful to test the burst/dashboard without waiting for a plane
route('/test_capture.cgi', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
        res.statusCode = 405;
        res.end();
        return;
    }
    if (capturing) {
        sendJson(res, { ok: false, error: 'a burst is already in progress' }, 409);
        return;
    }
    capturing = true;
    captureBurst('manual test')
        .then(() => sendJson(res, { ok: true }))
        .catch((err) => sendJson(res, { ok: false, error: String(err) }, 500))
        .finally(() => {
            capturing = false;
        });
});

// Alternative trigger path for when the VAPIX event WebSocket
// (/vapix/ws-data-stream, used by the AOA/VMD listener further below) is
// unreliable on a given camera — seen in the field as a persistent
// `VapixEvents error: Status code: 500` on the WebSocket *handshake itself*,
// independent of topic filters and unrelated to plain HTTP calls (which,
// notably, keep working fine throughout — scenario/view-area lookups,
// snapshot capture, "Test capture" all use ordinary HTTP, not this
// WebSocket). Rather than depending on that connection at all, configure an
// AXIS Action Rule (Events -> Rules) with this scenario as the condition and
// an HTTP notification action hitting this endpoint as the response — the
// camera's own rule engine makes a plain outbound HTTP call, same mechanism
// as everything else that's been reliable. See README for the exact Action
// Rule setup steps. Accepts GET as the primary path for the same proxy-chain
// reason as test_capture.cgi/pick.cgi/delete.cgi above (POST doesn't reach
// this process through CamScripter's proxy on real hardware), but accepts
// POST too. Respects the same cooldown/capturing guard as the WebSocket
// listener so an Action Rule configured on a "while true" style condition
// (or one that stays active) can't spawn overlapping bursts.
route('/trigger.cgi', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
        res.statusCode = 405;
        res.end();
        return;
    }
    // Logged unconditionally (unlike the WebSocket listener's per-event
    // lines, which only exist once a matching topic arrives) so that if an
    // Action Rule is configured but nothing seems to happen, the System Log
    // itself proves whether the camera ever actually called this endpoint at
    // all — the alternative is silently wondering whether the Action Rule is
    // misconfigured or this app just isn't reacting to it.
    log('trigger.cgi hit (Action Rule)');
    const now = Date.now();
    if (capturing || now - lastTriggerAt < settings.cooldown_ms) {
        pushEventLog({ kind: 'event', topic: 'action-rule', active: true, matched: true, action: 'ignored-cooldown' });
        sendJson(res, { ok: false, error: 'still in cooldown / a burst is already in progress' }, 409);
        return;
    }
    lastTriggerAt = now;
    capturing = true;
    pushEventLog({ kind: 'event', topic: 'action-rule', active: true, matched: true, action: 'triggered' });
    captureBurst('action-rule')
        .then(() => sendJson(res, { ok: true }))
        .catch((err) => sendJson(res, { ok: false, error: String(err) }, 500))
        .finally(() => {
            capturing = false;
        });
});

log(`HTTP server listening on port ${process.env.HTTP_PORT}`);

// ─────────────────────────────────────────────
// TRIGGER EVENT LISTENER (AXIS Object Analytics + Video Motion Detection)
// ─────────────────────────────────────────────
// AOA scenario events are stateful and arrive on the VAPIX WebSocket event
// stream (/vapix/ws-data-stream?sources=events) on a topic that typically
// looks like:
//   tnsaxis:CameraApplicationPlatform/ObjectAnalytics/Device1Scenario1
// with the message's data.active flipping true -> false as the scenario
// alarms. Older "Cross Line Detection" style setups instead surface under
// onvif:RuleEngine/... — we subscribe broadly to both branches server-side,
// then apply the user's substring filter locally so it's easy to tune
// without needing to know the exact topic path up front.
//
// AXIS Video Motion Detection 4 is subscribed to the same way, as an
// additional/alternative trigger source for cases where AOA's object
// classification misses something (e.g. small or distant objects) that
// plain motion detection in a configured area would still catch. VMD4's
// event topic is tnsaxis:CameraApplicationPlatform/VMD/Camera<N>Profile<M>,
// with the same active/inactive data shape as AOA — so it reuses the exact
// same rising-edge trigger logic below, just a different subscribed prefix.
//
// NOTE ON camstreamerlib's VapixEvents: it builds the server-side
// subscription filter from whatever event names you've registered via
// .on() *before* calling .connect() (it reads this.eventNames() at that
// point). But it re-emits incoming messages using the *exact* topic
// string reported by the camera, so a listener registered under a
// wildcard pattern like ".../ObjectAnalytics//." would never itself be
// invoked for a concrete topic like ".../ObjectAnalytics/Device1Scenario1".
// We work around this by registering no-op listeners under the wildcard
// patterns (purely so they show up in eventNames() and get sent to the
// camera as the subscription filter), and using onAny() — which always
// fires regardless of the exact topic name — to actually receive and
// filter events.
//
// This whole section runs AFTER the HTTP server above is already listening,
// and every step is wrapped so a camera-side problem here (bad credentials,
// unreachable camera, event-stream errors) can never take down the dashboard.
const AOA_SUBSCRIBE_TOPICS = [
    'tnsaxis:CameraApplicationPlatform/ObjectAnalytics//.',
    'onvif:RuleEngine//.',
    'tnsaxis:CameraApplicationPlatform/VMD//.',
];

// Plain substring matching would let a filter like "Device1Scenario1" wrongly
// match "Device1Scenario10" too. Guard against that specific digit-run collision
// while keeping simple substring semantics for everything else.
function topicMatchesFilter(topic: string, filter: string): boolean {
    if (!filter) {
        return true;
    }
    const idx = topic.indexOf(filter);
    if (idx === -1) {
        return false;
    }
    const filterEndsInDigit = /\d$/.test(filter);
    const nextChar = topic[idx + filter.length];
    if (filterEndsInDigit && nextChar !== undefined && /\d/.test(nextChar)) {
        return false;
    }
    return true;
}

const topicActiveState = new Map<string, boolean>();
const seenTopics = new Set<string>();

// Surfaces the overall health of the automatic-trigger connection in the
// System Log without requiring a human to eyeball a wall of individual
// "Status code: 500" lines and work out whether it ever recovered.
// camstreamerlib's WsClient retries the WebSocket handshake forever on its
// own (every 10s) whenever the camera rejects it — correct resilience
// behavior — but if the camera-side event stream stays unhealthy for an
// extended period, every retry gets the same rejection and automatic
// AOA/VMD triggering silently never fires, while manual "Test capture" (a
// plain HTTP call, unrelated to this WebSocket) keeps working fine. That
// combination is easy to misread as "the trigger logic is broken" when it's
// really "the event connection itself never came back up". A field report
// showed this exact error recurring continuously for 90+ minutes across
// several app restarts with automatic triggering never firing once.
let eventsUp = false;
let downSince: number | null = Date.now();
let lastDownWarningAt = 0;
const DOWN_WARNING_INTERVAL_MS = 2 * 60 * 1000;

// ── Live Log ──
// In-memory-only (deliberately not persisted — this is a live diagnostic
// feed, not a record that needs to survive a restart) rolling buffer backing
// the dashboard's "Live Log" panel via /eventlog.cgi above.
type EventLogEntry = {
    timestamp: string;
    kind: 'event' | 'connection';
    topic?: string;
    active?: boolean;
    matched?: boolean;
    action?: 'triggered' | 'ignored-cooldown' | 'ignored-no-match' | 'no-change' | 'captured' | 'capture-failed';
    shots?: number;
    message?: string;
};
const EVENT_LOG_MAX = 200;
// Persisted to disk (unlike a purely in-memory buffer) because every
// settings save restarts this process, and that used to silently wipe the
// Live Log while burstIndex/bursts.json — a completely separate file —
// stayed intact. That mismatch is exactly what produced a real field report:
// a burst clearly visible on the Dashboard with the Live Log showing "No
// activity yet", which reads as a contradiction even though it just meant
// the burst predated the current process's restart.
function loadEventLogFromDisk(): EventLogEntry[] {
    try {
        return JSON.parse(fs.readFileSync(EVENT_LOG_PATH, 'utf-8'));
    } catch {
        return [];
    }
}
const eventLog: EventLogEntry[] = loadEventLogFromDisk();
function pushEventLog(entry: Omit<EventLogEntry, 'timestamp'>) {
    eventLog.unshift({ timestamp: new Date().toISOString(), ...entry });
    if (eventLog.length > EVENT_LOG_MAX) {
        eventLog.length = EVENT_LOG_MAX;
    }
    try {
        fs.writeFileSync(EVENT_LOG_PATH, JSON.stringify(eventLog));
    } catch (err) {
        logErr('Failed to persist event log:', err);
    }
}
// A visible marker for exactly where "before" and "after" this restart meet,
// so even without the fix above being the full story, it's never ambiguous
// whether older-looking entries predate the current process.
pushEventLog({ kind: 'connection', message: 'App started/restarted' });

type VapixNotification = {
    apiVersion?: string;
    method?: string;
    params?: {
        notification?: {
            timestamp?: number;
            topic?: string;
            message?: {
                source?: Record<string, string>;
                key?: Record<string, string>;
                data?: Record<string, string>;
            };
        };
    };
};

let vapixEvents: VapixEvents | undefined;
try {
    vapixEvents = new VapixEvents({
        ip: settings.camera_ip,
        port: settings.camera_port,
        user: settings.camera_user,
        pass: settings.camera_pass,
        tls: settings.camera_tls,
    });
    log('VapixEvents client created');

    // Seed eventNames() so camstreamerlib sends these as the server-side topicFilter
    for (const t of AOA_SUBSCRIBE_TOPICS) {
        vapixEvents.on(t, () => {
            // Intentionally empty — real handling happens in onAny() below.
        });
    }

    vapixEvents.onAny((eventName: string | string[], payload: unknown) => {
        if (eventName === 'open' || eventName === 'close' || eventName === 'error') {
            return;
        }
        const topic = typeof eventName === 'string' ? eventName : eventName.join('/');
        const msg = payload as VapixNotification;
        const data = msg?.params?.notification?.message?.data ?? {};

        if (!seenTopics.has(topic)) {
            seenTopics.add(topic);
            log(`New event topic observed: ${topic} — data keys: ${Object.keys(data).join(', ')}`);
        }

        const activeRaw = data['active'] ?? data['state'];
        const active = activeRaw === '1' || (activeRaw as unknown) === true || (activeRaw as unknown) === 1;

        if (!topicMatchesFilter(topic, settings.aoa_topic_filter)) {
            // Still recorded in the Live Log (as "not matched") — this is what
            // makes it possible to tell "the event stream is alive and camera
            // events are arriving, they just don't match the configured filter"
            // apart from "nothing is arriving at all", without cross-referencing
            // the System Log.
            pushEventLog({ kind: 'event', topic, active, matched: false, action: 'ignored-no-match' });
            return;
        }

        const wasActive = topicActiveState.get(topic) ?? false;
        if (active && !wasActive) {
            const now = Date.now();
            if (!capturing && now - lastTriggerAt >= settings.cooldown_ms) {
                lastTriggerAt = now;
                capturing = true;
                pushEventLog({ kind: 'event', topic, active, matched: true, action: 'triggered' });
                captureBurst(topic)
                    .catch((err) => logErr('captureBurst error:', err))
                    .finally(() => {
                        capturing = false;
                    });
            } else {
                log(`Trigger on ${topic} ignored (still in cooldown / burst in progress)`);
                pushEventLog({ kind: 'event', topic, active, matched: true, action: 'ignored-cooldown' });
            }
        } else {
            // A matched topic with no rising edge — e.g. the active:false reset
            // half of the pair, or a repeat notification of the same state.
            // Still shown in the Live Log so the operator can see the scenario
            // is being received correctly in between actual triggers.
            pushEventLog({ kind: 'event', topic, active, matched: true, action: 'no-change' });
        }
        topicActiveState.set(topic, active);
    });

    vapixEvents.on('open', () => {
        const wasDown = !eventsUp;
        if (wasDown && downSince !== null) {
            const downForSec = Math.round((Date.now() - downSince) / 1000);
            log(`VapixEvents connected (was down for ~${downForSec}s) — automatic AOA/VMD triggering is active`);
            if (downForSec > 5) {
                // Only worth a Live Log line if it was down long enough to
                // matter — otherwise every restart would log a "reconnected"
                // blip for a connection that was barely ever down.
                pushEventLog({ kind: 'connection', message: `Event stream connected (was down ~${downForSec}s)` });
            }
        } else if (wasDown) {
            log('VapixEvents connected — automatic AOA/VMD triggering is active');
        }
        eventsUp = true;
        downSince = null;
    });

    vapixEvents.on('error', (err: unknown) => {
        logErr('VapixEvents error:', err);
        const wasUp = eventsUp;
        eventsUp = false;
        if (downSince === null) {
            downSince = Date.now();
        }
        if (wasUp) {
            pushEventLog({ kind: 'connection', message: `Event stream disconnected (${String(err)})` });
        }
        const now = Date.now();
        if (
            downSince !== null &&
            now - downSince >= DOWN_WARNING_INTERVAL_MS &&
            now - lastDownWarningAt >= DOWN_WARNING_INTERVAL_MS
        ) {
            lastDownWarningAt = now;
            const downForMin = Math.round((now - downSince) / 60000);
            logErr(
                `VapixEvents has been unable to connect for ~${downForMin} min — automatic AOA/VMD ` +
                    `triggering has NOT fired during this whole time (dashboard and manual "Test capture" ` +
                    `are unaffected, they don't use this connection). The repeated "Status code" errors ` +
                    `above are the camera's own VAPIX event WebSocket handshake failing before this app's ` +
                    `topic filter is ever applied — this points at the camera's event subsystem, not the ` +
                    `trigger logic here. Try rebooting the camera if this doesn't clear on its own.`
            );
        }
    });
    vapixEvents.connect();
    log(
        `Subscribed to ${AOA_SUBSCRIBE_TOPICS.join(', ')} on ${settings.camera_ip}; ` +
            `reacting to topics containing "${settings.aoa_topic_filter || '(any)'}"`
    );
} catch (err) {
    logErr('Failed to set up VapixEvents (line-crossing trigger disabled, dashboard still works):', err);
}

// ─────────────────────────────────────────────
// GRACEFUL SHUTDOWN (SIGINT = settings changed / package restart)
// ─────────────────────────────────────────────
process.on('SIGINT', () => {
    log('SIGINT received — shutting down for reload');
    try {
        vapixEvents?.disconnect();
    } catch {
        // ignore
    }
    // vapixEvents.disconnect() only *initiates* the WebSocket close handshake —
    // the underlying `ws` library writes the close frame asynchronously, and
    // camstreamerlib's own 'close' event fires immediately regardless of
    // whether that write has actually reached the socket yet. Calling
    // process.exit() in the very same tick as disconnect() (the previous
    // behavior) kills the event loop before that frame is flushed, which can
    // leave a half-closed connection lingering on the camera's side. Every
    // settings save restarts this process via SIGINT, so on a camera being
    // reconfigured repeatedly (e.g. while tuning AOA/VMD trigger settings)
    // these could accumulate. A short, bounded delay gives the flush a
    // chance to complete without risking CamScripter's own force-kill
    // timeout, which triggers only after a much longer hang.
    setTimeout(() => process.exit(0), 250);
});
