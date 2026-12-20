// Zero-Docker local Windows server for Android Emulator Platform.
// Features:
//  - NO artificial 1-slot cap: auto-spawns new Samsung Galaxy S10 slots on demand
//  - Share ANY single Samsung mobile across unlimited Chrome tabs simultaneously
//    via a shared frame cache (zero 429 errors, zero duplicate screencap load)
//  - NO 30-min session timeout limit, NO 50-APK list cap
//  - Broadcast APK install across ALL active mobiles (/api/upload/install-all)
//  - Auto-detects any extra real USB phones or adb-connected emulators
//  - Live system telemetry (RAM, CPU, boot logs) + Multi-Mobile Wall at /multi

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile, spawn } = require('child_process');

const backendNm = path.resolve(__dirname, '../backend/node_modules');
const express = require(path.join(backendNm, 'express'));
const cors = require(path.join(backendNm, 'cors'));
const multer = require(path.join(backendNm, 'multer'));
const { v4: uuidv4 } = require(path.join(backendNm, 'uuid'));

const PORT = Number(process.env.PORT || 3001);
const ROOT_DIR = path.resolve(__dirname, '..');
const APKS_DIR = path.join(ROOT_DIR, 'apks');
const FRONTEND_DIST = path.join(ROOT_DIR, 'frontend', 'dist');
const DATA_FILE = path.join(__dirname, 'data.json');
const PHONE_HTML = path.join(__dirname, 'phone.html');
const MULTI_HTML = path.join(__dirname, 'multi.html');

const ANDROID_SDK = process.env.ANDROID_HOME
  || process.env.ANDROID_SDK_ROOT
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Android', 'Sdk');
const ADB_BIN = path.join(ANDROID_SDK, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
const EMULATOR_BIN = path.join(ANDROID_SDK, 'emulator', process.platform === 'win32' ? 'emulator.exe' : 'emulator');
const DEFAULT_AVD = process.env.LOCAL_AVD || 'pixel_local';
const AUTO_SPAWN_SLOTS = process.env.AUTO_SPAWN_SLOTS !== 'false';
const FRAME_CACHE_MS = Number(process.env.FRAME_CACHE_MS || 220);
let watchdogEnabled = process.env.AUTO_RESTART !== 'false';
const manualStoppedSlots = new Set();
const SERVER_STARTED_AT = new Date().toISOString();

fs.mkdirSync(APKS_DIR, { recursive: true });

// ---------- JSON persistence ----------
function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return { apks: [] };
  }
}
function saveStore(store) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2));
}
const store = loadStore();

// ---------- logging buffer ----------
const recentLogs = [];
function addLog(scope, msg) {
  const line = `${new Date().toLocaleTimeString()} [${scope}] ${msg}`;
  recentLogs.push(line);
  if (recentLogs.length > 200) recentLogs.shift();
  console.log(line);
}

// ---------- system telemetry ----------
function sysInfo() {
  return {
    totalRamMB: Math.round(os.totalmem() / 1024 / 1024),
    freeRamMB: Math.round(os.freemem() / 1024 / 1024),
    cpuCount: os.cpus().length,
    cpuModel: os.cpus()[0]?.model || 'unknown',
    platform: process.platform,
    uptimeSec: Math.round(process.uptime()),
  };
}

// ---------- adb helpers ----------
function runCmd(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, {
      timeout: opts.timeout || 30000,
      maxBuffer: opts.maxBuffer || 25 * 1024 * 1024,
      encoding: opts.encoding || 'utf8',
      windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || stdout || err.message || '').toString().trim();
        return reject(new Error(msg || err.message));
      }
      resolve(stdout);
    });
  });
}

async function adbDevices() {
  try {
    const out = await runCmd(ADB_BIN, ['devices']);
    const list = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s+(device|offline|unauthorized)$/);
      if (m) list.push({ serial: m[1], state: m[2] });
    }
    return list;
  } catch {
    return [];
  }
}

async function adbShell(serial, args, opts = {}) {
  return runCmd(ADB_BIN, ['-s', serial, 'shell', ...args], opts);
}

// ---------- dynamic multi-slot pool (NO hardcoded 1-slot limit) ----------
const slots = [];
const slotState = new Map(); // slotId -> { proc, status, message, logs[], lastFrame, frameTs, inFlightFrame }
const slotRotation = new Map();
const sizeCache = new Map();
const sessions = new Map(); // sessionId -> record
const viewerHits = new Map(); // slotId -> Map<viewerId, lastSeenMs>

function getOrCreateState(slotId) {
  let st = slotState.get(slotId);
  if (!st) {
    st = {
      proc: null,
      status: 'stopped', // stopped | booting | ready | error
      message: 'Idle — ready to start.',
      logs: [],
      lastFrame: null,
      frameTs: 0,
      inFlightFrame: null,
      watchdogTimer: null,
      retries: 0,
      lastFatal: null,
    };
    slotState.set(slotId, st);
  }
  return st;
}

function pushSlotLog(slotId, msg) {
  const st = getOrCreateState(slotId);
  const entry = `${new Date().toLocaleTimeString()} ${msg}`;
  st.logs.push(entry);
  if (st.logs.length > 60) st.logs.shift();
  addLog(`slot-${slotId}`, msg);
}

