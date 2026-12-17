import { SplitViewer, UNIT_SCALE } from './viewer.js';

// ------------------------------------------------------------------ utils
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtMB = (b) => b == null ? '' : b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB';
const fmtTris = (t) => t == null ? '' : t >= 1e6 ? (t / 1e6).toFixed(2) + 'M' : t >= 1e3 ? Math.round(t / 1e3) + 'k' : String(t);
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
const store = {
  get(k) { try { return localStorage.getItem('ac.' + k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('ac.' + k, v); } catch {} },
};

async function api(method, url, body, raw) {
  const opt = { method, headers: {} };
  if (body !== undefined) {
    if (raw) opt.body = body;
    else { opt.body = JSON.stringify(body); opt.headers['Content-Type'] = 'application/json'; }
  }
  const res = await fetch('/api/' + url, opt);
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
  return data;
}

function toast(msg, opts = {}) {
  const el = document.createElement('div');
  el.className = 'toast' + (opts.error ? ' err' : '');
  el.innerHTML = `<span>${esc(msg)}</span>`;
  if (opts.action) {
    const b = document.createElement('button');
    b.textContent = opts.action.label;
    b.onclick = () => { opts.action.run(); el.remove(); };
    el.appendChild(b);
  }
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), opts.ms || (opts.error ? 9000 : 3800));
}

function prompt2(title, value = '', okLabel = 'OK') {
  const dlg = $('#promptDlg');
  $('#promptTitle').textContent = title;
  $('#promptInput').value = value;
  $('#promptOk').textContent = okLabel;
  dlg.showModal();
  setTimeout(() => { $('#promptInput').focus(); $('#promptInput').select(); }, 30);
  return new Promise((resolve) => {
    dlg.onclose = () => resolve(dlg.returnValue === 'ok' ? $('#promptInput').value.trim() : null);
  });
}

// ------------------------------------------------------------------ state
const state = {
  info: null, projects: [], project: null,
  sideStatus: { L: null, R: null },
  activeView: -1,
};
let viewer;

const P = () => state.project;
const modelById = (id) => P() && P().models.find((m) => m.id === id);
const patchProject = debounce((body) => P() && api('PATCH', `projects/${P().id}`, body).catch((e) => toast(e.message, { error: true })), 350);
const patchSettings = debounce(() => P() && api('PATCH', `projects/${P().id}`, { settings: P().settings }).catch(() => {}), 350);

// ------------------------------------------------------------------ boot
async function boot() {
  try {
    viewer = new SplitViewer($('#view'));
  } catch (e) {
    document.body.innerHTML = `<div style="padding:40px;font:15px Segoe UI,sans-serif;color:#eee;background:#15171b;height:100%">
      <h2>3D graphics could not be started</h2><p>WebGL is not available. Please update the graphics driver, or make sure hardware acceleration is enabled in Edge (Settings › System).</p><pre>${esc(e.message)}</pre></div>`;
    return;
  }
  window.__viewer = viewer;
  state.info = await api('GET', 'info');
  if (!state.info.canPickFiles) $('#addModelBtn').title = 'File dialog is only available on Windows: paste a path or drag & drop';
  $('#aboutLine').textContent = `ArchCompare ${state.info.version} · projects: ${state.info.dataDir} · log: ${state.info.logFile}`;
  wireUI();
  wireViewer();
  connectEvents();
  await refreshProjects();
  const last = store.get('lastProject');
  const pick = state.projects.find((p) => p.id === last) || state.projects[0];
  if (pick) await openProject(pick.id);
  else showEmpty();
  updateQualityLine();
}

function connectEvents() {
  const es = new EventSource('/api/events');
  es.onmessage = (e) => {
    let ev; try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.type === 'toast') toast(ev.msg);
    if (!P()) return;
    if (ev.type === 'model' && ev.pid === P().id) onModelUpdate(ev.model);
    else if (ev.type === 'progress' && ev.pid === P().id) {
      const m = modelById(ev.mid); if (m) { m.message = ev.msg; renderModelMsg(m); updateSideStatus(); }
    } else if (ev.type === 'project' && ev.project.id === P().id) {
      const keepCam = P().camera;
      state.project = ev.project; state.project.camera = keepCam;
      renderAll(); syncSides();
    }
  };
}

async function refreshProjects() {
  state.projects = await api('GET', 'projects');
  const sel = $('#projectSelect');
  sel.innerHTML = state.projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('') + '<option value="__new">+ New project…</option>';
  if (P()) sel.value = P().id;
}

function showEmpty() {
  state.project = null;
  $('#empty').hidden = false;
  $('#emptyTitle').textContent = 'Compare design options side by side';
  $('#emptyText').textContent = 'Create a project for a property, add the existing model and the new design options, then drag the divider to compare them live.';
  $('#emptyPrimary').textContent = 'Create a project';
  $('#emptySecondary').hidden = false;
  $('#emptyPrimary').onclick = newProject;
  $('#emptySecondary').onclick = openSample;
  renderAll();
}

async function newProject() {
  const name = await prompt2('New project: property or client name', '', 'Create');
  if (!name) { await refreshProjects(); return; }
  const p = await api('POST', 'projects', { name });
  await refreshProjects();
  await openProject(p.id);
  toast('Project created. Add the existing model and the new options.');
}

async function openSample() {
  try {
    const p = await api('POST', 'sample');
    await refreshProjects();
    await openProject(p.id);
  } catch (e) { toast(e.message, { error: true }); }
}

async function openProject(pid) {
  const p = await api('GET', `projects/${pid}`);
  state.project = p;
  state.activeView = -1;
  store.set('lastProject', pid);
  $('#projectSelect').value = pid;
  viewer.origin = p.origin || null;
  viewer.split = p.split ?? 0.5;
  viewer.setSettings(p.settings);
  viewer.applyQuality(p.settings.quality || 'auto');
  for (const k of ['L', 'R']) viewer.show(k, null);
  viewer.models.clear();
  if (p.camera) viewer.flyTo(p.camera.pos, p.camera.target, 0);
  state.needFrame = !p.camera;
  renderAll();
  syncSides();
}

