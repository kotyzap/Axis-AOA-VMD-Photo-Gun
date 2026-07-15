const PACKAGE_NAME = 'photogun';
// CamScripter's settings.cgi requires an explicit action=get/action=set query
// param — omitting it returns "Http API: package settings – no action specified".
const SETTINGS_GET_URL = `/local/camscripter/package/settings.cgi?package_name=${PACKAGE_NAME}&action=get`;
const SETTINGS_SET_URL = `/local/camscripter/package/settings.cgi?package_name=${PACKAGE_NAME}&action=set`;

// Wraps fetch() with a timeout, so a slow/degraded camera (e.g. mid-reboot,
// or with its VAPIX event subsystem in the persistent-500 state we've seen
// in the field) fails fast instead of leaving something on-screen stuck in
// a loading state indefinitely with no way to tell it apart from "still
// working".
function fetchWithTimeout(url, ms = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    return fetch(url, { signal: controller.signal }).finally(() => clearTimeout(timer));
}
function describeFetchError(err) {
    return err && err.name === 'AbortError' ? 'timed out reaching the camera' : String(err);
}

// ── Theme ──────────────────────────────────────────────
function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    document.getElementById('theme-toggle').textContent = theme === 'dark' ? '☀️' : '🌙';
    localStorage.setItem('photogun_theme', theme);
}
(function initTheme() {
    const saved = localStorage.getItem('photogun_theme') || 'light';
    applyTheme(saved);
})();
document.getElementById('theme-toggle').addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    applyTheme(current);
});

// ── Version badge ──────────────────────────────────────
(async function loadVersion() {
    const badge = document.getElementById('version-badge');
    try {
        const res = await fetchWithTimeout('/local/camscripter/proxy/' + PACKAGE_NAME + '/version.cgi');
        const data = await res.json();
        if (data.version) {
            badge.textContent = 'v' + data.version;
        } else {
            badge.remove();
        }
    } catch (err) {
        // Non-essential UI chrome — fail silently rather than show an error
        // banner over something as minor as a missing version number.
        badge.remove();
    }
})();

// ── Tabs ───────────────────────────────────────────────
const tabDashboard = document.getElementById('tab-dashboard');
const tabSettings = document.getElementById('tab-settings');
const viewDashboard = document.getElementById('view-dashboard');
const viewSettings = document.getElementById('view-settings');

let settingsLoadedOnce = false;

function showTab(name) {
    const isDashboard = name === 'dashboard';
    tabDashboard.classList.toggle('active', isDashboard);
    tabSettings.classList.toggle('active', !isDashboard);
    viewDashboard.classList.toggle('hidden', !isDashboard);
    viewSettings.classList.toggle('hidden', isDashboard);
    // Only fetch from the camera the first time the tab is opened — refetching
    // on every switch would silently discard whatever you'd just typed, and
    // would blank the form out entirely if that particular fetch failed.
    if (!isDashboard && !settingsLoadedOnce) {
        settingsLoadedOnce = true;
        loadSettings();
    }
}
tabDashboard.addEventListener('click', () => showTab('dashboard'));
tabSettings.addEventListener('click', () => showTab('settings'));

// ── Live Log ───────────────────────────────────────────
// Shows recent AOA/VMD event-listener activity (received, matched against
// the configured topic filter, triggered/ignored-and-why) plus the event
// WebSocket's connection status, so it's obvious in real time whether a
// scenario alert should be firing a burst — instead of needing to correlate
// the System Log by hand, which is how the intermittent VAPIX-event-stream
// issues in this app's history first got diagnosed. Visible above the tabs
// regardless of which tab is open, since it's just as useful while tuning
// Settings (which scenario actually fires) as while watching the Dashboard.
const liveLogList = document.getElementById('live-log-list');
const liveLogStatus = document.getElementById('live-log-status');
const liveLogToggleBtn = document.getElementById('live-log-toggle');
let liveLogCollapsed = localStorage.getItem('photogun_livelog_collapsed') === '1';