function nextAvailableAdbPort() {
  const used = new Set(slots.filter((s) => s.adbPort >= 5554).map((s) => s.adbPort));
  let port = 5554;
  while (used.has(port)) port += 2; // Android emulator requires even ports: 5554, 5556, 5558...
  return port;
}

function createSamsungSlot() {
  const slotId = slots.length ? Math.max(...slots.map((s) => s.slotId)) + 1 : 1;
  const adbPort = nextAvailableAdbPort();
  const slot = {
    slotId,
    device: 'Samsung Galaxy S10',
    containerName: `local-avd-${DEFAULT_AVD}-${slotId}`,
    serial: `emulator-${adbPort}`,
    avdName: DEFAULT_AVD,
    vncPort: PORT,
    adbPort,
    isLocalAvd: true,
    // Android Emulator requires ALL concurrent instances sharing one AVD to pass -read-only
    readOnly: true,
  };
  slots.push(slot);
  getOrCreateState(slotId);
  pushSlotLog(slotId, `Created slot #${slotId} (Samsung Galaxy S10, port ${adbPort}, read-only shared AVD)`);
  return slot;
}

// Seed Slot 1 on startup
createSamsungSlot();

// Auto-discover any USB phones or externally started emulators (LDPlayer, BlueStacks, etc.)
async function refreshDynamicSlots() {
  const devs = await adbDevices();
  const known = new Set(slots.map((s) => s.serial));
  for (const d of devs) {
    if (d.state === 'device' && !known.has(d.serial)) {
      const slotId = slots.length ? Math.max(...slots.map((s) => s.slotId)) + 1 : 1;
      let model = d.serial;
      try {
        const m = (await adbShell(d.serial, ['getprop', 'ro.product.model'])).trim();
        if (m) model = `${m} (ADB)`;
      } catch {}
      const slot = {
        slotId,
        device: model,
        containerName: `adb-${d.serial}`,
        serial: d.serial,
        vncPort: PORT,
        adbPort: 0,
        isLocalAvd: false,
        readOnly: false,
      };
      slots.push(slot);
      const st = getOrCreateState(slotId);
      st.status = 'ready';
      st.message = `Connected via ADB (${d.serial}).`;
      pushSlotLog(slotId, `Auto-detected live ADB device: ${model} (${d.serial})`);
      known.add(d.serial);
    }
  }
}

function findSlotById(slotId) {
  return slots.find((s) => Number(s.slotId) === Number(slotId));
}

function activeViewerCount(slotId) {
  const map = viewerHits.get(Number(slotId));
  if (!map) return 0;
  const now = Date.now();
  let count = 0;
  for (const [k, ts] of map.entries()) {
    if (now - ts < 5000) count += 1;
    else map.delete(k);
  }
  return count;
}

function recordViewer(slotId, req) {
  const id = Number(slotId);
  let map = viewerHits.get(id);
  if (!map) {
    map = new Map();
    viewerHits.set(id, map);
  }
  const key = String(req.query?.vid || req.headers['x-viewer-id'] || req.ip || 'anon');
  map.set(key, Date.now());
}

