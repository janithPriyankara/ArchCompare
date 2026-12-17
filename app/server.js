'use strict';
// ArchCompare local engine: serves the viewer UI, stores projects, converts
// models in isolated worker processes and watches source files for changes.
// Binds to 127.0.0.1 only. No internet access is used or required.

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const VERSION = require('./package.json').version;
const APP_DIR = __dirname;
const INSTALL_DIR = path.resolve(APP_DIR, '..');
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const IS_WIN = process.platform === 'win32';
const ARGS = new Set(process.argv.slice(2));
const NO_BROWSER = ARGS.has('--no-browser');
const DEV = ARGS.has('--dev');

// ---------------------------------------------------------------- data dir
function readConfig() {
  // Written by the installer: { "dataDir": "C:\\Users\\...\\Documents\\ArchCompare Projects" }
  try { return JSON.parse(fs.readFileSync(path.join(APP_DIR, 'config.json'), 'utf8')); } catch { return {}; }
}
const CONFIG = readConfig();

function pickDataDir() {
  if (process.env.ARCHCOMPARE_DATA) return process.env.ARCHCOMPARE_DATA;
  if (CONFIG.dataDir) {
    try { fs.mkdirSync(CONFIG.dataDir, { recursive: true }); return CONFIG.dataDir; } catch {}
  }
  const local = path.join(INSTALL_DIR, 'Projects');
  try {
    fs.mkdirSync(local, { recursive: true });
    const probe = path.join(local, '.write-test');
    fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe);
    return local;
  } catch {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');
    const d = path.join(base, 'ArchCompare', 'Projects');
    fs.mkdirSync(d, { recursive: true });
    return d;
  }
}
const DATA_DIR = pickDataDir();
const STATE_DIR = CONFIG.stateDir || path.join(DATA_DIR, '.app');
fs.mkdirSync(STATE_DIR, { recursive: true });
fs.mkdirSync(path.join(STATE_DIR, 'logs'), { recursive: true });