function applyLiveLogCollapsed() {
    liveLogList.classList.toggle('hidden', liveLogCollapsed);
    liveLogToggleBtn.textContent = liveLogCollapsed ? 'Show' : 'Hide';
}
applyLiveLogCollapsed();
liveLogToggleBtn.addEventListener('click', () => {
    liveLogCollapsed = !liveLogCollapsed;
    localStorage.setItem('photogun_livelog_collapsed', liveLogCollapsed ? '1' : '0');
    applyLiveLogCollapsed();
});

function fmtLogTime(iso) {
    return new Date(iso).toLocaleTimeString();
}

function describeEntry(e) {
    if (e.kind === 'connection') {
        // Checked in this order deliberately: "disconnected" contains
        // "connected" as a substring, so a naive /connected/i check alone
        // would misclassify "Event stream disconnected (...)" as good news.
        const msg = e.message || '';
        let extra = '';
        if (/disconnected/i.test(msg)) {
            extra = '';
        } else if (/connected/i.test(msg)) {
            extra = ' conn-good';
        } else if (/started|restarted/i.test(msg)) {
            extra = ' conn-neutral';
        }
        return { text: msg, cls: 'kind-connection' + extra };
    }
    // Trim the topic down to its last couple of path segments (e.g.
    // "ObjectAnalytics/Device1Scenario5") — the full
    // "tnsaxis:CameraApplicationPlatform/ObjectAnalytics/Device1Scenario5"
    // is mostly boilerplate and wraps awkwardly in a narrow log line. The
    // synthetic "action-rule" topic (an AXIS Action Rule hitting
    // /trigger.cgi directly, bypassing the VAPIX event WebSocket entirely)
    // gets its own label instead.
    const shortTopic = e.topic === 'action-rule' ? 'Action Rule' : (e.topic || '').split('/').slice(-2).join('/');
    switch (e.action) {
        case 'triggered':
            return { text: `${shortTopic}  active=${e.active} — MATCHED → burst triggered`, cls: 'action-triggered' };
        case 'ignored-cooldown':
            return {
                text: `${shortTopic}  active=${e.active} — matched, but ignored (cooldown / burst already in progress)`,
                cls: 'action-ignored-cooldown',
            };
        case 'ignored-no-match':
            return {
                text: `${shortTopic}  active=${e.active} — received, but doesn't match the topic filter`,
                cls: 'action-ignored-no-match',
            };
        case 'captured':
            return {
                text: `${shortTopic} — burst captured (${e.shots} shot${e.shots === 1 ? '' : 's'}) ✓`,
                cls: 'action-captured',
            };
        case 'capture-failed':
            return {
                text: `${shortTopic} — triggered, but capture FAILED (no snapshots succeeded — check camera reachability above, or Settings credentials)`,
                cls: 'action-capture-failed',
            };
        case 'no-change':
        default:
            return { text: `${shortTopic}  active=${e.active} — matched (no rising edge)`, cls: 'action-no-change' };
    }
}

const cameraStatusEl = document.getElementById('camera-status');

// Two separate signals, deliberately not merged into one: "camera" reflects
// whether the camera answers plain HTTP/VAPIX calls at all (a cheap param
// fetch, the same mechanism that's kept working throughout this app's
// history even when the event WebSocket hasn't), while "events" reflects
// only that one WebSocket. A camera that's completely fine but has a broken
// event stream should never look "down" overall — that's what caused the
// original confusion this panel exists to resolve.
function renderConnStatus(el, label, state) {
    // state: true = up/reachable, false = down/unreachable, null = not checked yet
    el.textContent = `${label}: ${state === null ? 'checking…' : state ? 'ok' : 'down'}`;
    el.className = 'conn-pill ' + (state === null ? 'conn-unknown' : state ? 'conn-up' : 'conn-down');
}

function renderLiveLog(entries, connected, cameraReachable) {
    renderConnStatus(cameraStatusEl, 'camera', cameraReachable);
    renderConnStatus(liveLogStatus, 'events', connected);
    if (!entries.length) {
        liveLogList.innerHTML = connected
            ? '<div class="live-log-empty">Connected — waiting for an AOA/VMD event…</div>'
            : '<div class="live-log-empty">No activity yet.</div>';
        return;
    }
    liveLogList.innerHTML = entries
        .map((e) => {
            const { text, cls } = describeEntry(e);
            return `<div class="live-log-row ${cls}"><span class="t">${fmtLogTime(e.timestamp)}</span><span class="msg">${text}</span></div>`;
        })
        .join('');
}