async function ensureAvdBooted(slot) {
  const st = getOrCreateState(slot.slotId);
  if (!slot.isLocalAvd) {
    st.status = 'ready';
    st.message = `Connected via ADB (${slot.serial}).`;
    return slot.serial;
  }

  const devs = await adbDevices();
  const existing = devs.find((d) => d.serial === slot.serial && d.state === 'device');
  if (existing) {
    const boot = (await adbShell(slot.serial, ['getprop', 'sys.boot_completed']).catch(() => '')).trim();
    if (boot === '1') {
      st.status = 'ready';
      st.message = 'Android is live.';
      return slot.serial;
    }
  }

  if (st.proc && !st.proc.killed && st.status === 'booting') {
    return slot.serial;
  }

  const info = sysInfo();
  if (info.freeRamMB < 2000) {
    pushSlotLog(slot.slotId, `WARNING: Low free RAM (${info.freeRamMB} MB / ${info.totalRamMB} MB). Close extra Chrome tabs for smooth boot.`);
  }

  manualStoppedSlots.delete(slot.slotId);
  if (st.watchdogTimer) {
    clearTimeout(st.watchdogTimer);
    st.watchdogTimer = null;
  }
  st.lastFatal = null;
  st.status = 'booting';
  st.message = `Booting ${slot.avdName} on port ${slot.adbPort}…`;
  const args = [
    '-avd', slot.avdName,
    '-port', String(slot.adbPort),
    '-no-window',
    '-no-audio',
    '-no-boot-anim',
    '-no-metrics',
    '-no-snapshot-save',
    '-gpu', 'auto',
    '-cores', '2',
  ];
  if (slot.readOnly) args.push('-read-only');

  pushSlotLog(slot.slotId, `Spawning: emulator ${args.join(' ')}`);
  const proc = spawn(EMULATOR_BIN, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  st.proc = proc;

  proc.stdout.on('data', (chunk) => {
    const lines = chunk.toString().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines.slice(-3)) {
      if (/Another emulator instance|out of memory|no space|FATAL/i.test(line)) {
        st.lastFatal = line.slice(0, 180);
      }
      if (/Increasing RAM size|WARNING|ERROR|FATAL|boot|Vulkan|Running|Another emulator/i.test(line)) {
        pushSlotLog(slot.slotId, line.slice(0, 180));
      }
    }
  });
  proc.stderr.on('data', (chunk) => {
    const lines = chunk.toString().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines.slice(-2)) {
      if (/Another emulator instance|out of memory|no space|FATAL/i.test(line)) {
        st.lastFatal = line.slice(0, 180);
      }
      if (/ERROR|FATAL|crash|cannot/i.test(line)) {
        pushSlotLog(slot.slotId, `ERR: ${line.slice(0, 180)}`);
      }
    }
  });
  proc.on('exit', (code) => {
    st.proc = null;
    const wasManual = manualStoppedSlots.has(slot.slotId);
    if (st.lastFatal) {
      st.status = 'error';
      st.message = st.lastFatal;
    } else if (st.status !== 'ready') {
      st.status = 'error';
      st.message = `Emulator exited (code ${code}). Free RAM: ${sysInfo().freeRamMB} MB.`;
    } else {
      st.status = 'stopped';
      st.message = 'Emulator stopped.';
    }
    pushSlotLog(slot.slotId, `Process exited (code ${code})`);
    // 24/7 watchdog: auto-restart only on unexpected crashes, never loop on fatal config/lock errors
    if (watchdogEnabled && !wasManual && !st.lastFatal && slot.isLocalAvd && code !== 0 && st.retries < 2) {
      st.retries += 1;
      pushSlotLog(slot.slotId, `Watchdog: auto-restarting in 5s (attempt ${st.retries}/2)…`);
      st.watchdogTimer = setTimeout(() => {
        st.watchdogTimer = null;
        if (!manualStoppedSlots.has(slot.slotId) && !st.proc) {
          ensureAvdBooted(slot).catch(() => {});
        }
      }, 5000);
    }
  });

  // Background readiness poll
  (async () => {
    for (let i = 0; i < 180; i++) {
      if (!st.proc) return;
      await new Promise((r) => setTimeout(r, 2000));
      try {
        const list = await adbDevices();
        const found = list.find((d) => d.serial === slot.serial && d.state === 'device');
        if (!found) {
          st.message = `Waiting for Android (${i * 2}s) · Free RAM: ${sysInfo().freeRamMB} MB`;
          continue;
        }
        const boot = (await adbShell(slot.serial, ['getprop', 'sys.boot_completed'])).trim();
        if (boot === '1') {
          st.status = 'ready';
          st.message = 'Android is live.';
          pushSlotLog(slot.slotId, `Boot completed in ~${i * 2}s!`);
          return;
        }
        st.message = `Finishing Android startup (${i * 2}s)…`;
      } catch {}
    }
  })();

  return slot.serial;
}

function stopSlotProcess(slot) {
  const st = getOrCreateState(slot.slotId);
  manualStoppedSlots.add(slot.slotId);
  if (st.watchdogTimer) {
    clearTimeout(st.watchdogTimer);
    st.watchdogTimer = null;
  }
  st.retries = 0;
  if (slot.isLocalAvd && st.proc) {
    runCmd(ADB_BIN, ['-s', slot.serial, 'emu', 'kill']).catch(() => {});
    try { st.proc.kill(); } catch {}
    st.proc = null;
  }
  st.status = 'stopped';
  st.message = 'Stopped.';
  st.lastFrame = null;
  pushSlotLog(slot.slotId, 'Emulator stopped by user.');
}

async function getDeviceSize(serial) {
  const cached = sizeCache.get(serial);
  if (cached && Date.now() - cached.ts < 30000) return cached;
  let w = 720;
  let h = 1520;
  try {
    const out = await adbShell(serial, ['wm', 'size']);
    const m = out.match(/Override size:\s*(\d+)x(\d+)/) || out.match(/Physical size:\s*(\d+)x(\d+)/);
    if (m) {
      w = parseInt(m[1], 10);
      h = parseInt(m[2], 10);
    }
  } catch {}
  const val = { w, h, ts: Date.now() };
  sizeCache.set(serial, val);
  return val;
}

// Shared frame fetcher: 10 browser tabs watching the same Samsung share ONE PNG capture!
async function getSharedFrame(slot) {
  const st = getOrCreateState(slot.slotId);
  if (slot.isLocalAvd && st.status !== 'ready') return null;
  if (st.lastFrame && Date.now() - st.frameTs < FRAME_CACHE_MS) {
    return st.lastFrame;
  }
  if (st.inFlightFrame) {
    return st.inFlightFrame;
  }
  st.inFlightFrame = (async () => {
    try {
      const buf = await runCmd(ADB_BIN, ['-s', slot.serial, 'exec-out', 'screencap', '-p'], {
        encoding: 'buffer',
        timeout: 8000,
      });
      if (buf && buf.length > 100) {
        st.lastFrame = buf;
        st.frameTs = Date.now();
        return buf;
      }
      return st.lastFrame;
    } catch {
      return st.lastFrame;
    } finally {
      st.inFlightFrame = null;
    }
  })();
  return st.inFlightFrame;
}