// ------------------------------------------------------------------ side handling
function transformFor(m) {
  const key = m.id + ':' + m.version;
  let unitScale;
  if (m.unitOverride === 'custom') unitScale = +m.customScale > 0 ? +m.customScale : 1;
  else if (m.unitOverride && m.unitOverride !== 'auto') unitScale = UNIT_SCALE[m.unitOverride];
  else if (m.detectedUnit) unitScale = m.detectedUnit;
  else {
    const b = viewer.fileBounds(key);
    unitScale = 1;
    if (b && !b.isEmpty()) {
      const s = b.max.clone().sub(b.min); const d = Math.max(s.x, s.y, s.z);
      unitScale = d > 5000 ? 0.001 : d > 600 ? 0.01 : 1;
    }
    m._guessedUnit = unitScale;
  }
  return { unitScale, offset: m.offset || [0, 0, 0], rotationY: m.rotationY || 0, upAxis: m.upAxis || 'auto' };
}

function entryFor(m) {
  if (!m || !m.glb) return null;
  return { key: m.id + ':' + m.version, url: `/files/${P().id}/${m.glb}`, name: m.name, transform: transformFor(m), getTransform: () => transformFor(m), mid: m.id };
}

const sideLoads = { L: null, R: null };
async function syncSides() {
  if (!P()) return;
  for (const side of ['L', 'R']) {
    const id = side === 'L' ? P().left : P().right;
    const m = modelById(id);
    const e = entryFor(m);
    const sd = viewer.sides[side];
    if (!e) {
      if (sd.modelKey || sd.loadingKey) viewer.show(side, null);
      state.sideStatus[side] = null;
      continue;
    }
    if (sd.modelKey === e.key || sd.loadingKey === e.key) {
      if (sd.modelKey === e.key) viewer.applyTransform(side, transformFor(m));
      continue;
    }
    loadSide(side, m, e);
  }
  updateSideStatus();
  updateLabels();
}

async function loadSide(side, m, e) {
  const token = {};
  sideLoads[side] = token;
  state.sideStatus[side] = { title: `Loading ${m.name}`, msg: 'Reading model…', pct: null };
  updateSideStatus();
  const t0 = performance.now();
  try {
    await viewer.show(side, e, (pr) => {
      if (sideLoads[side] !== token) return;
      if (pr.stage === 'download') state.sideStatus[side] = { title: `Loading ${m.name}`, msg: `${fmtMB(pr.loaded)} of ${fmtMB(pr.total)}`, pct: pr.loaded / pr.total };
      else state.sideStatus[side] = { title: `Loading ${m.name}`, msg: 'Preparing geometry…', pct: null };
      updateSideStatus();
    });
    if (sideLoads[side] !== token) return;
    // units may need the loaded bounds
    viewer.applyTransform(side, transformFor(m));
    if (!P().origin) {
      const b = viewer.rawBounds(side);
      if (b && !b.isEmpty()) {
        const c = b.getCenter(b.min.clone());
        P().origin = [round2(c.x), round2(b.min.y), round2(c.z)];
        viewer.setOrigin(P().origin);
        api('PATCH', `projects/${P().id}`, { origin: P().origin }).catch(() => {});
      }
    }
    if (state.needFrame || viewer.cameraLost()) { state.needFrame = false; viewer.frameAll(false); }
    state.sideStatus[side] = null;
    renderModels();
    const secs = (performance.now() - t0) / 1000;
    if (secs > 4) toast(`${m.name} loaded in ${secs.toFixed(1)} s`);
  } catch (err) {
    if (sideLoads[side] !== token) return;
    state.sideStatus[side] = { title: `Could not show ${m.name}`, msg: err.message, error: true };
    console.error(err);
  }
  updateSideStatus();
  updateLabels();
}
const round2 = (v) => Math.round(v * 100) / 100;

function onModelUpdate(nm) {
  const p = P();
  const i = p.models.findIndex((m) => m.id === nm.id);
  if (i < 0) { p.models.push(nm); renderAll(); syncSides(); return; }
  const old = p.models[i];
  p.models[i] = nm;
  if (old.version !== nm.version && nm.status === 'ready' && old.glb) {
    const shown = p.left === nm.id || p.right === nm.id;
    if (shown) toast(`${nm.name} was updated: showing the new version`);
    viewer.evict(nm.id + ':');
  }
  if (old.status !== nm.status && nm.status === 'error') toast(`${nm.name}: ${nm.message}`, { error: true });
  if (old.status !== 'ready' && nm.status === 'ready' && !old.glb) {
    if (nm.message) toast(`${nm.name}: ${nm.message}`);
  }
  renderModels(); renderPickers();
  syncSides();
}

function updateSideStatus() {
  for (const side of ['L', 'R']) {
    const el = $('#status' + side);
    const id = P() ? (side === 'L' ? P().left : P().right) : null;
    const m = modelById(id);
    let st = state.sideStatus[side];
    if (!st && m && !m.glb) {
      st = m.status === 'error'
        ? { title: `${m.name} could not be converted`, msg: m.message, error: true }
        : { title: `Converting ${m.name}`, msg: m.message || 'Waiting…', pct: null };
    }
    if (!st && P() && P().models.length && !m) st = { title: 'No model selected', msg: `Choose a model for the ${side === 'L' ? 'left' : 'right'} side in the top bar.` };
    const visible = !!st && (viewer.mode === 'split' || viewer.mode === side);
    el.classList.toggle('show', visible);
    if (st) {
      el.innerHTML = `<b>${esc(st.title)}</b>${esc(st.msg || '')}` + (st.error ? '' : `<div class="bar ${st.pct == null ? 'indef' : ''}"><i style="width:${st.pct == null ? '' : Math.round(st.pct * 100) + '%'}"></i></div>`);
    }
  }
  positionOverlays();
}