async function loadEventLog() {
    try {
        const res = await fetchWithTimeout('/local/camscripter/proxy/' + PACKAGE_NAME + '/eventlog.cgi', 5000);
        const data = await res.json();
        renderLiveLog(data.entries || [], !!data.connected, data.cameraReachable ?? null);
    } catch (err) {
        renderConnStatus(cameraStatusEl, 'camera', null);
        renderConnStatus(liveLogStatus, 'events', null);
    }
}
loadEventLog();
setInterval(loadEventLog, 3000);

// ── Dashboard ──────────────────────────────────────────
const statusEl = document.getElementById('status');
const gridEl = document.getElementById('grid');
let refreshTimer = null;

function fmtTime(iso) {
    const d = new Date(iso);
    return d.toLocaleString();
}

function renderBursts(bursts) {
    if (!bursts.length) {
        gridEl.innerHTML = '';
        statusEl.innerHTML = '';
        gridEl.innerHTML = '<div class="empty">No bursts yet. Fly a plane over the line, or hit &ldquo;Test capture&rdquo; above.</div>';
        return;
    }
    statusEl.textContent = `${bursts.length} burst(s)`;
    gridEl.innerHTML = bursts.map(renderCard).join('');

    // Wire up click handlers after render
    gridEl.querySelectorAll('.shot').forEach((el) => {
        el.addEventListener('click', () => onPick(el.dataset.id, Number(el.dataset.shot)));
    });
    gridEl.querySelectorAll('[data-action="download"]').forEach((el) => {
        el.addEventListener('click', (e) => {
            e.stopPropagation();
            const id = el.dataset.id;
            const shot = el.dataset.shot;
            window.open(`/local/camscripter/proxy/${PACKAGE_NAME}/photo.cgi?id=${encodeURIComponent(id)}&shot=${shot}&download=1`, '_blank');
        });
    });
    gridEl.querySelectorAll('[data-action="delete"]').forEach((el) => {
        el.addEventListener('click', (e) => {
            e.stopPropagation();
            onDelete(el.dataset.id);
        });
    });
    gridEl.querySelectorAll('[data-action="ftp"]').forEach((el) => {
        el.addEventListener('click', (e) => {
            e.stopPropagation();
            onFtpUpload(el.dataset.id);
        });
    });
    gridEl.querySelectorAll('.shot-select').forEach((el) => {
        el.addEventListener('click', (e) => e.stopPropagation());
        el.addEventListener('change', (e) => {
            const key = `${el.dataset.id}::${el.dataset.shot}`;
            if (e.target.checked) {
                selectedShots.add(key);
            } else {
                selectedShots.delete(key);
            }
            updateDownloadBar();
        });
    });
    gridEl.querySelectorAll('.expand-btn').forEach((el) => {
        el.addEventListener('click', (e) => {
            e.stopPropagation();
            const burst = latestBursts.find((b) => b.id === el.dataset.id);
            if (burst) {
                openLightbox(burst, Number(el.dataset.shot));
            }
        });
    });
}

function renderCard(burst) {
    const shots = [];
    for (let i = 1; i <= burst.shots; i++) {
        const picked = burst.picked === i;
        const selected = selectedShots.has(`${burst.id}::${i}`);
        shots.push(`
            <div class="shot ${picked ? 'picked' : ''}" data-id="${burst.id}" data-shot="${i}">
                <img loading="lazy" src="/local/camscripter/proxy/${PACKAGE_NAME}/photo.cgi?id=${encodeURIComponent(burst.id)}&shot=${i}" alt="Shot ${i}">
                <div class="badge">#${i}</div>
                <div class="pick-mark">&#10003;</div>
                <label class="select-box" title="Select for bulk download">
                    <input type="checkbox" class="shot-select" data-id="${burst.id}" data-shot="${i}" ${selected ? 'checked' : ''}>
                </label>
                <button type="button" class="expand-btn" data-id="${burst.id}" data-shot="${i}" title="Full-screen preview">&#9974;</button>
            </div>
        `);
    }
    const downloadShot = burst.picked ?? 1;
    return `
        <div class="card">
            <div class="card-head">
                <div>
                    <div class="ts">${fmtTime(burst.timestamp)}</div>
                    <div class="reason">${burst.picked ? `Picked: shot ${burst.picked}` : 'Not picked yet — click a photo'}</div>
                </div>
            </div>
            <div class="shots">${shots.join('')}</div>
            <div class="card-actions">
                <button data-action="download" data-id="${burst.id}" data-shot="${downloadShot}">Download ${burst.picked ? 'best' : 'shot 1'}</button>
                <button data-action="ftp" data-id="${burst.id}">Upload to FTP</button>
                <button class="danger" data-action="delete" data-id="${burst.id}">Delete</button>
            </div>
            <div class="card-ftp-status hidden" data-id="${burst.id}"></div>
        </div>
    `;
}