function enrichSlot(slot) {
  const st = getOrCreateState(slot.slotId);
  return {
    ...slot,
    status: st.status,
    message: st.message,
    viewers: activeViewerCount(slot.slotId),
    logs: st.logs.slice(-10),
    streamUrl: `/stream/${slot.slotId}/phone.html`,
  };
}

// ---------- express app ----------
const app = express();
app.use(cors({ origin: '*', credentials: true }));
app.use(express.json({ limit: '5mb' }));

app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    mode: 'local-unlimited-multi',
    system: sysInfo(),
    slots: slots.map(enrichSlot),
    activeSessions: sessions.size,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/emulator/logs', (req, res) => {
  const slotId = req.query.slotId ? Number(req.query.slotId) : null;
  if (slotId) {
    const st = getOrCreateState(slotId);
    return res.json({ slotId, logs: st.logs });
  }
  res.json({ logs: recentLogs });
});

app.get('/api/emulator/devices', async (req, res) => {
  await refreshDynamicSlots();
  const used = new Set([...sessions.values()].map((s) => s.slotId));
  const byDevice = {};
  for (const s of slots) {
    if (!byDevice[s.device]) byDevice[s.device] = { device: s.device, total: 0, free: 0 };
    byDevice[s.device].total += 1;
    if (!used.has(s.slotId)) byDevice[s.device].free += 1;
  }
  // Always keep Samsung Galaxy S10 selectable for unlimited on-demand spawning
  if (AUTO_SPAWN_SLOTS && byDevice['Samsung Galaxy S10'] && byDevice['Samsung Galaxy S10'].free === 0) {
    byDevice['Samsung Galaxy S10'].free = 1;
  }
  res.json({ devices: Object.values(byDevice), system: sysInfo() });
});

app.get('/api/emulator/pool', async (req, res) => {
  await refreshDynamicSlots();
  const enriched = slots.map(enrichSlot);
  const used = new Set([...sessions.values()].map((s) => s.slotId));
  res.json({
    slots: enriched,
    total: slots.length,
    free: slots.filter((s) => !used.has(s.slotId)).length,
    autoSpawn: AUTO_SPAWN_SLOTS,
    system: sysInfo(),
  });
});

app.get('/api/emulator/status', async (req, res) => {
  await refreshDynamicSlots();
  res.json({
    ok: true,
    mode: 'local-unlimited-24x7',
    startedAt: SERVER_STARTED_AT,
    watchdogEnabled,
    timeoutPolicy: 'UNLIMITED (0 = never auto-expires)',
    autoSpawn: AUTO_SPAWN_SLOTS,
    system: sysInfo(),
    totalSlots: slots.length,
    activeSessions: sessions.size,
    slots: slots.map(enrichSlot),
    sessions: [...sessions.values()],
  });
});

app.post('/api/emulator/watchdog', (req, res) => {
  watchdogEnabled = Boolean(req.body?.enabled);
  addLog('watchdog', `Auto-restart watchdog set to ${watchdogEnabled ? 'ON' : 'OFF'}`);
  res.json({ ok: true, watchdogEnabled });
});

app.post('/api/emulator/keepalive/:sessionId', (req, res) => {
  const s = sessions.get(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  s.lastKeepAliveAt = new Date().toISOString();
  res.json({ ok: true, sessionId: s.sessionId, timeoutMinutes: 0, lastKeepAliveAt: s.lastKeepAliveAt });
});

app.post('/api/emulator/slots/:slotId/restart', (req, res) => {
  const slot = findSlotById(req.params.slotId);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });
  stopSlotProcess(slot);
  setTimeout(() => {
    manualStoppedSlots.delete(slot.slotId);
    ensureAvdBooted(slot).catch(() => {});
  }, 1500);
  res.json({ ok: true, slotId: slot.slotId, message: 'Restarting slot…' });
});

// Clone/open a brand-new independent Samsung session without touching existing sessions!
app.post('/api/emulator/clone/:slotId', (req, res) => {
  const src = findSlotById(req.params.slotId);
  const newSlot = createSamsungSlot();
  const sessionId = uuidv4();
  const record = {
    sessionId,
    slotId: newSlot.slotId,
    containerName: newSlot.containerName,
    serial: newSlot.serial,
    vncPort: PORT,
    adbPort: newSlot.adbPort,
    device: src ? src.device : newSlot.device,
    status: 'active',
    createdAt: new Date().toISOString(),
    timeoutMinutes: 0,
    vncUrl: `/stream/${newSlot.slotId}/`,
  };
  sessions.set(sessionId, record);
  ensureAvdBooted(newSlot).catch(() => {});
  res.status(201).json({ ...record, clonedFrom: src?.slotId ?? null, message: 'New independent session created without affecting existing tabs.' });
});

// Broadcast hardware key to ALL live ready mobiles
app.post('/api/emulator/broadcast/key', async (req, res) => {
  const key = String(req.body?.key || '').toUpperCase();
  const code = KEY_MAP[key] || (/^KEYCODE_[A-Z0-9_]+$/.test(key) ? key : null);
  if (!code) return res.status(400).json({ error: `Unknown key '${key}'` });
  const live = slots.filter((s) => getOrCreateState(s.slotId).status === 'ready');
  const results = [];
  for (const s of live) {
    try {
      await adbShell(s.serial, ['input', 'keyevent', code]);
      results.push({ slotId: s.slotId, ok: true });
    } catch (err) {
      results.push({ slotId: s.slotId, ok: false, error: err.message });
    }
  }
  res.json({ ok: true, key: code, total: live.length, results });
});