// ------------------------------------------------------------------ overlays / divider
function positionOverlays() {
  const W = $('#stage').clientWidth;
  const split = viewer.split;
  const mode = viewer.mode;
  const div = $('#divider');
  div.style.display = mode === 'split' ? '' : 'none';
  div.style.left = (split * 100) + '%';
  const lL = $('#labelL'), lR = $('#labelR');
  lL.style.display = mode === 'R' ? 'none' : '';
  lR.style.display = mode === 'L' ? 'none' : '';
  if (mode === 'split') {
    lL.style.opacity = split * W < 140 ? 0 : 1;
    lR.style.opacity = (1 - split) * W < 140 ? 0 : 1;
    lL.style.maxWidth = Math.max(0, split * W - 40) + 'px';
    lR.style.maxWidth = Math.max(0, (1 - split) * W - 40) + 'px';
  } else { lL.style.opacity = 1; lR.style.opacity = 1; lL.style.maxWidth = lR.style.maxWidth = '60%'; }
  const sL = $('#statusL'), sR = $('#statusR');
  if (mode === 'split') { sL.style.left = (split * 50) + '%'; sR.style.left = (50 + split * 50) + '%'; }
  else { sL.style.left = '50%'; sR.style.left = '50%'; }
}

function labelText(side) {
  const p = P(); if (!p) return '';
  const ov = side === 'L' ? p.settings.leftLabelOverride : p.settings.rightLabelOverride;
  if (ov) return ov;
  const m = modelById(side === 'L' ? p.left : p.right);
  return m ? (m.label || m.name) : '-';
}

function updateLabels() {
  $('#labelL span').textContent = labelText('L');
  $('#labelR span').textContent = labelText('R');
  const p = P();
  const st = p ? p.settings : {};
  const t = $('#stageTitle');
  t.textContent = st.clientTitle || '';
  t.classList.toggle('show', !!st.clientTitle);
  const logo = $('#stageLogo');
  if (p && st.logo) { logo.src = `/files/${p.id}/${st.logo}`; logo.className = 'show ' + (st.logoPos || 'bottom-right'); }
  else logo.className = '';
  // keep title clear of a bottom-centre logo
  positionOverlays();
}

function setSplit(f, save = true) {
  viewer.split = Math.min(1, Math.max(0, f));
  viewer.requestRender(true);
  positionOverlays();
  if (save && P()) { P().split = viewer.split; patchProject({ split: viewer.split }); }
}