// Keeps the most recently loaded bursts around (with their shot counts and
// pick state) so the lightbox and expand buttons can look a burst up by id
// without a separate fetch — they're rendered from the same data already in
// hand from the last loadBursts() poll.
let latestBursts = [];
// Selection is independent of "picked" — this is purely for bulk download
// and isn't sent to the backend or persisted; it survives re-renders (e.g.
// the 5s poll, or picking a shot) because renderCard() re-checks it above,
// but resets on a full page reload.
const selectedShots = new Set();

function updateDownloadBar() {
    const bar = document.getElementById('download-bar');
    const count = selectedShots.size;
    document.getElementById('selected-count').textContent = `${count} selected`;
    bar.classList.toggle('hidden', count === 0);
}

async function loadBursts() {
    try {
        const res = await fetch('/local/camscripter/proxy/' + PACKAGE_NAME + '/bursts.cgi');
        const data = await res.json();
        latestBursts = data.bursts || [];
        renderBursts(latestBursts);
    } catch (err) {
        statusEl.textContent = 'Failed to load bursts: ' + err;
    }
}

// GET with query params, not POST+JSON body — every other CamStreamer/VAPIX
// endpoint on this camera uses GET even for actions that change state, and
// real-device testing showed POST to our own proxied endpoints never
// reaching the app at all (405, proxy-level). The backend still accepts
// POST too, but GET is what's proven to work end-to-end.
async function onPick(id, shot) {
    // Toggle off if clicking the already-picked shot
    const bursts = Array.from(gridEl.querySelectorAll('.card'));
    const current = document.querySelector(`.shot.picked[data-id="${id}"]`);
    const newPick = current && Number(current.dataset.shot) === shot ? null : shot;
    const params = new URLSearchParams({ id, shot: newPick === null ? '' : String(newPick) });
    await fetch(`/local/camscripter/proxy/${PACKAGE_NAME}/pick.cgi?${params}`);
    loadBursts();
}

async function onDelete(id) {
    if (!confirm('Delete this burst and all its photos?')) return;
    const params = new URLSearchParams({ id });
    await fetch(`/local/camscripter/proxy/${PACKAGE_NAME}/delete.cgi?${params}`);
    loadBursts();
}

async function onFtpUpload(id) {
    const statusEl2 = document.querySelector(`.card-ftp-status[data-id="${id}"]`);
    statusEl2.classList.remove('hidden', 'error', 'ok');
    statusEl2.textContent = 'Uploading to FTP…';
    try {
        const res = await fetchWithTimeout(
            `/local/camscripter/proxy/${PACKAGE_NAME}/ftp_upload.cgi?id=${encodeURIComponent(id)}`,
            20000
        );
        const data = await res.json();
        if (!data.ok) {
            throw new Error(data.error || 'unknown error');
        }
        statusEl2.classList.add('ok');
        statusEl2.textContent = `Uploaded: ${data.uploaded.join(', ')}`;
    } catch (err) {
        statusEl2.classList.add('error');
        statusEl2.textContent = 'FTP upload failed: ' + describeFetchError(err);
    }
}

