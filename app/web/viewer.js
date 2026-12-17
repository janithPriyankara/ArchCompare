// Split-screen 3D viewer: two independent scenes (left / right) rendered with
// one shared camera, divided by a vertical split. Renders on demand only.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { sunDirection } from './sun.js';
import { detectGPU, PRESETS } from './gpu.js';

const UNIT_SCALE = { m: 1, cm: 0.01, mm: 0.001, in: 0.0254, ft: 0.3048 };
const tmpBox = new THREE.Box3();

export class SplitViewer extends EventTarget {
  constructor(canvas) {
    super();
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance', alpha: false, stencil: false });
    const r = this.renderer;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 0.6;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.shadowMap.autoUpdate = false;
    r.setScissorTest(false);

    this.gpu = detectGPU(r);
    this.qualityMode = 'auto';
    this.preset = PRESETS[this.gpu.tier];

    this.camera = new THREE.PerspectiveCamera(50, 1, 0.05, 5000);
    this.camera.position.set(30, 20, 30);
    this.controls = new OrbitControls(this.camera, canvas);
    const c = this.controls;
    c.enableDamping = true; c.dampingFactor = 0.12;
    c.zoomToCursor = true; c.screenSpacePanning = true;
    c.maxPolarAngle = Math.PI * 0.497;
    c.minDistance = 0.3;
    c.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
    c.addEventListener('change', () => this._onCameraChange());
    c.addEventListener('start', () => { this.interacting = true; this.requestRender(); });
    c.addEventListener('end', () => { this.interacting = false; this.requestRender(); });

    this.loader = new GLTFLoader();
    this.loader.setMeshoptDecoder(MeshoptDecoder);
    this.pmrem = new THREE.PMREMGenerator(r);

    this.sides = { L: this._makeSide(), R: this._makeSide() };
    this.split = 0.5;            // fraction of width for left side
    this.mode = 'split';         // split | L | R
    this.models = new Map();     // cache key -> {root, info}
    this.settings = { latitude: 6.9, northDeg: 0, month: 3, day: 21, hour: 10.5, showGround: true, groundColor: '#5f7050', background: 'sky' };
    this.origin = null;

    this._setupEnvironment();
    this._dirty = true; this._stillPending = false; this._lastInteract = 0;
    this._scale = 1; this._frameMs = 16; this._fpsCounter = { n: 0, t: performance.now(), fps: 0 };
    this._lastFrame = performance.now();
    this.applyQuality('auto');
    this._resize();
    new ResizeObserver(() => { this._resize(); this.requestRender(); }).observe(canvas.parentElement);
    this.keys = new Set();
    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);
  }

  // ---------------------------------------------------------------- scenes
  _makeSide() {
    const scene = new THREE.Scene();
    const sun = new THREE.DirectionalLight(0xffffff, 3);
    sun.castShadow = true;
    sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.02;
    scene.add(sun, sun.target);
    const hemi = new THREE.HemisphereLight(0xdfeaff, 0x5a5040, 0.35);
    scene.add(hemi);
    const holder = new THREE.Group(); holder.name = 'models';
    scene.add(holder);
    return { scene, sun, hemi, holder, modelKey: null, model: null, shadowDirty: true, composer: null, loadingKey: null };
  }

  _setupEnvironment() {
    this.sky = new Sky();
    this.sky.scale.setScalar(100000);
    const u = this.sky.material.uniforms;
    u.turbidity.value = 4; u.rayleigh.value = 1.2; u.mieCoefficient.value = 0.004; u.mieDirectionalG.value = 0.8;
    this.skyL = this.sky; this.skyR = this.sky.clone();
    this.skyScene = new THREE.Scene(); this.skyScene.add(this.sky.clone());
    this.roomEnv = this.pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    const groundGeo = new THREE.CircleGeometry(1, 96);
    groundGeo.rotateX(-Math.PI / 2);
    this.groundMat = new THREE.MeshStandardMaterial({ color: 0x5f7050, roughness: 1, metalness: 0 });
    for (const k of ['L', 'R']) {
      const s = this.sides[k];
      s.ground = new THREE.Mesh(groundGeo, this.groundMat);
      s.ground.receiveShadow = true;
      s.ground.renderOrder = -1;
      s.ground.name = 'ground';
      s.scene.add(s.ground);
      s.sky = k === 'L' ? this.skyL : this.skyR;
      s.scene.add(s.sky);
    }
  }

  setSettings(st) {
    Object.assign(this.settings, st);
    const s = this.settings;
    this.groundMat.color.set(s.groundColor || '#5f7050');
    for (const k of ['L', 'R']) this.sides[k].ground.visible = !!s.showGround;
    this.renderer.toneMappingExposure = (s.background || 'sky') === 'sky' ? 0.6 : 0.95;
    this._updateSun();
  }

  _updateSun(skipEnv) {
    const s = this.settings;
    const { dir, elevation } = sunDirection(s.latitude, s.month, s.day, s.hour, s.northDeg);
    this.sunInfo = { elevation };
    const day = THREE.MathUtils.clamp((elevation + 4) / 14, 0, 1);
    const bg = s.background || 'sky';
    for (const sky of [this.skyL, this.skyR, this.skyScene.children[0]]) {
      sky.material.uniforms.sunPosition.value.copy(dir);
      sky.visible = bg === 'sky';
    }
    for (const k of ['L', 'R']) {
      const sd = this.sides[k];
      sd.sun.intensity = (bg === 'sky' ? 4.5 : 3.2) * day;
      sd.sun.color.setHSL(0.09, 0.5 * (1 - THREE.MathUtils.clamp(elevation / 30, 0, 1)), 0.72 + 0.28 * THREE.MathUtils.clamp(elevation / 30, 0, 1));
      sd.hemi.intensity = bg === 'sky' ? 0.08 + 0.1 * day : 0.25;
      sd.sunDir = dir.clone();
      sd.shadowDirty = true;
      if (bg === 'white') sd.scene.background = new THREE.Color(0xf3f3f1);
      else if (bg === 'dark') sd.scene.background = new THREE.Color(0x1c1f25);
      else sd.scene.background = null;
      // soft horizon so the ground plane fades into the sky
      const fogCol = bg === 'sky' ? new THREE.Color().setHSL(0.58, 0.25, 0.55 + 0.3 * day) : sd.scene.background;
      sd.scene.fog = new THREE.Fog(fogCol, 1, 2);
      this._fogColorBase = fogCol;
    }
    this._fitShadows();
    if (!skipEnv) this._updateEnvMap();
    this.requestRender(true);
  }

  _updateEnvMap() {
    const bg = this.settings.background || 'sky';
    let env;
    if (bg === 'sky') {
      if (this._skyEnv) this._skyEnv.dispose();
      this._skyEnv = this.pmrem.fromScene(this.skyScene, 0, 1, 200000);
      env = this._skyEnv.texture;
    } else env = this.roomEnv;
    const elev = this.sunInfo ? this.sunInfo.elevation : 30;
    for (const k of ['L', 'R']) {
      const sc = this.sides[k].scene;
      sc.environment = env;
      sc.environmentIntensity = bg === 'sky' ? THREE.MathUtils.clamp(0.06 + elev / 450, 0.05, 0.22) : 0.55;
    }
    this.requestRender(true);
  }

  // ---------------------------------------------------------------- quality
  applyQuality(mode) {
    this.qualityMode = mode;
    const tier = mode === 'auto' ? this.gpu.tier : mode;
    this.tier = tier;
    this.preset = PRESETS[tier];
    const p = this.preset;
    this.basePixelRatio = Math.min(window.devicePixelRatio || 1, p.maxPixelRatio);
    this._scale = 1;
    this.renderer.shadowMap.enabled = p.shadows;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    for (const k of ['L', 'R']) {
      const sd = this.sides[k];
      sd.sun.castShadow = p.shadows;
      if (sd.sun.shadow.map) { sd.sun.shadow.map.dispose(); sd.sun.shadow.map = null; }
      sd.sun.shadow.mapSize.set(p.shadowSize, p.shadowSize);
      sd.sun.shadow.radius = p.softShadows ? 3 : 1;
      sd.shadowDirty = true;
      if (sd.composer) { sd.composer.dispose(); sd.composer = null; }
    }
    // material programs depend on shadow settings
    for (const k of ['L', 'R']) this.sides[k].scene.traverse((o) => { if (o.material) [].concat(o.material).forEach((m) => (m.needsUpdate = true)); });
    this._resize();
    this.requestRender(true);
    this.dispatchEvent(new CustomEvent('quality', { detail: { tier, gpu: this.gpu } }));
  }

  _composer(side) {
    const sd = this.sides[side];
    if (sd.composer) return sd.composer;
    const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    const rt = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, samples: this.preset.msaa });
    const comp = new EffectComposer(this.renderer, rt);
    comp.setPixelRatio(1);
    comp.setSize(size.x, size.y);
    comp.addPass(new RenderPass(sd.scene, this.camera));
    const ao = new GTAOPass(sd.scene, this.camera, size.x, size.y);
    ao.output = GTAOPass.OUTPUT.Default;
    ao.blendIntensity = 0.85;
    ao.updateGtaoMaterial({ radius: 0.6, distanceExponent: 1.4, thickness: 1.2, scale: 1.0, samples: 16 });
    ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 16 });
    comp.addPass(ao);
    comp.addPass(new OutputPass());
    sd.composer = comp; sd.ao = ao;
    return comp;
  }

  // ---------------------------------------------------------------- sizing
  _resize() {
    const el = this.canvas.parentElement;
    const w = Math.max(1, el.clientWidth), h = Math.max(1, el.clientHeight);
    this.width = w; this.height = h;
    this._applyPixelRatio(this.basePixelRatio * (this._scale || 1));
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  _applyPixelRatio(pr) {
    if (this._pr === pr && this._sizeKey === this.width + 'x' + this.height) return;
    this._pr = pr; this._sizeKey = this.width + 'x' + this.height;
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(this.width, this.height, false);
    for (const k of ['L', 'R']) {
      const sd = this.sides[k];
      if (sd.composer) { sd.composer.dispose(); sd.composer = null; }
    }
  }

  // ---------------------------------------------------------------- render loop
  requestRender(full) { this._dirty = true; if (full) this._stillPending = true; }

  _onCameraChange() {
    this._lastInteract = performance.now();
    this._stillPending = true;
    this._dirty = true;
    this.dispatchEvent(new Event('camerachange'));
  }

  _updateClipping() {
    const dist = this.camera.position.distanceTo(this.controls.target);
    const r = this.sceneRadius || 50;
    this.camera.near = THREE.MathUtils.clamp(dist * 0.004, 0.02, 2);
    this.camera.far = Math.max(r * 12, dist * 6, 500);
    this.camera.updateProjectionMatrix();
  }

  _keyboardMove(dt) {
    if (!this.keys.size) return false;
    const speed = (this.keys.has('Shift') ? 3 : 1) * Math.max(2, this.camera.position.distanceTo(this.controls.target) * 0.8) * dt;
    const fwd = new THREE.Vector3(); this.camera.getWorldDirection(fwd); fwd.y = 0; fwd.normalize();
    const right = new THREE.Vector3().crossVectors(fwd, this.camera.up).normalize();
    const mv = new THREE.Vector3();
    if (this.keys.has('w')) mv.add(fwd);
    if (this.keys.has('s')) mv.sub(fwd);
    if (this.keys.has('d')) mv.add(right);
    if (this.keys.has('a')) mv.sub(right);
    if (this.keys.has('e')) mv.y += 1;
    if (this.keys.has('q')) mv.y -= 1;
    if (!mv.lengthSq()) return false;
    mv.normalize().multiplyScalar(speed);
    this.camera.position.add(mv); this.controls.target.add(mv);
    this._onCameraChange();
    return true;
  }

  _loop(now) {
    requestAnimationFrame(this._loop);
    const dt = Math.min(0.1, (now - this._lastFrame) / 1000);
    this._lastFrame = now;
    if (this._tween) this._stepTween(now);
    const moved = this._keyboardMove(dt);
    if (this.controls.update()) this._dirty = true;
    if (moved) this._dirty = true;

    const idleFor = now - this._lastInteract;
    const moving = this.interacting || this._tween || moved || idleFor < 120;
    if (!this._dirty && !(this._stillPending && !moving)) return;

    if (moving) {
      // motion frame: adaptive resolution, no ambient occlusion
      this._adaptScale();
      this._applyPixelRatio(this.basePixelRatio * this._scale);
      this._renderFrame(false);
      this._dirty = false;
    } else {
      // still frame: full resolution with all effects
      this._applyPixelRatio(this.basePixelRatio);
      this._renderFrame(this.preset.ao);
      this._dirty = false; this._stillPending = false;
    }
  }

  _adaptScale() {
    const ms = this._frameMs;
    const target = 1000 / this.preset.targetFps;
    if (ms > target * 1.35 && this._scale > this.preset.minScale) this._scale = Math.max(this.preset.minScale, this._scale * 0.8);
    else if (ms < target * 0.6 && this._scale < 1) this._scale = Math.min(1, this._scale * 1.12);
  }

  _renderFrame(withAO) {
    const t0 = performance.now();
    const r = this.renderer;
    this._updateClipping();
    const W = this.width, H = this.height;
    const splitPx = Math.round(W * this.split);
    const regions = this.mode === 'L' ? [['L', 0, W]] : this.mode === 'R' ? [['R', 0, W]] : [['L', 0, splitPx], ['R', splitPx, W - splitPx]];

    for (const [k, x, w] of regions) {
      if (w <= 0) continue;
      const sd = this.sides[k];
      if (sd.shadowDirty) { r.shadowMap.needsUpdate = true; sd.shadowDirty = false; }
      if (withAO && sd.model) {
        const comp = this._composer(k);
        r.setScissorTest(true);
        r.setViewport(0, 0, W, H);
        r.setScissor(x, 0, w, H);
        comp.render();
      } else {
        r.setRenderTarget(null);
        r.setViewport(0, 0, W, H);
        r.setScissor(x, 0, w, H);
        r.setScissorTest(true);
        r.render(sd.scene, this.camera);
      }
    }
    r.setScissorTest(false);
    // GPU sync-free frame time estimate
    const ms = performance.now() - t0;
    this._frameMs = this._frameMs * 0.7 + ms * 0.3;
    const fc = this._fpsCounter; fc.n++;
    if (t0 - fc.t > 500) { fc.fps = (fc.n * 1000) / (t0 - fc.t); fc.n = 0; fc.t = t0; }
    this.lastRender = { ms, scale: this._scale, ao: withAO, calls: r.info.render.calls, triangles: r.info.render.triangles };
  }

  // ---------------------------------------------------------------- models
  /**
   * Show a model on a side. `entry` = {key, url, transform:{unit, offset, rotationY, upAxis}, name}
   * Loads (or reuses) and swaps in once ready; old model stays visible meanwhile.
   */
  async show(side, entry, onProgress) {
    const sd = this.sides[side];
    if (!entry) {
      sd.loadingKey = null;
      this._setSideModel(side, null, null);
      return;
    }
    sd.loadingKey = entry.key;
    let cached = this.models.get(entry.key);
    if (!cached) {
      const p = this._load(entry.url, onProgress).then((gltf) => {
        const root = gltf.scene;
        prepareModel(root);
        return { root, info: modelInfo(root) };
      });
      cached = { promise: p };
      this.models.set(entry.key, cached);
      try { Object.assign(cached, await p); } catch (e) { this.models.delete(entry.key); throw e; }
    } else if (cached.promise && !cached.root) {
      await cached.promise;
    }
    if (sd.loadingKey !== entry.key) return; // superseded
    this._setSideModel(side, entry, cached);
  }

  _setSideModel(side, entry, cached) {
    const sd = this.sides[side];
    sd.holder.clear();
    sd.model = null; sd.modelKey = null; sd.entry = entry;
    if (cached) {
      const other = this.sides[side === 'L' ? 'R' : 'L'];
      // An Object3D can only live in one scene: clone when shown on both sides (geometry/materials are shared).
      const root = other.modelKey === entry.key && other.model && other.model.children[0] === cached.root ? cached.root.clone() : cached.root;
      if (root.parent) root.parent.remove(root);
      const wrap = new THREE.Group(); wrap.name = 'wrap';
      wrap.add(root);
      sd.holder.add(wrap);
      sd.model = wrap; sd.modelKey = entry.key; sd.cached = cached;
      if (entry.getTransform) entry.transform = entry.getTransform();
      this.applyTransform(side, entry.transform);
    }
    sd.shadowDirty = true;
    this._gc();
    this._fitShadows();
    this.requestRender(true);
    this.dispatchEvent(new CustomEvent('sidechange', { detail: { side } }));
  }

  /** unit scaling / up-axis / offsets. The project origin is applied to all models alike. */
  applyTransform(side, t) {
    const sd = this.sides[side];
    if (!sd.model) return;
    const wrap = sd.model, root = wrap.children[0];
    root.position.set(0, 0, 0); root.rotation.set(0, 0, 0); root.scale.setScalar(1);
    if (t.upAxis === 'z') root.rotation.x = -Math.PI / 2;
    root.scale.setScalar(t.unitScale || 1);
    root.updateMatrixWorld(true);
    const o = this.origin || [0, 0, 0];
    wrap.rotation.set(0, THREE.MathUtils.degToRad(t.rotationY || 0), 0);
    const off = t.offset || [0, 0, 0];
    wrap.position.set(off[0] - o[0], off[1] - o[1], off[2] - o[2]);
    wrap.updateMatrixWorld(true);
    sd.shadowDirty = true;
    this._fitShadows();
    this.requestRender(true);
  }

  /** Bounding box of a loaded model in metres before origin shift (for origin and auto units). */
  rawBounds(side) {
    const sd = this.sides[side];
    if (!sd.model) return null;
    const saved = sd.model.position.clone();
    sd.model.position.set(0, 0, 0); sd.model.updateMatrixWorld(true);
    const b = new THREE.Box3().setFromObject(sd.model, false);
    sd.model.position.copy(saved); sd.model.updateMatrixWorld(true);
    return b;
  }

  /** Bounds in file units, used for unit guessing. */
  fileBounds(key) {
    const c = this.models.get(key);
    if (!c || !c.root) return null;
    return c.info.bounds;
  }

  setOrigin(o) {
    this.origin = o;
    for (const k of ['L', 'R']) if (this.sides[k].entry) this.applyTransform(k, this.sides[k].entry.transform);
  }

  _gc() {
    // Keep models that are visible plus at most one recently hidden one; free the rest from memory.
    const visible = new Set([this.sides.L.modelKey, this.sides.R.modelKey, this.sides.L.loadingKey, this.sides.R.loadingKey]);
    const hidden = [...this.models.keys()].filter((k) => !visible.has(k));
    const keep = this.preset.cacheHidden;
    while (hidden.length > keep) {
      const k = hidden.shift();
      const c = this.models.get(k);
      if (c && c.root) disposeObject(c.root);
      this.models.delete(k);
    }
  }

  evict(keyPrefix) {
    for (const k of [...this.models.keys()]) {
      if (k.startsWith(keyPrefix) && k !== this.sides.L.modelKey && k !== this.sides.R.modelKey) {
        const c = this.models.get(k); if (c && c.root) disposeObject(c.root);
        this.models.delete(k);
      }
    }
  }

  async _load(url, onProgress) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Could not load model (${res.status})`);
    const total = Number(res.headers.get('Content-Length')) || 0;
    let buf;
    if (res.body && total) {
      const reader = res.body.getReader();
      buf = new Uint8Array(total);
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (got + value.length > buf.length) { const nb = new Uint8Array(Math.max(buf.length * 2, got + value.length)); nb.set(buf); buf = nb; }
        buf.set(value, got); got += value.length;
        onProgress && onProgress({ stage: 'download', loaded: got, total });
      }
      buf = buf.buffer.byteLength === got ? buf.buffer : buf.slice(0, got).buffer;
    } else {
      buf = await res.arrayBuffer();
    }
    onProgress && onProgress({ stage: 'parse' });
    await new Promise((r) => setTimeout(r, 30));
    return new Promise((resolve, reject) => this.loader.parse(buf, '', resolve, reject));
  }

  // ---------------------------------------------------------------- framing / shadows
  unionBounds() {
    const b = new THREE.Box3();
    for (const k of ['L', 'R']) if (this.sides[k].model) b.union(tmpBox.setFromObject(this.sides[k].model, false));
    return b;
  }

  _fitShadows() {
    const b = this.unionBounds();
    if (b.isEmpty()) b.set(new THREE.Vector3(-20, 0, -20), new THREE.Vector3(20, 10, 20));
    const center = b.getCenter(new THREE.Vector3());
    const size = b.getSize(new THREE.Vector3());
    const radius = Math.max(5, size.length() / 2);
    this.sceneRadius = radius;
    this.sceneCenter = center;
    this.controls.maxDistance = Math.max(200, radius * 25);
    for (const k of ['L', 'R']) {
      const sd = this.sides[k];
      const dir = sd.sunDir || new THREE.Vector3(0.5, 1, 0.3).normalize();
      sd.sun.position.copy(center).addScaledVector(dir, radius * 2.5);
      sd.sun.target.position.copy(center);
      sd.sun.target.updateMatrixWorld();
      const cam = sd.sun.shadow.camera;
      cam.left = -radius; cam.right = radius; cam.top = radius; cam.bottom = -radius;
      cam.near = 0.1; cam.far = radius * 5;
      cam.updateProjectionMatrix();
      sd.sun.shadow.normalBias = Math.max(0.02, radius / 2000);
      sd.ground.position.set(center.x, b.min.y - 0.03, center.z);
      sd.ground.scale.setScalar(Math.max(400, radius * 30));
      if (sd.scene.fog) { sd.scene.fog.near = radius * 4; sd.scene.fog.far = radius * 28; }
      sd.shadowDirty = true;
    }
  }

  frameAll(animate = true) {
    const b = this.unionBounds();
    if (b.isEmpty()) return;
    const c = b.getCenter(new THREE.Vector3());
    const r = Math.max(2, b.getSize(new THREE.Vector3()).length() / 2);
    const dist = r / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 0.95;
    const dir = new THREE.Vector3(1, 0.65, 1.15).normalize();
    const pos = c.clone().addScaledVector(dir, dist);
    this.flyTo(pos.toArray(), c.toArray(), animate ? 900 : 0);
  }

  /** True if the camera is unreasonably far from the loaded models (e.g. a stale saved view). */
  cameraLost() {
    const b = this.unionBounds();
    if (b.isEmpty()) return false;
    const c = b.getCenter(new THREE.Vector3());
    const r = Math.max(5, b.getSize(new THREE.Vector3()).length() / 2);
    return this.camera.position.distanceTo(c) > r * 30 || this.controls.target.distanceTo(c) > r * 10;
  }

  getView() {
    return { pos: this.camera.position.toArray().map(round3), target: this.controls.target.toArray().map(round3), fov: this.camera.fov };
  }

  flyTo(pos, target, ms = 1200) {
    const p1 = new THREE.Vector3().fromArray(pos), t1 = new THREE.Vector3().fromArray(target);
    if (!ms) {
      this.camera.position.copy(p1); this.controls.target.copy(t1); this.controls.update(); this._onCameraChange();
      return;
    }
    this._tween = { t0: performance.now(), ms, p0: this.camera.position.clone(), q0: this.controls.target.clone(), p1, t1 };
  }

  _stepTween(now) {
    const tw = this._tween;
    let k = Math.min(1, (now - tw.t0) / tw.ms);
    const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
    this.camera.position.lerpVectors(tw.p0, tw.p1, e);
    this.controls.target.lerpVectors(tw.q0, tw.t1, e);
    this._onCameraChange();
    if (k >= 1) this._tween = null;
  }

  /** Read the 3D point under a screen pixel using a depth render (fast even for huge models). */
  pick(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left, y = clientY - rect.top;
    const side = this.mode === 'split' ? (x < rect.width * this.split ? 'L' : 'R') : this.mode;
    const sd = this.sides[side];
    if (!sd.model) return null;
    if (!this._pickRT) {
      this._pickRT = new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType });
      this._pickMat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
    }
    const cam = this.camera.clone();
    cam.setViewOffset(rect.width, rect.height, x, y, 1, 1);
    cam.updateProjectionMatrix();
    const r = this.renderer;
    const prevBg = sd.scene.background, prevOverride = sd.scene.overrideMaterial;
    const hidden = [];
    sd.scene.traverse((o) => { if ((o === sd.sky || o === sd.ground) && o.visible) { o.visible = false; hidden.push(o); } });
    sd.scene.background = null; sd.scene.overrideMaterial = this._pickMat;
    const prevClear = r.getClearColor(new THREE.Color()), prevAlpha = r.getClearAlpha();
    r.setClearColor(0xffffff, 1);
    r.setRenderTarget(this._pickRT);
    r.clear();
    r.render(sd.scene, cam);
    const px = new Uint8Array(4);
    r.readRenderTargetPixels(this._pickRT, 0, 0, 1, 1, px);
    r.setRenderTarget(null);
    r.setClearColor(prevClear, prevAlpha);
    sd.scene.background = prevBg; sd.scene.overrideMaterial = prevOverride;
    hidden.forEach((o) => (o.visible = true));
    if (px[0] === 255 && px[1] === 255 && px[2] === 255 && px[3] === 255) return null;
    const d = unpackRGBA(px);
    const ndc = new THREE.Vector3((x / rect.width) * 2 - 1, -(y / rect.height) * 2 + 1, d * 2 - 1);
    return ndc.unproject(this.camera);
  }

  // ---------------------------------------------------------------- screenshot
  /** Renders a high-resolution image of the current view (both halves) to a canvas. */
  async capture(width) {
    const W0 = this.width, H0 = this.height;
    const W = Math.round(width), H = Math.round(width * H0 / W0);
    const r = this.renderer;
    r.setPixelRatio(1);
    r.setSize(W, H, false);
    this._pr = null;
    for (const k of ['L', 'R']) { const sd = this.sides[k]; if (sd.composer) { sd.composer.dispose(); sd.composer = null; } sd.shadowDirty = true; }
    const savedW = this.width, savedH = this.height;
    this.width = W; this.height = H;
    this._renderFrame(this.tier !== 'low');
    const out = document.createElement('canvas');
    out.width = W; out.height = H;
    out.getContext('2d').drawImage(this.canvas, 0, 0);
    this.width = savedW; this.height = savedH;
    for (const k of ['L', 'R']) { const sd = this.sides[k]; if (sd.composer) { sd.composer.dispose(); sd.composer = null; } }
    this._pr = null;
    this._resize();
    this.requestRender(true);
    return out;
  }

  thumbnail(w = 240) {
    this._renderFrame(false);
    const h = Math.round(w * this.height / this.width);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(this.canvas, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.7);
  }

  stats() {
    const fc = this._fpsCounter;
    const mem = this.renderer.info.memory;
    return { fps: fc.fps, ...this.lastRender, geometries: mem.geometries, textures: mem.textures };
  }
}

// ---------------------------------------------------------------- helpers
function round3(v) { return Math.round(v * 1000) / 1000; }

function unpackRGBA(px) {
  // matches three.js unpackRGBAToDepth (packing.glsl)
  const UD = 255 / 256;
  const r = px[0] / 255, g = px[1] / 255, b = px[2] / 255, a = px[3] / 255;
  return r * UD + g * UD / 256 + b * UD / 65536 + a / 16777216;
}

function prepareModel(root) {
  root.traverse((o) => {
    if (o.isMesh) {
      o.castShadow = true;
      o.receiveShadow = true;
      for (const m of [].concat(o.material)) {
        if (!m) continue;
        if (m.transparent || m.opacity < 1) { m.transparent = true; m.depthWrite = false; o.castShadow = m.opacity > 0.6; }
        if (m.map) m.map.anisotropy = 8;
      }
    }
  });
}

function modelInfo(root) {
  let tris = 0, meshes = 0;
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    if (o.isMesh && o.geometry) {
      meshes++;
      const g = o.geometry;
      const n = g.index ? g.index.count / 3 : g.attributes.position.count / 3;
      tris += o.isInstancedMesh ? n * o.count : n;
    }
  });
  const bounds = new THREE.Box3().setFromObject(root, false);
  return { triangles: Math.round(tris), meshes, bounds };
}

function disposeObject(root) {
  const seen = new Set();
  root.traverse((o) => {
    if (o.geometry && !seen.has(o.geometry)) { seen.add(o.geometry); o.geometry.dispose(); }
    for (const m of [].concat(o.material || [])) {
      if (!m || seen.has(m)) continue;
      seen.add(m);
      for (const v of Object.values(m)) if (v && v.isTexture && !seen.has(v)) { seen.add(v); v.dispose(); }
      m.dispose();
    }
  });
}

export { UNIT_SCALE };