// ---------------------------------------------------------------- logging
const LOG_FILE = path.join(STATE_DIR, 'logs', 'archcompare.log');
try { if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 5e6) fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch {}
function log(...a) {
  const line = `[${new Date().toISOString()}] ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch {}
  if (DEV || !IS_WIN) process.stdout.write(line);
}
process.on('uncaughtException', (e) => log('UNCAUGHT', e && e.stack || String(e)));
process.on('unhandledRejection', (e) => log('UNHANDLED', e && e.stack || String(e)));

// ---------------------------------------------------------------- projects
const uid = () => crypto.randomBytes(6).toString('hex');
const projects = new Map(); // id -> project object (in memory, persisted on change)

function projectDir(pid) { return path.join(DATA_DIR, pid); }
function projectFile(pid) { return path.join(projectDir(pid), 'project.json'); }

function defaultProject(name) {
  return {
    id: 'p_' + uid(), name: name || 'Untitled project', created: Date.now(), updated: Date.now(), appVersion: VERSION,
    settings: {
      latitude: 6.9, northDeg: 0, month: 3, day: 21, hour: 10.5,
      showGround: true, groundColor: '#5f7050', background: 'sky',
      quality: 'auto', logo: null, logoPos: 'bottom-right', clientTitle: '',
      leftLabelOverride: '', rightLabelOverride: '',
    },
    models: [], viewpoints: [], left: null, right: null, split: 0.5, origin: null, camera: null,
  };
}

const saveTimers = new Map();
function saveProject(p, immediate) {
  p.updated = Date.now();
  const write = () => {
    saveTimers.delete(p.id);
    const f = projectFile(p.id);
    const tmp = f + '.tmp';
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(p, null, 1));
      fs.renameSync(tmp, f);
    } catch (e) { log('save failed', p.id, e.message); }
  };
  clearTimeout(saveTimers.get(p.id));
  if (immediate) write(); else saveTimers.set(p.id, setTimeout(write, 300));
}

function loadProjects() {
  for (const d of fs.readdirSync(DATA_DIR, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue;
    const f = projectFile(d.name);
    if (!fs.existsSync(f)) continue;
    try {
      const p = JSON.parse(fs.readFileSync(f, 'utf8'));
      p.settings = Object.assign(defaultProject().settings, p.settings || {});
      for (const m of p.models) if (m.status === 'converting' || m.status === 'queued') { m.status = m.glb ? 'ready' : 'error'; m.message = m.glb ? m.message : 'Interrupted. Click Re-convert.'; }
      projects.set(p.id, p);
    } catch (e) { log('bad project file', f, e.message); }
  }
}

function publicProject(p) { return p; }
function projectSummary(p) {
  return { id: p.id, name: p.name, updated: p.updated, models: p.models.length };
}

// ---------------------------------------------------------------- events (SSE)
const clients = new Set();
let everHadClient = false;
function broadcast(ev) {
  const data = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of clients) { try { res.write(data); } catch {} }
}

// ---------------------------------------------------------------- conversion queue
const queue = [];
let active = null; // { pid, mid, child }

function modelOf(pid, mid) {
  const p = projects.get(pid);
  return p && p.models.find((m) => m.id === mid);
}

function setModel(p, m, patch) {
  Object.assign(m, patch);
  saveProject(p);
  broadcast({ type: 'model', pid: p.id, model: m });
}

function enqueue(pid, mid) {
  const p = projects.get(pid); const m = modelOf(pid, mid);
  if (!p || !m) return;
  if (queue.some((j) => j.pid === pid && j.mid === mid)) return;
  if (active && active.pid === pid && active.mid === mid) { active.again = true; return; }
  queue.push({ pid, mid });
  setModel(p, m, { status: m.glb ? m.status === 'error' ? 'queued' : 'updating' : 'queued', message: 'Waiting to convert…' });
  pump();
}

function workerMemoryMB() {
  const total = os.totalmem() / 1048576;
  return Math.max(2048, Math.min(16384, Math.floor(total * 0.6)));
}

function pump() {
  if (active || !queue.length) return;
  const job = queue.shift();
  const p = projects.get(job.pid); const m = modelOf(job.pid, job.mid);
  if (!p || !m) return pump();
  if (!fs.existsSync(m.source)) {
    setModel(p, m, { status: m.glb ? 'ready' : 'error', message: 'Source file not found: ' + m.source });
    return pump();
  }
  const version = (m.version || 0) + 1;
  const outRel = path.join('models', `${m.id}_v${version}.glb`);
  const out = path.join(projectDir(p.id), outRel);
  const tmpDir = path.join(STATE_DIR, 'tmp', `${m.id}_${version}_${uid()}`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const jobFile = path.join(STATE_DIR, 'tmp', `job_${uid()}.json`);
  fs.mkdirSync(path.dirname(jobFile), { recursive: true });
  let st; try { st = fs.statSync(m.source); } catch { st = null; }
  fs.writeFileSync(jobFile, JSON.stringify({ input: m.source, output: out, tmpDir, detail: m.detail || 1, optimize: true }));
  const prevStatus = m.glb ? 'updating' : 'converting';
  setModel(p, m, { status: prevStatus, message: 'Starting conversion…' });
  log('convert start', m.source, '->', out);

  const child = spawn(process.execPath, [`--max-old-space-size=${workerMemoryMB()}`, path.join(APP_DIR, 'lib', 'convert-worker.js'), jobFile], { windowsHide: true, cwd: APP_DIR });
  active = { pid: p.id, mid: m.id, child, again: false };
  let buf = '', result = null, errMsg = '';
  child.stdout.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'progress') { m.message = ev.msg; broadcast({ type: 'progress', pid: p.id, mid: m.id, msg: ev.msg }); }
      else if (ev.type === 'done') result = ev;
      else if (ev.type === 'error') errMsg = ev.msg;
    }
  });
  child.stderr.on('data', (d) => { errMsg += d.toString().slice(0, 2000); });
  child.on('close', (code) => {
    try { fs.unlinkSync(jobFile); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    const again = active && active.again;
    active = null;
    if (result && code === 0 && fs.existsSync(out)) {
      const old = m.glb;
      setModel(p, m, {
        status: 'ready', glb: outRel.split(path.sep).join('/'), version,
        message: result.warning || '', stats: result.stats, outSize: result.outSize, inSize: result.inSize,
        detectedUnit: result.unit || null, convertedAt: Date.now(), convertSeconds: result.seconds,
        sourceMtime: st ? st.mtimeMs : null, sourceSize: st ? st.size : null,
      });
      log('convert done', m.source, result);
      if (old && old !== m.glb) setTimeout(() => fs.unlink(path.join(projectDir(p.id), old), () => {}), 60000);
    } else {
      let msg = errMsg.trim() || `Converter exited with code ${code}`;
      if (/heap out of memory|Allocation failed|memory access out of bounds|Cannot allocate|RangeError/i.test(msg)) {
        msg = 'Ran out of memory while converting this model. Try a lower "Detail" setting, export a smaller part, or use a PC with more RAM. (' + msg.slice(0, 160) + ')';
      }
      setModel(p, m, { status: m.glb ? 'ready' : 'error', message: (m.glb ? 'Update failed, still showing previous version. ' : '') + msg });
      log('convert failed', m.source, msg);
    }
    if (again) enqueue(p.id, m.id);
    pump();
  });
}

// ---------------------------------------------------------------- live reload watchers
const watchers = new Map(); // key pid/mid -> {file, listener, timer}
function watchModel(p, m) {
  const key = p.id + '/' + m.id;
  unwatchModel(key);
  if (!m.liveReload || !m.source) return;
  const listener = (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs && cur.size === prev.size) return;
    if (!cur.size) return; // file being rewritten
    const w = watchers.get(key); if (!w) return;
    clearTimeout(w.timer);
    // wait until the exporter has finished writing (size stable for 3 s)
    const check = (lastSize) => {
      w.timer = setTimeout(() => {
        let s; try { s = fs.statSync(m.source); } catch { return; }
        if (s.size !== lastSize || Date.now() - s.mtimeMs < 2500) return check(s.size);
        if (m.sourceMtime && Math.abs(s.mtimeMs - m.sourceMtime) < 1 && s.size === m.sourceSize) return;
        log('source changed, reconverting', m.source);
        broadcast({ type: 'toast', msg: `${m.name}: change detected, updating…` });
        enqueue(p.id, m.id);
      }, 1500);
    };
    check(cur.size);
  };
  fs.watchFile(m.source, { interval: 2000 }, listener);
  watchers.set(key, { file: m.source, listener, timer: null });
}
function unwatchModel(key) {
  const w = watchers.get(key);
  if (!w) return;
  clearTimeout(w.timer);
  fs.unwatchFile(w.file, w.listener);
  watchers.delete(key);
}

// ---------------------------------------------------------------- helpers
function send(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 10e6) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('Body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJSON(req) { const b = await readBody(req); return b.length ? JSON.parse(b.toString('utf8')) : {}; }

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary', '.wasm': 'application/wasm', '.ico': 'image/x-icon', '.webp': 'image/webp', '.woff2': 'font/woff2',
};

function serveFile(req, res, file, cache) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    const headers = {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': cache ? 'public, max-age=31536000, immutable' : 'no-cache',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

function safeJoin(base, rel) {
  const p = path.resolve(base, '.' + path.sep + rel);
  if (p !== base && !p.startsWith(base + path.sep)) return null;
  return p;
}

const MODEL_EXT = ['.fbx', '.obj', '.glb', '.gltf', '.ifc', '.dae', '.3ds', '.stl', '.ply', '.dxf', '.skp', '.rvt', '.3dm', '.pln', '.x', '.blend', '.3mf'];

function pickFiles(kind) {
  return new Promise((resolve) => {
    if (!IS_WIN) return resolve({ unsupported: true });
    const filter = kind === 'image'
      ? 'Images|*.png;*.jpg;*.jpeg;*.svg;*.webp|All files|*.*'
      : '3D models (FBX, OBJ, IFC, glTF, DAE, 3DS, STL)|*.fbx;*.obj;*.ifc;*.glb;*.gltf;*.dae;*.3ds;*.stl;*.ply|All files|*.*';
    const multi = kind === 'image' ? '$false' : '$true';
    const ps = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.StartPosition = 'CenterScreen'; $owner.Opacity = 0
$owner.Show(); $owner.Activate()
$d = New-Object System.Windows.Forms.OpenFileDialog
$d.Filter = '${filter}'
$d.Multiselect = ${multi}
$d.Title = 'ArchCompare - choose ${kind === 'image' ? 'an image' : 'model file(s)'}'
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $d.FileNames -join [char]10 }
$owner.Close()`;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.on('error', () => resolve({ unsupported: true }));
    child.on('close', () => {
      const files = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      resolve(files.length ? { files } : { cancelled: true });
    });
  });
}