// Broadcast open URL to ALL live ready mobiles
app.post('/api/emulator/broadcast/url', async (req, res) => {
  const url = String(req.body?.url || '');
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Valid http(s) URL required' });
  const live = slots.filter((s) => getOrCreateState(s.slotId).status === 'ready');
  const results = [];
  for (const s of live) {
    try {
      await adbShell(s.serial, ['am', 'start', '-a', 'android.intent.action.VIEW', '-d', url]);
      results.push({ slotId: s.slotId, ok: true });
    } catch (err) {
      results.push({ slotId: s.slotId, ok: false, error: err.message });
    }
  }
  res.json({ ok: true, url, total: live.length, results });
});

// Add a brand-new Samsung slot explicitly (from /multi or API automation)
app.post('/api/emulator/slots/add', (req, res) => {
  const slot = createSamsungSlot();
  const autoStart = req.body?.start !== false;
  if (autoStart) {
    ensureAvdBooted(slot).catch((err) => {
      const st = getOrCreateState(slot.slotId);
      st.status = 'error';
      st.message = err.message;
    });
  }
  res.status(201).json({ slot: enrichSlot(slot), system: sysInfo() });
});

app.post('/api/emulator/slots/:slotId/start', (req, res) => {
  const slot = findSlotById(req.params.slotId);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });
  ensureAvdBooted(slot).catch((err) => {
    const st = getOrCreateState(slot.slotId);
    st.status = 'error';
    st.message = err.message;
  });
  res.json({ ok: true, slot: enrichSlot(slot) });
});

app.post('/api/emulator/slots/:slotId/stop', (req, res) => {
  const slot = findSlotById(req.params.slotId);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });
  stopSlotProcess(slot);
  res.json({ ok: true, slot: enrichSlot(slot) });
});

// Start a session — auto-spawns a new Samsung slot if all existing ones are busy!
app.post('/api/emulator/session', async (req, res) => {
  await refreshDynamicSlots();
  const requested = (req.body || {}).device || null;
  const used = new Set([...sessions.values()].map((s) => s.slotId));
  let slot = slots.find((s) => !used.has(s.slotId) && (!requested || s.device === requested));

  // No free slot? Spawn a fresh Samsung clone automatically (unlimited!)
  if (!slot && AUTO_SPAWN_SLOTS && (!requested || requested === 'Samsung Galaxy S10')) {
    slot = createSamsungSlot();
  }
  if (!slot) {
    return res.status(503).json({
      error: requested ? `No free '${requested}' slot` : 'No free emulator slot',
    });
  }

  const sessionId = uuidv4();
  const record = {
    sessionId,
    slotId: slot.slotId,
    containerName: slot.containerName,
    serial: slot.serial,
    vncPort: PORT,
    adbPort: slot.adbPort,
    device: slot.device,
    status: 'active',
    createdAt: new Date().toISOString(),
    timeoutMinutes: 0, // 0 = unlimited runtime
    vncUrl: `/stream/${slot.slotId}/`,
  };
  sessions.set(sessionId, record);

  ensureAvdBooted(slot).catch((err) => {
    const st = getOrCreateState(slot.slotId);
    st.status = 'error';
    st.message = err.message;
  });

  res.status(201).json({
    ...record,
    message: slot.isLocalAvd
      ? `Slot #${slot.slotId} (${slot.device}) starting. Open /multi or share /stream/${slot.slotId}/phone.html in any Chrome tab.`
      : `Connected to ${slot.device}.`,
  });
});