function setMode(mode) {
  viewer.mode = mode;
  $$('#modeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  viewer.requestRender(true);
  updateSideStatus();
}

function swapSides() {
  const p = P(); if (!p) return;
  [p.left, p.right] = [p.right, p.left];
  // swap loaded scenes without reloading
  const L = viewer.sides.L, R = viewer.sides.R;
  const lk = L.modelKey, rk = R.modelKey;
  const lm = modelById(p.left), rm = modelById(p.right);
  viewer.show('L', null); viewer.show('R', null);
  if (rk && lm) viewer.show('L', entryFor(lm));
  if (lk && rm) viewer.show('R', entryFor(rm));
  api('PATCH', `projects/${p.id}`, { left: p.left, right: p.right });
  renderPickers(); renderModels(); syncSides();
}

let revealAnim = null;
function revealAnimation() {
  if (revealAnim) { cancelAnimationFrame(revealAnim); revealAnim = null; return; }
  setMode('split');
  const t0 = performance.now(), dur = 3600;
  const step = (now) => {
    const k = Math.min(1, (now - t0) / dur);
    // 0.5 -> 1 -> 0 -> 0.5 with easing
    let f;
    if (k < 0.3) f = 0.5 + 0.5 * ease(k / 0.3);
    else if (k < 0.75) f = 1 - ease((k - 0.3) / 0.45);
    else f = 0.5 * ease((k - 0.75) / 0.25);
    setSplit(f, false);
    if (k < 1) revealAnim = requestAnimationFrame(step); else { revealAnim = null; setSplit(0.5); }
  };
  revealAnim = requestAnimationFrame(step);
}
const ease = (x) => x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;

// ------------------------------------------------------------------ rendering UI
function renderAll() {
  const p = P();
  $('#empty').hidden = !!(p && p.models.length);
  if (p && !p.models.length) {
    $('#emptyTitle').textContent = p.name;
    $('#emptyText').textContent = 'Add the existing model and the new design options for this property. FBX, OBJ, IFC, glTF/GLB, DAE, 3DS and STL files are supported.';
    $('#emptyPrimary').textContent = 'Add model files…';
    $('#emptyPrimary').onclick = addModelsDialog;
    $('#emptySecondary').hidden = true;
  }
  renderPickers(); renderModels(); renderViews(); renderSun(); renderDisplay(); updateLabels(); updateSideStatus();
}

function renderPickers() {
  const p = P();
  for (const [sel, key] of [['#leftSelect', 'left'], ['#rightSelect', 'right']]) {
    const s = $(sel);
    if (!p) { s.innerHTML = ''; s.disabled = true; continue; }
    s.disabled = false;
    s.innerHTML = '<option value="">(none)</option>' + p.models.map((m) => `<option value="${m.id}">${esc(m.label || m.name)}${m.status !== 'ready' ? (m.status === 'error' ? '  ⚠' : '  …') : ''}</option>`).join('');
    s.value = p[key] || '';
  }
}

function modelCard(m) {
  const p = P();
  const onL = p.left === m.id, onR = p.right === m.id;
  const st = m.status || 'queued';
  const badgeTxt = { ready: 'Ready', converting: 'Converting', queued: 'Queued', updating: 'Updating', error: 'Error' }[st] || st;
  const stats = m.stats ? `${fmtTris(m.stats.triangles)} triangles · ${fmtMB(m.outSize)} optimized` + (m.inSize ? ` (from ${fmtMB(m.inSize)})` : '') : '';
  const guessed = m._guessedUnit ? ` (guessed ${Object.keys(UNIT_SCALE).find((k) => UNIT_SCALE[k] === m._guessedUnit) || ''})` : m.detectedUnit ? ` (from file: ${unitName(m.detectedUnit)})` : '';
  const live = m.source && !/[\\/]sources[\\/]/.test(m.source);
  return `<div class="model ${onL ? 'on-L' : ''} ${onR ? 'on-R' : ''}" data-mid="${m.id}">
    <div class="model-head">
      <span class="name" title="Click to rename">${esc(m.name)}</span>
      <span class="badge ${st}">${st === 'converting' || st === 'queued' || st === 'updating' ? '<span class="spin"></span> ' : ''}${badgeTxt}</span>
    </div>
    <div class="model-sub" title="${esc(m.source)}">${esc(m.source)}</div>
    <div class="model-msg ${st === 'error' ? 'err' : ''}" ${m.message && st !== 'ready' || st === 'error' || (m.message && /skipped|failed/i.test(m.message)) ? '' : 'hidden'}>${esc(m.message || '')}</div>
    <div class="model-row">
      <button class="sideL ${onL ? 'on' : ''}" data-act="left" title="Show on the left">Left</button>
      <button class="sideR ${onR ? 'on' : ''}" data-act="right" title="Show on the right">Right</button>
      <span class="grow"></span>
      <button data-act="reconvert" title="Convert again from the source file">↻</button>
      <button data-act="relink" title="Point to a different source file">Relink</button>
      <button data-act="remove" class="danger" title="Remove from project">✕</button>
    </div>
    <details ${m._open ? 'open' : ''}>
      <summary>Label, units &amp; alignment</summary>
      <div class="settings">
        <div class="full"><label>Label shown to the client</label><input data-k="label" value="${esc(m.label || '')}" placeholder="e.g. Existing · Option A · Option B"></div>
        <div><label>Units${esc(guessed)}</label><select data-k="unitOverride">
          ${['auto', 'm', 'cm', 'mm', 'in', 'ft', 'custom'].map((u) => `<option value="${u}" ${m.unitOverride === u ? 'selected' : ''}>${{ auto: 'Automatic', m: 'Metres', cm: 'Centimetres', mm: 'Millimetres', in: 'Inches', ft: 'Feet', custom: 'Custom scale…' }[u]}</option>`).join('')}
        </select>${m.unitOverride === 'custom' ? `<input type="number" step="any" data-k="customScale" value="${m.customScale || 1}" title="Metres per file unit" style="margin-top:5px">` : ''}</div>
        <div><label>Up axis</label><select data-k="upAxis"><option value="auto" ${m.upAxis !== 'z' ? 'selected' : ''}>Y up (standard)</option><option value="z" ${m.upAxis === 'z' ? 'selected' : ''}>Z up (rotate)</option></select></div>
        <div class="full"><label>Offset X · Y (height) · Z, metres</label><div class="trio">
          ${[0, 1, 2].map((i) => `<input type="number" step="0.05" data-k="offset" data-i="${i}" value="${(m.offset || [0, 0, 0])[i]}">`).join('')}
        </div></div>
        <div><label>Rotation°</label><input type="number" step="0.5" data-k="rotationY" value="${m.rotationY || 0}"></div>
        <div><label>Detail</label><select data-k="detail">
          <option value="1" ${(m.detail || 1) == 1 ? 'selected' : ''}>Full</option>
          <option value="0.5" ${m.detail == 0.5 ? 'selected' : ''}>50% (lighter)</option>
          <option value="0.25" ${m.detail == 0.25 ? 'selected' : ''}>25% (lightest)</option>
        </select></div>
        <div class="full"><label class="check"><input type="checkbox" data-k="liveReload" ${m.liveReload && live ? 'checked' : ''} ${live ? '' : 'disabled'}> Live update when the source file changes${live ? '' : ' (not available for dropped files)'}</label></div>
        <div class="stats">${esc(sizeText(m))}${esc(stats)}${m.convertSeconds ? ` · converted in ${m.convertSeconds.toFixed(1)} s` : ''}</div>
      </div>
    </details>
  </div>`;
}
function sizeText(m) {
  const key = m.id + ':' + m.version;
  const b = viewer.fileBounds(key);
  if (!b || b.isEmpty()) return '';
  const t = transformFor(m);
  const s = b.max.clone().sub(b.min).multiplyScalar(t.unitScale);
  const dims = t.upAxis === 'z' ? [s.x, s.z, s.y] : [s.x, s.y, s.z];
  return `Size ${dims[0].toFixed(1)} × ${dims[2].toFixed(1)} m, ${dims[1].toFixed(1)} m high · `;
}
const unitName = (u) => ({ 1: 'metres', 0.01: 'centimetres', 0.001: 'millimetres', 0.0254: 'inches', 0.3048: 'feet' }[u] || `${u} m`);

function renderModels() {
  const p = P();
  const list = $('#modelList');
  if (!p) { list.innerHTML = ''; return; }
  // keep open state
  $$('.model', list).forEach((el) => { const m = modelById(el.dataset.mid); if (m) m._open = el.querySelector('details').open; });
  list.innerHTML = p.models.map(modelCard).join('') || '<p class="hint">No models yet.</p>';
}
function renderModelMsg(m) {
  const el = $(`.model[data-mid="${m.id}"] .model-msg`);
  if (el && m.status !== 'ready') { el.hidden = false; el.textContent = m.message || ''; }
}

function renderViews() {
  const p = P();
  const list = $('#viewList');
  if (!p) { list.innerHTML = ''; return; }
  list.innerHTML = p.viewpoints.map((v, i) => `<div class="vp ${i === state.activeView ? 'active' : ''}" data-i="${i}">
      <img src="${v.thumb || ''}" alt="">
      <div class="vp-name"><span class="vp-num">${i + 1}</span><input value="${esc(v.name)}" data-i="${i}"></div>
      <div class="vp-btns"><button data-act="up" title="Move up">▲</button><button data-act="down" title="Move down">▼</button></div>
      <div class="vp-btns"><button data-act="update" title="Replace with current camera">⟳</button><button data-act="del" title="Delete">✕</button></div>
    </div>`).join('') || '<p class="hint">No saved views yet.</p>';
}

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MDAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
function dayOfYear(m, d) { let n = 0; for (let i = 0; i < m - 1; i++) n += MDAYS[i]; return n + d - 1; }
function fromDayOfYear(n) { let m = 0; while (n >= MDAYS[m]) { n -= MDAYS[m]; m++; } return [m + 1, n + 1]; }
function fmtHour(h) { const hh = Math.floor(h), mm = Math.round((h - hh) * 60); return `${String(hh).padStart(2, '0')}:${String(mm % 60).padStart(2, '0')}`; }

function renderSun() {
  const p = P(); if (!p) return;
  const s = p.settings;
  $('#hourIn').value = s.hour; $('#hourOut').textContent = fmtHour(s.hour);
  $('#dayIn').value = dayOfYear(s.month, s.day); $('#dateOut').textContent = `${s.day} ${MONTH[s.month - 1]}`;
  $('#latIn').value = s.latitude; $('#northIn').value = s.northDeg;
}

function renderDisplay() {
  const p = P(); if (!p) return;
  const s = p.settings;
  $('#qualityIn').value = s.quality || 'auto';
  $('#bgIn').value = s.background || 'sky';
  $('#groundIn').checked = s.showGround !== false;
  $('#groundColorIn').value = s.groundColor || '#8a9a7b';
  $('#titleIn').value = s.clientTitle || '';
  $('#leftLabelIn').value = s.leftLabelOverride || '';
  $('#rightLabelIn').value = s.rightLabelOverride || '';
  $('#logoPosIn').value = s.logoPos || 'bottom-right';
}

function updateQualityLine() {
  const g = viewer.gpu;
  const tierName = { high: 'High', balanced: 'Balanced', low: 'Performance' }[viewer.tier];
  $('#gpuLine').textContent = `Detected: ${g.name} (${g.kind}). Using ${tierName}${viewer.qualityMode === 'auto' ? ' automatically' : ''}.`;
}

// ------------------------------------------------------------------ actions
async function addModelsDialog() {
  if (!P()) { await newProject(); if (!P()) return; }
  if (!state.info.canPickFiles) { $('#pathInput').focus(); toast('Paste the full path of a model file, or drag & drop files onto the view.'); return; }
  const r = await api('POST', 'pick-file', { kind: 'model' });
  if (r.files) await addPaths(r.files);
}

async function addPaths(paths) {
  try {
    const r = await api('POST', `projects/${P().id}/models`, { paths });
    for (const m of r.added) if (!P().models.find((x) => x.id === m.id)) P().models.push(m);
    if (r.errors && r.errors.length) toast(r.errors.join(' · '), { error: true });
    if (r.added.length) toast(`Converting ${r.added.length} model${r.added.length > 1 ? 's' : ''}… you can keep working.`);
    const fresh = await api('GET', `projects/${P().id}`);
    state.project.models = fresh.models; state.project.left = fresh.left; state.project.right = fresh.right;
    renderAll(); syncSides();
  } catch (e) { toast(e.message, { error: true }); }
}

async function uploadFiles(files) {
  if (!P()) { await newProject(); if (!P()) return; }
  const isModel = (f) => /\.(fbx|obj|ifc|glb|gltf|dae|3ds|stl|ply|dxf|skp|rvt|3dm|pln)$/i.test(f.name);
  const sidecars = files.filter((f) => !isModel(f));
  const models = files.filter(isModel);
  if (!models.length) { toast('No model files found in what you dropped.', { error: true }); return; }
  for (const f of sidecars) await fetch(`/api/projects/${P().id}/models/upload?sidecar=1&name=${encodeURIComponent(f.name)}`, { method: 'POST', body: f });
  for (const f of models) {
    toast(`Copying ${f.name} (${fmtMB(f.size)})…`);
    const r = await fetch(`/api/projects/${P().id}/models/upload?name=${encodeURIComponent(f.name)}`, { method: 'POST', body: f });
    if (!r.ok) toast(`Could not add ${f.name}`, { error: true });
  }
  const fresh = await api('GET', `projects/${P().id}`);
  Object.assign(state.project, { models: fresh.models, left: fresh.left, right: fresh.right });
  renderAll(); syncSides();
  if (state.info.canPickFiles) toast('Tip: use "Add model files…" instead of drag & drop to get live updates when files are re-exported.', { ms: 7000 });
}

async function modelAction(mid, act) {
  const p = P(); const m = modelById(mid);
  if (!m) return;
  if (act === 'left' || act === 'right') {
    p[act] = p[act] === mid ? null : mid;
    await api('PATCH', `projects/${p.id}`, { [act]: p[act] });
    renderPickers(); renderModels(); syncSides();
  } else if (act === 'reconvert') {
    await api('POST', `projects/${p.id}/models/${mid}/reconvert`);
  } else if (act === 'relink') {
    let path = null;
    if (state.info.canPickFiles) { const r = await api('POST', 'pick-file', { kind: 'model' }); path = r.files && r.files[0]; }
    else path = await prompt2('New source file path', m.source, 'Relink');
    if (path) await api('POST', `projects/${p.id}/models/${mid}/relink`, { path }).catch((e) => toast(e.message, { error: true }));
  } else if (act === 'remove') {
    if (!confirm(`Remove "${m.name}" from this project? (The original file is not touched.)`)) return;
    await api('DELETE', `projects/${p.id}/models/${mid}`);
    p.models = p.models.filter((x) => x.id !== mid);
    if (p.left === mid) p.left = null;
    if (p.right === mid) p.right = null;
    viewer.evict(mid + ':');
    renderAll(); syncSides();
  }
}

const saveModelField = debounce((mid, body) => api('PATCH', `projects/${P().id}/models/${mid}`, body).catch((e) => toast(e.message, { error: true })), 400);

function onModelField(el) {
  const card = el.closest('.model'); const m = modelById(card.dataset.mid); if (!m) return;
  const k = el.dataset.k;
  let v;
  if (k === 'offset') { m.offset = (m.offset || [0, 0, 0]).slice(); m.offset[+el.dataset.i] = parseFloat(el.value) || 0; v = m.offset; }
  else if (k === 'rotationY') v = m.rotationY = parseFloat(el.value) || 0;
  else if (k === 'liveReload') v = m.liveReload = el.checked;
  else if (k === 'customScale') v = m.customScale = parseFloat(el.value) || 1;
  else if (k === 'detail') {
    v = m.detail = parseFloat(el.value);
    toast(`Re-converting ${m.name} at ${Math.round(v * 100)}% detail…`);
  } else v = m[k] = el.value;
  if (k === 'unitOverride') { m.unitOverride = el.value; delete m._guessedUnit; setTimeout(renderModels, 0); }
  if (k === 'unitOverride' || k === 'upAxis' || k === 'offset' || k === 'rotationY' || k === 'customScale') {
    for (const side of ['L', 'R']) if ((side === 'L' ? P().left : P().right) === m.id) viewer.applyTransform(side, transformFor(m));
  }
  if (k === 'label') { renderPickers(); updateLabels(); }
  saveModelField(m.id, { [k]: v });
}

async function addViewpoint() {
  const p = P(); if (!p) return;
  const name = `View ${p.viewpoints.length + 1}`;
  const v = { id: 'v' + Date.now().toString(36), name, ...viewer.getView(), thumb: viewer.thumbnail(200), mode: viewer.mode, split: viewer.split };
  p.viewpoints.push(v);
  state.activeView = p.viewpoints.length - 1;
  await api('PATCH', `projects/${p.id}`, { viewpoints: p.viewpoints });
  renderViews();
  toast(`Saved "${name}". Rename it in the Views tab.`);
}

function goView(i) {
  const p = P(); if (!p || !p.viewpoints.length) return;
  i = ((i % p.viewpoints.length) + p.viewpoints.length) % p.viewpoints.length;
  const v = p.viewpoints[i];
  state.activeView = i;
  viewer.flyTo(v.pos, v.target, 1400);
  renderViews();
  if (document.body.classList.contains('presenting')) flashHint(`${i + 1} / ${p.viewpoints.length} · ${v.name}`);
}

async function screenshot() {
  if (!P()) return;
  toast('Rendering 4K screenshot…');
  await new Promise((r) => setTimeout(r, 50));
  const width = 3840;
  const c = await viewer.capture(width);
  const ctx = c.getContext('2d');
  const k = c.width / $('#stage').clientWidth;
  const mode = viewer.mode;
  // divider
  if (mode === 'split') {
    const x = Math.round(c.width * viewer.split);
    ctx.fillStyle = 'rgba(255,255,255,.95)';
    ctx.fillRect(x - Math.round(1.5 * k), 0, Math.round(3 * k), c.height);
  }
  // labels
  const drawLabel = (text, small, x, right, color) => {
    ctx.font = `600 ${Math.round(18 * k)}px "Segoe UI", sans-serif`;
    const tw = ctx.measureText(text).width;
    ctx.font = `700 ${Math.round(10 * k)}px "Segoe UI", sans-serif`;
    const sw = ctx.measureText(small.toUpperCase()).width;
    const w = Math.max(tw, sw) + 28 * k, h = 52 * k, y = 16 * k;
    const bx = right ? x - w : x;
    ctx.fillStyle = 'rgba(14,16,20,.66)';
    roundRect(ctx, bx, y, w, h, 8 * k); ctx.fill();
    ctx.textAlign = right ? 'right' : 'left';
    const tx = right ? bx + w - 14 * k : bx + 14 * k;
    ctx.fillStyle = color; ctx.font = `700 ${Math.round(10 * k)}px "Segoe UI", sans-serif`;
    ctx.fillText(small.toUpperCase(), tx, y + 20 * k);
    ctx.fillStyle = '#fff'; ctx.font = `600 ${Math.round(18 * k)}px "Segoe UI", sans-serif`;
    ctx.fillText(text, tx, y + 42 * k);
  };
  if (mode !== 'R') drawLabel(labelText('L'), 'Left', 16 * k, false, '#e3a84a');
  if (mode !== 'L') drawLabel(labelText('R'), 'Right', c.width - 16 * k, true, '#9cc3f0');
  const st = P().settings;
  if (st.clientTitle) {
    ctx.font = `600 ${Math.round(16 * k)}px "Segoe UI", sans-serif`;
    const tw = ctx.measureText(st.clientTitle).width + 32 * k;
    ctx.fillStyle = 'rgba(14,16,20,.6)';
    roundRect(ctx, c.width / 2 - tw / 2, c.height - 54 * k, tw, 36 * k, 8 * k); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.fillText(st.clientTitle, c.width / 2, c.height - 30 * k);
  }
  const logo = $('#stageLogo');
  if (logo.classList.contains('show') && logo.complete && logo.naturalWidth) {
    const lh = Math.min(64 * k, logo.naturalHeight), lw = lh * logo.naturalWidth / logo.naturalHeight;
    const pos = st.logoPos || 'bottom-right';
    const lx = pos === 'bottom-left' ? 18 * k : pos === 'top-center' ? c.width / 2 - lw / 2 : c.width - lw - 18 * k;
    const ly = pos === 'top-center' ? 14 * k : c.height - lh - 16 * k;
    try { ctx.drawImage(logo, lx, ly, lw, lh); } catch {}
  }
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  const name = `${labelText('L')} vs ${labelText('R')}`;
  const res = await api('POST', `projects/${P().id}/screenshot?name=${encodeURIComponent(name)}`, blob, true);
  toast(`Screenshot saved (${c.width}×${c.height})`, { action: state.info.canPickFiles ? { label: 'Show in folder', run: () => api('POST', 'reveal', { pid: P().id, path: res.path }) } : null, ms: 8000 });
}
function roundRect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }

// ------------------------------------------------------------------ presentation
let hintTimer;
function flashHint(text) {
  const h = $('#presentHint');
  if (text) h.textContent = text;
  h.style.opacity = 1;
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => (h.style.opacity = 0), 2600);
}
function togglePresent(on) {
  const want = on ?? !document.body.classList.contains('presenting');
  document.body.classList.toggle('presenting', want);
  if (want) {
    document.documentElement.requestFullscreen?.().catch(() => {});
    flashHint('← → saved views · 1 2 3 view mode · A reveal · B blank · Esc exit');
    if (P() && P().viewpoints.length && state.activeView < 0) goView(0);
  } else {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    $('#blank').hidden = true;
  }
}
let cursorTimer;
function wakeCursor() {
  document.body.classList.remove('cursor-hidden');
  clearTimeout(cursorTimer);
  if (document.body.classList.contains('presenting')) cursorTimer = setTimeout(() => document.body.classList.add('cursor-hidden'), 2500);
}

// ------------------------------------------------------------------ wiring
function wireViewer() {
  viewer.addEventListener('quality', () => updateQualityLine());
  const saveCam = debounce(() => { if (P()) { P().camera = viewer.getView(); patchProject({ camera: P().camera }); } }, 800);
  viewer.addEventListener('camerachange', saveCam);
  setInterval(() => {
    if ($('#hud').hidden) return;
    const s = viewer.stats();
    const L = viewer.sides.L.cached, R = viewer.sides.R.cached;
    $('#hud').textContent = `${viewer.gpu.name}\nQuality ${viewer.preset.label} · ${s.fps ? s.fps.toFixed(0) : '-'} fps · ${(s.ms || 0).toFixed(1)} ms CPU\nResolution ${Math.round((s.scale || 1) * 100)}% · AO ${s.ao ? 'on' : 'off'} · draw calls ${s.calls || 0}\nLeft ${L ? fmtTris(L.info.triangles) : '-'} tris · Right ${R ? fmtTris(R.info.triangles) : '-'} tris · on screen ${fmtTris(s.triangles)}`;
  }, 500);

  const canvas = $('#view');
  canvas.addEventListener('dblclick', (e) => {
    const pt = viewer.pick(e.clientX, e.clientY);
    if (!pt) return;
    const cam = viewer.camera.position.clone();
    const off = cam.clone().sub(viewer.controls.target);
    viewer.flyTo(pt.clone().add(off.multiplyScalar(0.6)).toArray(), pt.toArray(), 700);
  });
}