function revealInExplorer(target) {
  if (IS_WIN) spawn('explorer.exe', ['/select,', target], { detached: true, stdio: 'ignore' }).unref();
}

function addModel(p, file, opts = {}) {
  const ext = path.extname(file).toLowerCase();
  const base = path.basename(file, path.extname(file));
  const m = {
    id: 'm_' + uid(), name: opts.name || base.replace(/[_]+/g, ' ').trim(), label: opts.label || '',
    source: path.resolve(file), ext, status: 'queued', message: '', version: 0, glb: null,
    liveReload: opts.liveReload !== false, detail: opts.detail || 1,
    unitOverride: 'auto', offset: [0, 0, 0], rotationY: 0, upAxis: 'auto', added: Date.now(),
  };
  p.models.push(m);
  if (!p.left) p.left = m.id; else if (!p.right) p.right = m.id;
  saveProject(p);
  broadcast({ type: 'project', project: p });
  enqueue(p.id, m.id);
  watchModel(p, m);
  return m;
}

// ---------------------------------------------------------------- router
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

  // Static UI
  if (!parts.length || parts[0] !== 'api' && parts[0] !== 'files') {
    const rel = parts.length ? parts.join('/') : 'index.html';
    const f = safeJoin(PUBLIC_DIR, rel);
    if (!f) { res.writeHead(403); return res.end(); }
    return serveFile(req, res, f, false);
  }

  // Model and asset files: /files/:pid/...
  if (parts[0] === 'files') {
    const p = projects.get(parts[1]);
    if (!p) { res.writeHead(404); return res.end(); }
    const f = safeJoin(projectDir(p.id), parts.slice(2).join('/'));
    if (!f) { res.writeHead(403); return res.end(); }
    return serveFile(req, res, f, /_v\d+\.glb$/.test(f));
  }

  // API
  const [, a, b, c, d, e] = parts;
  const M = req.method;

  if (a === 'info' && M === 'GET') {
    return send(res, 200, {
      version: VERSION, platform: process.platform, dataDir: DATA_DIR, logFile: LOG_FILE, node: process.versions.node,
      cpus: os.cpus().length, totalMemGB: +(os.totalmem() / 1073741824).toFixed(1), freeMemGB: +(os.freemem() / 1073741824).toFixed(1),
      canPickFiles: IS_WIN, modelExtensions: MODEL_EXT,
    });
  }

  if (a === 'events' && M === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    clients.add(res); everHadClient = true; clearTimeout(idleTimer);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); scheduleIdleExit(); });
    return;
  }

  if (a === 'pick-file' && M === 'POST') {
    const body = await readJSON(req);
    return send(res, 200, await pickFiles(body.kind || 'model'));
  }

  if (a === 'sample' && M === 'POST') {
    const dir = [path.join(INSTALL_DIR, 'Samples'), path.join(APP_DIR, 'samples')].find((d) => fs.existsSync(d));
    if (!dir) return send(res, 404, { error: 'Sample files are not installed' });
    const p = defaultProject('Sample · Villa plot comparison');
    p.settings.clientTitle = 'Villa plot · Design options review';
    projects.set(p.id, p); saveProject(p, true);
    const items = [['01_Existing_house.fbx', 'Existing house'], ['02_Option_A_modern.obj', 'Option A: Modern'], ['03_Option_B_courtyard.fbx', 'Option B: Courtyard']];
    for (const [f, label] of items) if (fs.existsSync(path.join(dir, f))) addModel(p, path.join(dir, f), { label, liveReload: false });
    return send(res, 200, p);
  }

  if (a === 'shutdown' && M === 'POST') { send(res, 200, { ok: true }); return setTimeout(shutdown, 200); }

  if (a === 'reveal' && M === 'POST') {
    const body = await readJSON(req);
    const p = projects.get(body.pid);
    const target = body.path && p ? safeJoin(projectDir(p.id), body.path) : (p ? projectDir(p.id) : DATA_DIR);
    if (target) revealInExplorer(target);
    return send(res, 200, { ok: true, path: target });
  }

  if (a === 'projects') {
    if (!b) {
      if (M === 'GET') return send(res, 200, [...projects.values()].sort((x, y) => y.updated - x.updated).map(projectSummary));
      if (M === 'POST') {
        const body = await readJSON(req);
        const p = defaultProject((body.name || '').trim().slice(0, 120) || 'Untitled project');
        projects.set(p.id, p); saveProject(p, true);
        return send(res, 200, p);
      }
    }
    const p = projects.get(b);
    if (!p) return send(res, 404, { error: 'Project not found' });

    if (!c) {
      if (M === 'GET') return send(res, 200, publicProject(p));
      if (M === 'PATCH') {
        const body = await readJSON(req);
        for (const k of ['name', 'viewpoints', 'left', 'right', 'split', 'origin', 'camera']) if (k in body) p[k] = body[k];
        if (body.settings) Object.assign(p.settings, body.settings);
        saveProject(p);
        return send(res, 200, { ok: true });
      }
      if (M === 'DELETE') {
        for (const m of p.models) unwatchModel(p.id + '/' + m.id);
        projects.delete(p.id);
        const trash = path.join(STATE_DIR, 'deleted', p.id + '_' + Date.now());
        fs.mkdirSync(path.dirname(trash), { recursive: true });
        try { fs.renameSync(projectDir(p.id), trash); } catch (err) { log('delete move failed', err.message); }
        return send(res, 200, { ok: true });
      }
    }

    if (c === 'models') {
      if (!d && M === 'POST') {
        const body = await readJSON(req);
        const files = (body.paths || (body.path ? [body.path] : [])).map((s) => String(s).trim().replace(/^"|"$/g, ''));
        const added = [], errors = [];
        for (const f of files) {
          if (!f) continue;
          if (!fs.existsSync(f)) { errors.push('File not found: ' + f); continue; }
          if (!MODEL_EXT.includes(path.extname(f).toLowerCase())) { errors.push('Unsupported file type: ' + path.basename(f)); continue; }
          added.push(addModel(p, f, body));
        }
        return send(res, added.length ? 200 : 400, { added, errors, error: errors[0] });
      }
      if (d === 'upload' && M === 'POST') {
        // Browser drag & drop fallback: stream the file into the project (no live reload).
        const name = path.basename(url.searchParams.get('name') || 'model.glb').replace(/[^\w.\- ()]+/g, '_');
        const dir = path.join(projectDir(p.id), 'sources');
        fs.mkdirSync(dir, { recursive: true });
        const target = path.join(dir, name);
        await new Promise((resolve, reject) => {
          const ws = fs.createWriteStream(target);
          req.pipe(ws); ws.on('finish', resolve); ws.on('error', reject); req.on('error', reject);
        });
        if (url.searchParams.get('sidecar') === '1') return send(res, 200, { ok: true, path: target });
        const m = addModel(p, target, { liveReload: false });
        return send(res, 200, { added: [m] });
      }
      const m = modelOf(p.id, d);
      if (!m) return send(res, 404, { error: 'Model not found' });
      if (!e && M === 'PATCH') {
        const body = await readJSON(req);
        for (const k of ['name', 'label', 'unitOverride', 'customScale', 'offset', 'rotationY', 'upAxis', 'liveReload', 'detail']) if (k in body) m[k] = body[k];
        if ('detail' in body) enqueue(p.id, m.id);
        if ('liveReload' in body) watchModel(p, m);
        saveProject(p);
        broadcast({ type: 'model', pid: p.id, model: m });
        return send(res, 200, m);
      }
      if (!e && M === 'DELETE') {
        unwatchModel(p.id + '/' + m.id);
        p.models = p.models.filter((x) => x !== m);
        if (p.left === m.id) p.left = null;
        if (p.right === m.id) p.right = null;
        if (m.glb) fs.unlink(path.join(projectDir(p.id), m.glb), () => {});
        saveProject(p);
        broadcast({ type: 'project', project: p });
        return send(res, 200, { ok: true });
      }
      if (e === 'reconvert' && M === 'POST') { enqueue(p.id, m.id); return send(res, 200, { ok: true }); }
      if (e === 'relink' && M === 'POST') {
        const body = await readJSON(req);
        if (!body.path || !fs.existsSync(body.path)) return send(res, 400, { error: 'File not found' });
        m.source = path.resolve(body.path); m.ext = path.extname(m.source).toLowerCase();
        watchModel(p, m); enqueue(p.id, m.id);
        return send(res, 200, m);
      }
    }

    if (c === 'logo' && M === 'POST') {
      const body = await readBody(req, 30e6);
      const ext = (url.searchParams.get('ext') || '.png').toLowerCase().replace(/[^.a-z]/g, '');
      const name = 'logo_' + uid() + ext;
      fs.mkdirSync(path.join(projectDir(p.id), 'assets'), { recursive: true });
      fs.writeFileSync(path.join(projectDir(p.id), 'assets', name), body);
      p.settings.logo = 'assets/' + name;
      saveProject(p);
      return send(res, 200, { logo: p.settings.logo });
    }
    if (c === 'logo-from-path' && M === 'POST') {
      const body = await readJSON(req);
      if (!body.path || !fs.existsSync(body.path)) return send(res, 400, { error: 'File not found' });
      const ext = path.extname(body.path).toLowerCase();
      const name = 'logo_' + uid() + ext;
      fs.mkdirSync(path.join(projectDir(p.id), 'assets'), { recursive: true });
      fs.copyFileSync(body.path, path.join(projectDir(p.id), 'assets', name));
      p.settings.logo = 'assets/' + name;
      saveProject(p);
      return send(res, 200, { logo: p.settings.logo });
    }

    if (c === 'screenshot' && M === 'POST') {
      const body = await readBody(req, 200e6);
      const dir = path.join(projectDir(p.id), 'Screenshots');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
      const name = (url.searchParams.get('name') || 'view').replace(/[^\w\- ]+/g, '_').slice(0, 60) + ' ' + stamp + '.png';
      fs.writeFileSync(path.join(dir, name), body);
      return send(res, 200, { path: 'Screenshots/' + name, full: path.join(dir, name) });
    }
  }

  send(res, 404, { error: 'Unknown endpoint' });
}