// ── Bulk download (selection is independent of "picked") ───────────────
document.getElementById('clear-selection-btn').addEventListener('click', () => {
    selectedShots.clear();
    gridEl.querySelectorAll('.shot-select').forEach((el) => (el.checked = false));
    updateDownloadBar();
});
document.getElementById('download-selected-btn').addEventListener('click', async () => {
    // Browsers are happy to serve several distinct <a download> clicks in a
    // row (unlike window.open(), which multiple calls in a tight loop can get
    // treated as pop-ups and blocked) — a short stagger between each just
    // keeps the requests from all landing on the camera in the same instant.
    const items = Array.from(selectedShots).map((key) => {
        const [id, shot] = key.split('::');
        return { id, shot };
    });
    for (const { id, shot } of items) {
        const url = `/local/camscripter/proxy/${PACKAGE_NAME}/photo.cgi?id=${encodeURIComponent(id)}&shot=${shot}&download=1`;
        const a = document.createElement('a');
        a.href = url;
        a.download = '';
        document.body.appendChild(a);
        a.click();
        a.remove();
        await new Promise((r) => setTimeout(r, 350));
    }
});

// ── Lightbox: full-viewport single-shot preview ─────────────────────────
let lightboxState = null; // { burst, shots: [1,2,...], index }
const lightboxEl = document.getElementById('lightbox');

function renderLightbox() {
    if (!lightboxState) return;
    const { burst, shots, index } = lightboxState;
    const shot = shots[index];
    document.getElementById('lightbox-img').src =
        `/local/camscripter/proxy/${PACKAGE_NAME}/photo.cgi?id=${encodeURIComponent(burst.id)}&shot=${shot}`;
    document.getElementById('lightbox-caption').textContent =
        `${fmtTime(burst.timestamp)} — shot ${shot} of ${shots.length}${burst.picked === shot ? ' (picked)' : ''}`;
    document.getElementById('lightbox-pick-btn').textContent = burst.picked === shot ? 'Unpick this shot' : 'Pick this shot';
}
function openLightbox(burst, startShot) {
    lightboxState = { burst, shots: Array.from({ length: burst.shots }, (_, i) => i + 1), index: startShot - 1 };
    renderLightbox();
    lightboxEl.classList.remove('hidden');
}
function closeLightbox() {
    lightboxState = null;
    lightboxEl.classList.add('hidden');
}
function lightboxStep(delta) {
    if (!lightboxState) return;
    const n = lightboxState.shots.length;
    lightboxState.index = (lightboxState.index + delta + n) % n;
    renderLightbox();
}
document.getElementById('lightbox-close').addEventListener('click', closeLightbox);
document.getElementById('lightbox-prev').addEventListener('click', () => lightboxStep(-1));
document.getElementById('lightbox-next').addEventListener('click', () => lightboxStep(1));
lightboxEl.addEventListener('click', (e) => {
    // Click the dark backdrop (not the image/controls) to close, like a
    // typical lightbox — but not when the click originated on the image or
    // any of the buttons, which have their own handlers.
    if (e.target === lightboxEl) closeLightbox();
});
document.getElementById('lightbox-pick-btn').addEventListener('click', async () => {
    if (!lightboxState) return;
    const { burst, shots, index } = lightboxState;
    const shot = shots[index];
    await onPick(burst.id, shot);
    // onPick() triggers loadBursts(), which replaces latestBursts — resync
    // this lightbox's copy of the burst so "picked" reflects the change
    // immediately instead of waiting for the next poll.
    const updated = latestBursts.find((b) => b.id === burst.id);
    if (updated) {
        lightboxState.burst = updated;
        renderLightbox();
    }
});
document.getElementById('lightbox-download-btn').addEventListener('click', () => {
    if (!lightboxState) return;
    const { burst, shots, index } = lightboxState;
    window.open(
        `/local/camscripter/proxy/${PACKAGE_NAME}/photo.cgi?id=${encodeURIComponent(burst.id)}&shot=${shots[index]}&download=1`,
        '_blank'
    );
});
document.addEventListener('keydown', (e) => {
    if (!lightboxState) return;
    if (e.key === 'Escape') closeLightbox();
    else if (e.key === 'ArrowLeft') lightboxStep(-1);
    else if (e.key === 'ArrowRight') lightboxStep(1);
});