function wireUI() {
  // project select
  $('#projectSelect').onchange = async (e) => {
    if (e.target.value === '__new') { await newProject(); return; }
    await openProject(e.target.value);
  };
  $('#newProjectBtn').onclick = newProject;
  $('#leftSelect').onchange = (e) => { P().left = e.target.value || null; api('PATCH', `projects/${P().id}`, { left: P().left }); renderModels(); syncSides(); };
  $('#rightSelect').onchange = (e) => { P().right = e.target.value || null; api('PATCH', `projects/${P().id}`, { right: P().right }); renderModels(); syncSides(); };
  $('#swapBtn').onclick = swapSides;
  $$('#modeSeg button').forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));
  $('#fitBtn').onclick = () => viewer.frameAll();
  $('#shotBtn').onclick = () => screenshot().catch((e) => toast('Screenshot failed: ' + e.message, { error: true }));
  $('#presentBtn').onclick = () => togglePresent(true);
  $('#panelBtn').onclick = () => { $('#app').classList.toggle('panel-hidden'); };
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && document.body.classList.contains('presenting')) togglePresent(false); });

  // tabs
  $$('.tabs button').forEach((b) => (b.onclick = () => {
    $$('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    $$('.tab').forEach((t) => (t.hidden = t.id !== 'tab-' + b.dataset.tab));
  }));

  // models
  $('#addModelBtn').onclick = addModelsDialog;
  $('#pathAddBtn').onclick = () => { const v = $('#pathInput').value.trim(); if (v) { addPaths(v.split(/\r?\n|;/).map((s) => s.trim()).filter(Boolean)); $('#pathInput').value = ''; } };
  $('#pathInput').onkeydown = (e) => { if (e.key === 'Enter') $('#pathAddBtn').click(); };
  $('#modelList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (b) { modelAction(b.closest('.model').dataset.mid, b.dataset.act); return; }
    const n = e.target.closest('.name');
    if (n) {
      const m = modelById(n.closest('.model').dataset.mid);
      prompt2('Model name', m.name, 'Rename').then((v) => { if (v) { m.name = v; saveModelField(m.id, { name: v }); renderModels(); renderPickers(); updateLabels(); } });
    }
  });
  $('#modelList').addEventListener('input', (e) => { if (e.target.dataset.k && e.target.type !== 'checkbox' && e.target.tagName !== 'SELECT') onModelField(e.target); });
  $('#modelList').addEventListener('change', (e) => { if (e.target.dataset.k && (e.target.type === 'checkbox' || e.target.tagName === 'SELECT')) onModelField(e.target); });

  // views
  $('#addViewBtn').onclick = addViewpoint;
  $('#viewList').addEventListener('click', async (e) => {
    const row = e.target.closest('.vp'); if (!row) return;
    const i = +row.dataset.i; const p = P();
    const b = e.target.closest('button');
    if (b) {
      const act = b.dataset.act;
      if (act === 'del') p.viewpoints.splice(i, 1);
      if (act === 'up' && i > 0) [p.viewpoints[i - 1], p.viewpoints[i]] = [p.viewpoints[i], p.viewpoints[i - 1]];
      if (act === 'down' && i < p.viewpoints.length - 1) [p.viewpoints[i + 1], p.viewpoints[i]] = [p.viewpoints[i], p.viewpoints[i + 1]];
      if (act === 'update') Object.assign(p.viewpoints[i], viewer.getView(), { thumb: viewer.thumbnail(200) });
      api('PATCH', `projects/${p.id}`, { viewpoints: p.viewpoints });
      renderViews();
      return;
    }
    if (e.target.tagName !== 'INPUT') goView(i);
  });
  $('#viewList').addEventListener('change', (e) => {
    if (e.target.tagName === 'INPUT') { P().viewpoints[+e.target.dataset.i].name = e.target.value; api('PATCH', `projects/${P().id}`, { viewpoints: P().viewpoints }); }
  });

  // sun
  const sunChanged = () => { viewer.setSettings(P().settings); patchSettings(); };
  $('#hourIn').oninput = (e) => { P().settings.hour = +e.target.value; $('#hourOut').textContent = fmtHour(+e.target.value); viewer.settings.hour = +e.target.value; viewer._updateSun(true); envLater(); patchSettings(); };
  $('#dayIn').oninput = (e) => { const [m, d] = fromDayOfYear(+e.target.value); Object.assign(P().settings, { month: m, day: d }); $('#dateOut').textContent = `${d} ${MONTH[m - 1]}`; Object.assign(viewer.settings, { month: m, day: d }); viewer._updateSun(true); envLater(); patchSettings(); };
  $('#latIn').onchange = (e) => { P().settings.latitude = +e.target.value; sunChanged(); };
  $('#northIn').onchange = (e) => { P().settings.northDeg = +e.target.value; sunChanged(); };
  $$('#tab-sun .chips button').forEach((b) => (b.onclick = () => { P().settings.hour = +b.dataset.hour; renderSun(); sunChanged(); }));

  // display
  $('#qualityIn').onchange = (e) => { P().settings.quality = e.target.value; viewer.applyQuality(e.target.value); patchSettings(); };
  $('#bgIn').onchange = (e) => { P().settings.background = e.target.value; sunChanged(); };
  $('#groundIn').onchange = (e) => { P().settings.showGround = e.target.checked; sunChanged(); };
  $('#groundColorIn').oninput = (e) => { P().settings.groundColor = e.target.value; sunChanged(); };
  for (const [id, key] of [['#titleIn', 'clientTitle'], ['#leftLabelIn', 'leftLabelOverride'], ['#rightLabelIn', 'rightLabelOverride']]) {
    $(id).oninput = (e) => { P().settings[key] = e.target.value; updateLabels(); patchSettings(); };
  }
  $('#logoPosIn').onchange = (e) => { P().settings.logoPos = e.target.value; updateLabels(); patchSettings(); };
  $('#logoBtn').onclick = async () => {
    if (state.info.canPickFiles) {
      const r = await api('POST', 'pick-file', { kind: 'image' });
      if (r.files) { const x = await api('POST', `projects/${P().id}/logo-from-path`, { path: r.files[0] }); P().settings.logo = x.logo; updateLabels(); }
    } else $('#logoFile').click();
  };
  $('#logoFile').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    const ext = (f.name.match(/\.\w+$/) || ['.png'])[0];
    const x = await api('POST', `projects/${P().id}/logo?ext=${ext}`, f, true);
    P().settings.logo = x.logo; updateLabels();
  };
  $('#logoClearBtn').onclick = () => { P().settings.logo = null; updateLabels(); patchSettings(); };
  $('#hudIn').onchange = (e) => { $('#hud').hidden = !e.target.checked; };
  $('#recenterBtn').onclick = () => {
    const b = viewer.rawBounds('L') || viewer.rawBounds('R');
    if (!b) { toast('Load a model on the left first.'); return; }
    const c = b.getCenter(b.min.clone());
    P().origin = [round2(c.x), round2(b.min.y), round2(c.z)];
    viewer.setOrigin(P().origin);
    api('PATCH', `projects/${P().id}`, { origin: P().origin });
    viewer.frameAll();
  };
  $('#renameProjectBtn').onclick = async () => {
    const v = await prompt2('Project name', P().name, 'Rename');
    if (v) { P().name = v; await api('PATCH', `projects/${P().id}`, { name: v }); await refreshProjects(); renderAll(); }
  };
  $('#openFolderBtn').onclick = () => api('POST', 'reveal', { pid: P().id });
  $('#deleteProjectBtn').onclick = async () => {
    if (!confirm(`Delete project "${P().name}"? Your original model files are not touched.`)) return;
    await api('DELETE', `projects/${P().id}`);
    await refreshProjects();
    if (state.projects[0]) openProject(state.projects[0].id); else showEmpty();
  };

  // divider drag
  const div = $('#divider');
  let dragging = false;
  const onMove = (e) => {
    if (!dragging) return;
    const r = $('#stage').getBoundingClientRect();
    setSplit((e.clientX - r.left) / r.width, false);
  };
  div.addEventListener('pointerdown', (e) => { dragging = true; div.classList.add('drag'); div.setPointerCapture?.(e.pointerId); e.preventDefault(); e.stopPropagation(); });
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', () => { if (dragging) { dragging = false; div.classList.remove('drag'); setSplit(viewer.split); } });
  // also allow dragging the divider by its 20px hit zone (pseudo element) via the stage
  $('#stage').addEventListener('pointerdown', (e) => {
    if (viewer.mode !== 'split') return;
    const r = $('#stage').getBoundingClientRect();
    if (Math.abs(e.clientX - r.left - viewer.split * r.width) < 10) { dragging = true; div.classList.add('drag'); e.preventDefault(); e.stopPropagation(); }
  }, true);

  // drag & drop
  const stage = $('#stage');
  let dragDepth = 0;
  stage.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('#dropZone').hidden = false; });
  stage.addEventListener('dragover', (e) => e.preventDefault());
  stage.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#dropZone').hidden = true; } });
  stage.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0; $('#dropZone').hidden = true;
    const files = [...(e.dataTransfer.files || [])];
    if (files.length) uploadFiles(files);
  });

  // keyboard
  window.addEventListener('keydown', (e) => {
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (/INPUT|SELECT|TEXTAREA/.test(tag) || $('#promptDlg').open) return;
    const k = e.key;
    if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 's') { e.preventDefault(); screenshot(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const presenting = document.body.classList.contains('presenting');
    if ('wasdqe'.includes(k.toLowerCase()) && k.length === 1 && !(presenting && k.toLowerCase() === 'a')) { viewer.keys.add(k.toLowerCase()); return; }
    if (k === 'Shift') viewer.keys.add('Shift');
    if (k === '1') setMode('split');
    else if (k === '2') setMode('L');
    else if (k === '3') setMode('R');
    else if (k === 'f' || k === 'F') viewer.frameAll();
    else if (k === 'x' || k === 'X') swapSides();
    else if (k === '[') setSplit(viewer.split - 0.05);
    else if (k === ']') setSplit(viewer.split + 0.05);
    else if (k === 'p' || k === 'P' || k === 'F5') { e.preventDefault(); togglePresent(); }
    else if (k === 'Escape' && presenting) togglePresent(false);
    else if (k === 'ArrowRight' || k === 'PageDown' || (k === ' ' && presenting)) { e.preventDefault(); goView(state.activeView + 1); }
    else if (k === 'ArrowLeft' || k === 'PageUp') { e.preventDefault(); goView(state.activeView - 1); }
    else if ((k === 'a' || k === 'A') && presenting) revealAnimation();
    else if (k === 'b' || k === 'B' || k === '.') $('#blank').hidden = !$('#blank').hidden;
    else if (k === 'i' || k === 'I') { $('#hud').hidden = !$('#hud').hidden; $('#hudIn').checked = !$('#hud').hidden; }
    else if (k === 'Tab') { e.preventDefault(); $('#app').classList.toggle('panel-hidden'); }
  });
  window.addEventListener('keyup', (e) => { viewer.keys.delete(e.key.length === 1 ? e.key.toLowerCase() : e.key); });
  window.addEventListener('blur', () => viewer.keys.clear());
  window.addEventListener('mousemove', wakeCursor);
  new ResizeObserver(positionOverlays).observe($('#stage'));
}

const envLater = debounce(() => viewer._updateEnvMap(), 250);

boot().catch((e) => { console.error(e); toast('Startup failed: ' + e.message, { error: true, ms: 30000 }); });