app.get('/api/emulator/session/:sessionId', (req, res) => {
  const s = sessions.get(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  const st = getOrCreateState(s.slotId);
  res.json({ ...s, emulatorStatus: st.status, message: st.message, viewers: activeViewerCount(s.slotId) });
});

app.delete('/api/emulator/session/:sessionId', (req, res) => {
  const s = sessions.get(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  sessions.delete(req.params.sessionId);
  // Keep emulator warm for instant reuse
  adbShell(s.serial, ['input', 'keyevent', 'KEYCODE_HOME']).catch(() => {});
  res.json({ message: 'Session released (emulator stays warm)', sessionId: s.sessionId });
});

app.get('/api/emulator/sessions', (req, res) => {
  const list = [...sessions.values()].map((s) => ({
    ...s,
    emulatorStatus: getOrCreateState(s.slotId).status,
    viewers: activeViewerCount(s.slotId),
  }));
  const used = new Set([...sessions.values()].map((s) => s.slotId));
  res.json({
    count: list.length,
    maxConcurrent: 'unlimited',
    free: AUTO_SPAWN_SLOTS ? Math.max(1, slots.filter((s) => !used.has(s.slotId)).length) : slots.filter((s) => !used.has(s.slotId)).length,
    sessions: list,
    system: sysInfo(),
  });
});

// Controls
const KEY_MAP = {
  HOME: 'KEYCODE_HOME',
  BACK: 'KEYCODE_BACK',
  RECENT: 'KEYCODE_APP_SWITCH',
  POWER: 'KEYCODE_POWER',
  VOLUME_UP: 'KEYCODE_VOLUME_UP',
  VOLUME_DOWN: 'KEYCODE_VOLUME_DOWN',
  MENU: 'KEYCODE_MENU',
  LOCK: 'KEYCODE_SLEEP',
  WAKE: 'KEYCODE_WAKEUP',
};

function resolveSerial(sessionId) {
  const s = sessions.get(sessionId);
  return s ? s : null;
}

app.post('/api/emulator/key/:sessionId', async (req, res) => {
  const s = resolveSerial(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  const key = String(req.body?.key || '').toUpperCase();
  const code = KEY_MAP[key];
  if (!code) return res.status(400).json({ error: `Unknown key '${key}'` });
  try {
    await adbShell(s.serial, ['input', 'keyevent', code]);
    res.json({ ok: true, key });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/emulator/tap/:sessionId', async (req, res) => {
  const s = resolveSerial(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  try {
    const { w, h } = await getDeviceSize(s.serial);
    const x = Math.round(Math.max(0, Math.min(1, Number(req.body?.xFrac))) * w);
    const y = Math.round(Math.max(0, Math.min(1, Number(req.body?.yFrac))) * h);
    await adbShell(s.serial, ['input', 'tap', String(x), String(y)]);
    res.json({ ok: true, x, y });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/emulator/swipe/:sessionId', async (req, res) => {
  const s = resolveSerial(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  try {
    const { w, h } = await getDeviceSize(s.serial);
    const x1 = Math.round(Math.max(0, Math.min(1, Number(req.body?.x1Frac))) * w);
    const y1 = Math.round(Math.max(0, Math.min(1, Number(req.body?.y1Frac))) * h);
    const x2 = Math.round(Math.max(0, Math.min(1, Number(req.body?.x2Frac))) * w);
    const y2 = Math.round(Math.max(0, Math.min(1, Number(req.body?.y2Frac))) * h);
    const dur = Math.max(40, Math.min(2500, parseInt(req.body?.durationMs, 10) || 180));
    await adbShell(s.serial, ['input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(dur)]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/emulator/text/:sessionId', async (req, res) => {
  const s = resolveSerial(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  const text = String(req.body?.text ?? '').replace(/ /g, '%s');
  if (!text) return res.status(400).json({ error: 'text required' });
  try {
    await adbShell(s.serial, ['input', 'text', text]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/emulator/rotate/:sessionId', async (req, res) => {
  const s = resolveSerial(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  try {
    const next = (slotRotation.get(s.slotId) || 0) === 0 ? 1 : 0;
    await adbShell(s.serial, ['settings', 'put', 'system', 'accelerometer_rotation', '0']);
    await adbShell(s.serial, ['cmd', 'window', 'set-user-rotation', 'lock', String(next)]);
    slotRotation.set(s.slotId, next);
    sizeCache.delete(s.serial);
    res.json({ orientation: next === 0 ? 'portrait' : 'landscape' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/emulator/screenshot/:sessionId', async (req, res) => {
  const s = resolveSerial(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  try {
    const buf = await runCmd(ADB_BIN, ['-s', s.serial, 'exec-out', 'screencap', '-p'], { encoding: 'buffer' });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Disposition', `attachment; filename="emulator-slot${s.slotId}-${Date.now()}.png"`);
    res.end(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/emulator/gps/:sessionId', async (req, res) => {
  const s = resolveSerial(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  const lat = Number(req.body?.lat);
  const lng = Number(req.body?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: 'Invalid lat/lng' });
  try {
    await runCmd(ADB_BIN, ['-s', s.serial, 'emu', 'geo', 'fix', String(lng), String(lat)]);
    res.json({ ok: true, lat, lng });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/emulator/battery/:sessionId', async (req, res) => {
  const s = resolveSerial(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  const level = Number(req.body?.level);
  if (!Number.isInteger(level) || level < 0 || level > 100) return res.status(400).json({ error: 'level must be 0..100' });
  try {
    await adbShell(s.serial, ['dumpsys', 'battery', 'set', 'level', String(level)]);
    const status = level >= 100 ? 5 : level <= 20 ? 3 : 2;
    await adbShell(s.serial, ['dumpsys', 'battery', 'set', 'status', String(status)]);
    res.json({ ok: true, level, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const NET_PROFILES = {
  full: { delay: 'none', speed: 'full' },
  wifi: { delay: 'none', speed: 'full' },
  '5g': { delay: 'none', speed: 'lte' },
  '4g': { delay: 'lte', speed: 'lte' },
  '3g': { delay: 'umts', speed: 'umts' },
  edge: { delay: 'edge', speed: 'edge' },
  gprs: { delay: 'gprs', speed: 'gprs' },
  offline: { delay: 'none', speed: '0' },
};

app.post('/api/emulator/network/:sessionId', async (req, res) => {
  const s = resolveSerial(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  const profile = String(req.body?.profile || 'full').toLowerCase();
  const cfg = NET_PROFILES[profile];
  if (!cfg) return res.status(400).json({ error: `Unknown profile '${profile}'` });
  try {
    await runCmd(ADB_BIN, ['-s', s.serial, 'emu', 'network', 'delay', cfg.delay]);
    await runCmd(ADB_BIN, ['-s', s.serial, 'emu', 'network', 'speed', cfg.speed]);
    res.json({ ok: true, profile, ...cfg });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/emulator/url/:sessionId', async (req, res) => {
  const s = resolveSerial(req.params.sessionId);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  const url = req.body?.url;
  if (!url || !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Valid http(s) URL required' });
  try {
    await adbShell(s.serial, ['am', 'start', '-a', 'android.intent.action.VIEW', '-d', url]);
    res.json({ ok: true, url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- APK management (NO 50-APK limit, broadcast install supported) ----------
const storage = multer.diskStorage({
  destination: APKS_DIR,
  filename: (req, file, cb) => cb(null, `${uuidv4()}.apk`),
});
const upload = multer({
  storage,
  limits: { fileSize: 1024 * 1024 * 1024 }, // 1 GB max per APK
  fileFilter: (req, file, cb) => {
    if (!file.originalname.toLowerCase().endsWith('.apk')) {
      return cb(new Error('Only .apk files are accepted'));
    }
    cb(null, true);
  },
});

app.get('/api/upload/apks', (req, res) => {
  res.json({ apks: [...store.apks].reverse() });
});

app.post('/api/upload/apk', (req, res) => {
  upload.single('apk')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'No file provided' });
    const apkId = path.basename(req.file.filename, '.apk');
    const row = {
      id: apkId,
      filename: req.file.filename,
      original_name: req.file.originalname,
      file_size: req.file.size,
      file_path: req.file.path,
      uploaded_at: new Date().toISOString(),
    };
    store.apks.push(row);
    saveStore(store);
    addLog('apk', `Uploaded ${row.original_name} (${Math.round(row.file_size / 1024)} KB)`);
    res.status(201).json({ apkId, filename: row.original_name, size: row.file_size });
  });
});

app.post('/api/upload/apk-url', async (req, res) => {
  const { url, name } = req.body || {};
  if (!url || !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Valid http(s) URL required' });
  try {
    const resp = await fetch(url, { redirect: 'follow' });
    if (!resp.ok) return res.status(400).json({ error: `Download failed: ${resp.status}` });
    const buf = Buffer.from(await resp.arrayBuffer());
    const apkId = uuidv4();
    const filename = `${apkId}.apk`;
    const filePath = path.join(APKS_DIR, filename);
    let derived = name || path.basename(new URL(url).pathname) || 'download.apk';
    if (!derived.toLowerCase().endsWith('.apk')) derived += '.apk';
    fs.writeFileSync(filePath, buf);
    const row = {
      id: apkId,
      filename,
      original_name: derived,
      file_size: buf.length,
      file_path: filePath,
      uploaded_at: new Date().toISOString(),
    };
    store.apks.push(row);
    saveStore(store);
    res.status(201).json({ apkId, filename: derived, size: buf.length });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

async function installApkOnSerial(serial, apkPath) {
  const beforeOut = await adbShell(serial, ['pm', 'list', 'packages', '-3']).catch(() => '');
  const before = new Set(beforeOut.split(/\r?\n/).map((l) => l.replace('package:', '').trim()).filter(Boolean));
  const output = await runCmd(ADB_BIN, ['-s', serial, 'install', '-r', '-t', '-g', apkPath], { timeout: 180000 });
  const success = /Success/i.test(output);
  let packageName = null;
  let launched = false;
  if (success) {
    const afterOut = await adbShell(serial, ['pm', 'list', 'packages', '-3']).catch(() => '');
    const after = afterOut.split(/\r?\n/).map((l) => l.replace('package:', '').trim()).filter(Boolean);
    packageName = after.find((p) => !before.has(p)) || null;
    if (packageName) {
      await adbShell(serial, ['monkey', '-p', packageName, '-c', 'android.intent.category.LAUNCHER', '1']).catch(() => {});
      launched = true;
    }
  }
  return { success, package: packageName, launched, output: output.trim().slice(-400) };
}

app.post('/api/upload/install', async (req, res) => {
  const { sessionId, apkId, slotId } = req.body || {};
  let target = sessionId ? sessions.get(sessionId) : null;
  if (!target && slotId != null) target = findSlotById(slotId);
  if (!target) return res.status(404).json({ error: 'Session/Slot not found' });

  const apk = store.apks.find((a) => a.id === apkId);
  if (!apk || !fs.existsSync(apk.file_path)) return res.status(404).json({ error: 'APK not found' });

  try {
    const result = await installApkOnSerial(target.serial, apk.file_path);
    pushSlotLog(target.slotId, `APK ${apk.original_name}: ${result.success ? 'installed' : 'failed'}`);
    res.json({ ...result, apkId, sessionId: sessionId || null, slotId: target.slotId });
  } catch (err) {
    res.status(500).json({ error: 'Install failed', details: err.message });
  }
});

// Broadcast APK install across ALL live ready mobiles
app.post('/api/upload/install-all', async (req, res) => {
  const { apkId } = req.body || {};
  const apk = store.apks.find((a) => a.id === apkId);
  if (!apk || !fs.existsSync(apk.file_path)) return res.status(404).json({ error: 'APK not found' });

  const liveSlots = slots.filter((s) => getOrCreateState(s.slotId).status === 'ready');
  if (liveSlots.length === 0) {
    return res.status(400).json({ error: 'No ready mobile running yet. Start a mobile first.' });
  }

  const results = [];
  for (const s of liveSlots) {
    try {
      const r = await installApkOnSerial(s.serial, apk.file_path);
      results.push({ slotId: s.slotId, device: s.device, serial: s.serial, ...r });
    } catch (err) {
      results.push({ slotId: s.slotId, device: s.device, serial: s.serial, success: false, error: err.message });
    }
  }
  res.json({ apkId, totalTargets: liveSlots.length, results });
});

app.delete('/api/upload/apk/:apkId', (req, res) => {
  const idx = store.apks.findIndex((a) => a.id === req.params.apkId);
  if (idx === -1) return res.status(404).json({ error: 'APK not found' });
  const [removed] = store.apks.splice(idx, 1);
  try { fs.unlinkSync(removed.file_path); } catch {}
  saveStore(store);
  res.json({ deleted: removed.id });
});

// ---------- multi-tab shared stream endpoints ----------
app.get('/stream/:slotId/phone.html', (req, res) => res.sendFile(PHONE_HTML));
app.get('/stream/:slotId/', (req, res) => res.sendFile(PHONE_HTML));
app.get('/stream/:slotId/status', (req, res) => {
  const slot = findSlotById(req.params.slotId);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });
  recordViewer(slot.slotId, req);
  const st = getOrCreateState(slot.slotId);
  res.json({
    slotId: slot.slotId,
    device: slot.device,
    status: st.status,
    message: st.message,
    viewers: activeViewerCount(slot.slotId),
    logs: st.logs.slice(-5),
    system: sysInfo(),
  });
});

app.get('/stream/:slotId/frame.png', async (req, res) => {
  const slot = findSlotById(req.params.slotId);
  if (!slot) return res.status(404).end();
  recordViewer(slot.slotId, req);
  const buf = await getSharedFrame(slot);
  if (!buf) return res.status(503).end();
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'no-store');
  res.end(buf);
});

app.post('/stream/:slotId/tap', async (req, res) => {
  const slot = findSlotById(req.params.slotId);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });
  try {
    const { w, h } = await getDeviceSize(slot.serial);
    const x = Math.round(Math.max(0, Math.min(1, Number(req.body?.xFrac))) * w);
    const y = Math.round(Math.max(0, Math.min(1, Number(req.body?.yFrac))) * h);
    await adbShell(slot.serial, ['input', 'tap', String(x), String(y)]);
    res.json({ ok: true, x, y });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/stream/:slotId/swipe', async (req, res) => {
  const slot = findSlotById(req.params.slotId);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });
  try {
    const { w, h } = await getDeviceSize(slot.serial);
    const x1 = Math.round(Math.max(0, Math.min(1, Number(req.body?.x1Frac))) * w);
    const y1 = Math.round(Math.max(0, Math.min(1, Number(req.body?.y1Frac))) * h);
    const x2 = Math.round(Math.max(0, Math.min(1, Number(req.body?.x2Frac))) * w);
    const y2 = Math.round(Math.max(0, Math.min(1, Number(req.body?.y2Frac))) * h);
    const dur = Math.max(40, Math.min(2500, parseInt(req.body?.durationMs, 10) || 180));
    await adbShell(slot.serial, ['input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(dur)]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/stream/:slotId/key', async (req, res) => {
  const slot = findSlotById(req.params.slotId);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });
  const keycode = String(req.body?.keycode || '');
  if (!/^KEYCODE_[A-Z0-9_]+$/.test(keycode)) return res.status(400).json({ error: 'Invalid keycode' });
  try {
    await adbShell(slot.serial, ['input', 'keyevent', keycode]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/stream/:slotId/text', async (req, res) => {
  const slot = findSlotById(req.params.slotId);
  if (!slot) return res.status(404).json({ error: 'Slot not found' });
  const text = String(req.body?.text ?? '').replace(/ /g, '%s');
  if (!text) return res.status(400).json({ error: 'text required' });
  try {
    await adbShell(slot.serial, ['input', 'text', text]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Multi-Mobile Control Wall ----------
app.get('/multi', (req, res) => res.sendFile(MULTI_HTML));

// ---------- Built React Dashboard ----------
if (fs.existsSync(FRONTEND_DIST)) {
  app.use(express.static(FRONTEND_DIST));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/stream/')) return next();
    res.sendFile(path.join(FRONTEND_DIST, 'index.html'));
  });
}

app.listen(PORT, '0.0.0.0', () => {
  const s = sysInfo();
  addLog('server', `Running on http://localhost:${PORT} (Multi Wall: http://localhost:${PORT}/multi)`);
  addLog('server', `Hardware: ${s.cpuCount} CPUs, ${s.freeRamMB} MB free / ${s.totalRamMB} MB total RAM`);
  addLog('server', `Mode: Unlimited software slots + shared multi-tab viewer cache (${FRAME_CACHE_MS}ms)`);
});