document.getElementById('test-btn').addEventListener('click', async () => {
    statusEl.textContent = 'Capturing test burst…';
    try {
        const res = await fetch('/local/camscripter/proxy/' + PACKAGE_NAME + '/test_capture.cgi');
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || 'unknown error');
        loadBursts();
    } catch (err) {
        statusEl.textContent = 'Test capture failed: ' + err;
    }
});

loadBursts();
refreshTimer = setInterval(loadBursts, 5000);

// ── Settings ───────────────────────────────────────────
function setSettingsBanner(message, isError) {
    const el = document.getElementById('settings-status');
    el.textContent = message;
    el.style.color = isError ? 'var(--danger)' : 'var(--pick)';
}

async function loadSettings() {
    setSettingsBanner('Loading settings from camera…', false);
    try {
        const res = await fetch(SETTINGS_GET_URL);
        const bodyText = await res.text();
        if (!res.ok) {
            // Don't touch the form fields on failure — better to leave whatever
            // was last shown (or the blank defaults) than to wipe out anything
            // the user might have already typed.
            console.error(`[photogun] settings.cgi ${res.status}:`, bodyText);
            setSettingsBanner(
                `Could not load settings from the camera (HTTP ${res.status}). ` +
                    `Check the browser console for details, or verify the package is installed and running.`,
                true
            );
            return;
        }
        const s = JSON.parse(bodyText);
        document.getElementById('s_camera_ip').value = s.camera_ip ?? '127.0.0.1';
        document.getElementById('s_camera_tls').checked = !!s.camera_tls;
        document.getElementById('s_camera_port').value = s.camera_port ?? (s.camera_tls ? 443 : 80);
        document.getElementById('s_camera_user').value = s.camera_user ?? 'root';
        document.getElementById('s_camera_pass').value = s.camera_pass ?? '';
        document.getElementById('s_aoa_topic_filter').value = s.aoa_topic_filter ?? 'ObjectAnalytics';
        document.getElementById('s_view_area').dataset.pending = s.capture_view_area ?? 1;
        document.getElementById('s_capture_delay_ms').value = s.capture_delay_ms ?? 0;
        document.getElementById('s_burst_count').value = s.burst_count ?? 3;
        document.getElementById('s_burst_interval_ms').value = s.burst_interval_ms ?? 300;
        document.getElementById('s_cooldown_ms').value = s.cooldown_ms ?? 5000;
        document.getElementById('s_snapshot_resolution').value = s.snapshot_resolution ?? '1920x1080';
        document.getElementById('s_max_stored_bursts').value = s.max_stored_bursts ?? 200;
        document.getElementById('s_use_cloud').checked = !!s.use_cloud;
        document.getElementById('s_cloud_url').value = s.cloud_url ?? '';
        document.getElementById('s_device_access_token').value = s.device_access_token ?? '';
        document.getElementById('s_ftp_host').value = s.ftp_host ?? '';
        document.getElementById('s_ftp_port').value = s.ftp_port ?? 21;
        document.getElementById('s_ftp_secure').checked = !!s.ftp_secure;
        document.getElementById('s_ftp_user').value = s.ftp_user ?? '';
        document.getElementById('s_ftp_pass').value = s.ftp_pass ?? '';
        document.getElementById('s_ftp_remote_dir').value = s.ftp_remote_dir ?? '';
        setSettingsBanner('', false);
        loadScenarios();
        loadViewAreas();
    } catch (err) {
        console.error('[photogun] loadSettings failed:', err);
        setSettingsBanner('Failed to load settings: ' + err, true);
    }
}