// ---------------------------------------------------------------- lifecycle
let server, port, browserChild = null, idleTimer = null;
const LOCK = path.join(STATE_DIR, 'instance.json');

function scheduleIdleExit() {
  if (NO_BROWSER || DEV) return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (clients.size === 0 && everHadClient && !active && !queue.length) { log('window closed, exiting'); shutdown(); }
    else if (clients.size === 0 && everHadClient) scheduleIdleExit();
  }, 20000);
}

function shutdown() {
  for (const p of projects.values()) { clearTimeout(saveTimers.get(p.id)); saveProject(p, true); }
  try { const l = JSON.parse(fs.readFileSync(LOCK, 'utf8')); if (l.pid === process.pid) fs.unlinkSync(LOCK); } catch {}
  if (active) try { active.child.kill(); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

function findBrowser() {
  const cands = [];
  const pf = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  for (const base of pf) cands.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  for (const base of pf) cands.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  return cands.find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
}

// Give the viewer up to half of the PC's memory (min 2 GB, max 16 GB) so large models fit.
function browserHeapMB() {
  const mb = os.totalmem() / 1048576;
  return Math.max(2048, Math.min(16384, Math.floor(mb * 0.5)));
}

function openBrowser(url) {
  if (NO_BROWSER) return;
  if (!IS_WIN) { log('Open this URL in Chrome/Edge:', url); return; }
  const exe = findBrowser();
  if (!exe) {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return;
  }
  const profile = path.join(STATE_DIR, 'browser-profile');
  const args = [
    `--app=${url}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-features=Translate,msEdgeSidebarV2,msHubApps,EdgeCollections', '--ignore-gpu-blocklist',
    '--force_high_performance_gpu', '--enable-gpu-rasterization', '--disable-background-timer-throttling', '--disable-component-update', '--disable-breakpad',
    `--js-flags=--max-old-space-size=${browserHeapMB()}`, '--start-maximized', '--disable-sync', '--no-pings',
  ];
  browserChild = spawn(exe, args, { detached: false, stdio: 'ignore' });
  browserChild.on('exit', () => scheduleIdleExit());
  log('browser launched', exe);
}

function tryExisting() {
  return new Promise((resolve) => {
    let l; try { l = JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch { return resolve(null); }
    const req = http.get({ host: '127.0.0.1', port: l.port, path: '/api/info', timeout: 1500 }, (res) => {
      res.resume(); resolve(res.statusCode === 200 ? l.port : null);
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

function listen(p) {
  return new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => {
      if (req.headers.host && !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host)) { res.writeHead(403); return res.end(); }
      handle(req, res).catch((e) => { log('handler error', e.stack); try { send(res, 500, { error: e.message }); } catch {} });
    });
    s.keepAliveTimeout = 65000;
    s.once('error', reject);
    s.listen(p, '127.0.0.1', () => resolve(s));
  });
}

async function main() {
  const existing = await tryExisting();
  if (existing && !DEV) { openBrowser(`http://127.0.0.1:${existing}/`); setTimeout(() => process.exit(0), 3000); return; }
  loadProjects();
  const want = Number(process.env.ARCHCOMPARE_PORT) || 47820;
  for (let i = 0; i < 40; i++) {
    try { server = await listen(want + i); port = want + i; break; } catch {}
  }
  if (!server) { log('could not bind a port'); process.exit(1); }
  fs.writeFileSync(LOCK, JSON.stringify({ port, pid: process.pid }));
  for (const p of projects.values()) for (const m of p.models) {
    watchModel(p, m);
    // pick up edits made while the app was closed
    if (m.liveReload && m.glb && fs.existsSync(m.source)) {
      const s = fs.statSync(m.source);
      if (m.sourceMtime && (Math.abs(s.mtimeMs - m.sourceMtime) > 1 || s.size !== m.sourceSize)) enqueue(p.id, m.id);
    }
  }
  log(`ArchCompare ${VERSION} on http://127.0.0.1:${port}/  data: ${DATA_DIR}`);
  openBrowser(`http://127.0.0.1:${port}/`);
  if (!NO_BROWSER && !DEV) {
    // If the window never connects (blocked browser etc.), keep running so the user can open the URL manually.
  }
}

main();

module.exports = { addModel };