// Populate the "view area to capture" <select> from the camera's configured
// view areas, pre-selecting whichever channel is currently saved.
//
// The saved channel is shown immediately, before the live fetch below even
// starts — not just on failure. Previously this showed a bare "Loading view
// areas…" placeholder until the fetch resolved, and if the camera was slow
// or unreachable (e.g. mid-reboot, or the VAPIX event subsystem in the
// persistent-500 state seen in the field) that placeholder never went away —
// looking exactly like the saved selection had been lost, even though
// settings.json on the camera had the right channel the whole time. This
// only ever affects the *friendly name* lookup; the saved channel itself is
// never at risk.
async function loadViewAreas() {
    const select = document.getElementById('s_view_area');
    const statusEl4 = document.getElementById('viewarea-status');
    const pending = Number(select.dataset.pending ?? 1);
    select.innerHTML = `<option value="${pending}">View ${pending} (channel ${pending}) — refreshing…</option>`;
    statusEl4.textContent = 'Fetching view area names from the camera…';
    try {
        const res = await fetchWithTimeout('/local/camscripter/proxy/' + PACKAGE_NAME + '/viewareas.cgi');
        const data = await res.json();
        const areas = data.areas || [];
        select.innerHTML = areas.length
            ? areas.map((a) => `<option value="${a.channel}">${a.name} (channel ${a.channel})</option>`).join('')
            : `<option value="${pending}">View ${pending} (channel ${pending})</option>`;
        const match = Array.from(select.options).find((o) => Number(o.value) === pending);
        select.value = match ? String(pending) : select.options[0].value;
        if (data.error) {
            statusEl4.textContent = `Could not reach the camera (${data.error}). Staying on the saved channel ${pending}.`;
        } else if (areas.length === 0) {
            statusEl4.textContent = 'No view areas returned — leaving channel as-is.';
        } else {
            statusEl4.textContent = '';
        }
    } catch (err) {
        select.innerHTML = `<option value="${pending}">View ${pending} (channel ${pending})</option>`;
        statusEl4.textContent =
            `Could not reach the camera to fetch view area names (${describeFetchError(err)}). ` +
            `Staying on the saved channel ${pending}.`;
    }
}
document.getElementById('refresh-viewareas').addEventListener('click', () => loadViewAreas());

// Populate the trigger-source <select> from both the camera's AOA scenarios
// and its Video Motion Detection profiles (fetched in parallel — VMD as an
// alternative/additional source for cases where AOA's object classification
// misses something plain motion detection would still catch), pre-selecting
// whichever option matches the currently-saved topic filter.
//
// As with loadViewAreas() above: the saved filter is shown immediately as a
// selectable "Current: …" option before the live fetch starts, and stays
// selectable even if the camera never returns a match for it (e.g. it's
// unreachable, slow, or the scenario/profile it points at was renamed or
// removed) — this dropdown is a friendly overlay on top of the raw topic
// filter field, and should never itself cause that saved value to look lost.
async function loadScenarios() {
    const select = document.getElementById('s_aoa_scenario');
    const statusEl3 = document.getElementById('scenario-status');
    const currentFilter = document.getElementById('s_aoa_topic_filter').value;
    select.innerHTML = currentFilter
        ? `<option value="${currentFilter}">Current: ${currentFilter} — refreshing…</option>`
        : '<option value="">Any trigger (AOA + VMD) — refreshing…</option>';
    statusEl3.textContent = 'Fetching trigger sources from the camera…';
    const [aoaResult, vmdResult] = await Promise.allSettled([
        fetchWithTimeout('/local/camscripter/proxy/' + PACKAGE_NAME + '/scenarios.cgi').then((r) => r.json()),
        fetchWithTimeout('/local/camscripter/proxy/' + PACKAGE_NAME + '/vmdprofiles.cgi').then((r) => r.json()),
    ]);
    const aoaData =
        aoaResult.status === 'fulfilled' ? aoaResult.value : { scenarios: [], error: describeFetchError(aoaResult.reason) };
    const vmdData =
        vmdResult.status === 'fulfilled' ? vmdResult.value : { profiles: [], error: describeFetchError(vmdResult.reason) };

    const options = [
        '<option value="">Any trigger (AOA + VMD)</option>',
        '<option value="ObjectAnalytics">Any AOA scenario</option>',
    ];
    for (const sc of aoaData.scenarios || []) {
        const value = `Device1Scenario${sc.id}`;
        options.push(`<option value="${value}">AOA: ${sc.name} (id ${sc.id}${sc.type ? ', ' + sc.type : ''})</option>`);
    }
    options.push('<option value="VMD">Any VMD profile</option>');
    for (const p of vmdData.profiles || []) {
        options.push(`<option value="${p.topic}">VMD: ${p.name} (camera ${p.camera}, profile ${p.uid})</option>`);
    }
    // Keep the saved filter selectable even if nothing fetched above matches
    // it, instead of silently falling back to "Any trigger" and making it
    // look like the selection changed.
    if (currentFilter && !options.some((o) => o.includes(`value="${currentFilter}"`))) {
        options.push(`<option value="${currentFilter}">Current: ${currentFilter}</option>`);
    }
    select.innerHTML = options.join('');
    const match = Array.from(select.options).find((o) => o.value === currentFilter);
    select.value = match ? currentFilter : '';

    const messages = [];
    if (aoaData.error) {
        messages.push(`AOA: ${aoaData.error}`);
    } else if (!aoaData.scenarios || aoaData.scenarios.length === 0) {
        messages.push('No AOA scenarios found.');
    }
    if (vmdData.error) {
        messages.push(`VMD: ${vmdData.error}`);
    } else if (!vmdData.profiles || vmdData.profiles.length === 0) {
        messages.push('No VMD profiles found.');
    }
    statusEl3.textContent = messages.length
        ? messages.join(' ') + ' The saved trigger filter above is still applied regardless — you can also type one manually.'
        : '';
}

document.getElementById('s_aoa_scenario').addEventListener('change', (e) => {
    // Applies even for the empty-string "Any trigger" option, so picking it
    // explicitly clears the topic filter instead of leaving a stale value.
    document.getElementById('s_aoa_topic_filter').value = e.target.value;
});
document.getElementById('refresh-scenarios').addEventListener('click', () => loadScenarios());

document.getElementById('reload-settings').addEventListener('click', () => loadSettings());

// Nudge the port between the two conventional defaults when TLS is toggled,
// but only if the port still holds one of those defaults (don't clobber a
// custom port the user deliberately set).
document.getElementById('s_camera_tls').addEventListener('change', (e) => {
    const portInput = document.getElementById('s_camera_port');
    if (e.target.checked && portInput.value === '80') {
        portInput.value = 443;
    } else if (!e.target.checked && portInput.value === '443') {
        portInput.value = 80;
    }
});

document.getElementById('save-settings').addEventListener('click', async () => {
    const settings = {
        camera_ip: document.getElementById('s_camera_ip').value,
        camera_port: Number(document.getElementById('s_camera_port').value),
        camera_tls: document.getElementById('s_camera_tls').checked,
        camera_user: document.getElementById('s_camera_user').value,
        camera_pass: document.getElementById('s_camera_pass').value,
        aoa_topic_filter: document.getElementById('s_aoa_topic_filter').value,
        capture_view_area: Number(document.getElementById('s_view_area').value),
        capture_delay_ms: Number(document.getElementById('s_capture_delay_ms').value),
        burst_count: Number(document.getElementById('s_burst_count').value),
        burst_interval_ms: Number(document.getElementById('s_burst_interval_ms').value),
        cooldown_ms: Number(document.getElementById('s_cooldown_ms').value),
        snapshot_resolution: document.getElementById('s_snapshot_resolution').value,
        max_stored_bursts: Number(document.getElementById('s_max_stored_bursts').value),
        use_cloud: document.getElementById('s_use_cloud').checked,
        cloud_url: document.getElementById('s_cloud_url').value,
        device_access_token: document.getElementById('s_device_access_token').value,
        ftp_host: document.getElementById('s_ftp_host').value,
        ftp_port: Number(document.getElementById('s_ftp_port').value) || 21,
        ftp_secure: document.getElementById('s_ftp_secure').checked,
        ftp_user: document.getElementById('s_ftp_user').value,
        ftp_pass: document.getElementById('s_ftp_pass').value,
        ftp_remote_dir: document.getElementById('s_ftp_remote_dir').value,
    };
    try {
        const res = await fetch(SETTINGS_SET_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(settings),
        });
        if (!res.ok) {
            const text = await res.text();
            console.error(`[photogun] save settings.cgi ${res.status}:`, text);
            setSettingsBanner(`Save failed (HTTP ${res.status}) — see browser console for details.`, true);
            return;
        }
        setSettingsBanner('Saved — app is restarting with new settings…', false);
        setTimeout(() => setSettingsBanner('', false), 4000);
    } catch (err) {
        console.error('[photogun] save settings failed:', err);
        setSettingsBanner('Save failed: ' + err, true);
    }
});
