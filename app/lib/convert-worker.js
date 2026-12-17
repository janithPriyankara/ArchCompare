'use strict';
// Conversion worker. Runs in its own Node process so a huge model can never
// take the main app down. Usage:
//   node convert-worker.js <job.json>
// job: { input, output, tmpDir, detail: 1|0.5|0.25, optimize: true }
// Emits JSON lines on stdout: {type:'progress', msg} | {type:'done', ...} | {type:'error', msg}

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const progress = (msg) => emit({ type: 'progress', msg });

const DIRECT = new Set(['.glb', '.gltf', '.obj']);              // gltfpack reads these
const ASSIMP = new Set(['.dae', '.3ds', '.stl', '.ply', '.dxf', '.x', '.lwo', '.blend', '.3mf', '.off', '.ase', '.ac', '.ms3d']);
const IMAGE = /\.(png|jpe?g|bmp|tga|tif?f|gif|webp|dds)$/i;

function fbx2gltfPath() {
  const base = path.dirname(require.resolve('fbx2gltf/package.json'));
  const exe = os.type() === 'Windows_NT' ? 'FBX2glTF.exe' : 'FBX2glTF';
  return path.join(base, 'bin', os.type(), exe);
}

function run(cmd, args, label) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let err = '';
    p.stdout.on('data', (d) => {
      const s = d.toString().trim();
      if (s) progress(`${label}: ${s.split('\n').pop().slice(0, 160)}`);
    });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', reject);
    p.on('close', (code) => code === 0 ? resolve() : reject(new Error(`${label} failed (code ${code}): ${err.slice(-600)}`)));
  });
}

async function fbxToGlb(input, tmpDir) {
  progress('Converting FBX (FBX2glTF)');
  const outBase = path.join(tmpDir, 'fbx_out');
  // FBX2glTF chokes on some unicode paths; copy to a plain ASCII temp name first.
  const safeIn = path.join(tmpDir, 'input.fbx');
  fs.copyFileSync(input, safeIn);
  await run(fbx2gltfPath(), ['--binary', '--input', safeIn, '--output', outBase,
    '--compute-normals', 'missing', '--long-indices', 'auto', '--fbx-temp-dir', tmpDir], 'FBX2glTF');
  fs.unlinkSync(safeIn);
  const out = outBase + '.glb';
  if (!fs.existsSync(out)) {
    // some versions create <out>/<out>.glb
    const alt = path.join(outBase + '_out', 'fbx_out.glb');
    if (fs.existsSync(alt)) return alt;
    throw new Error('FBX2glTF produced no output');
  }
  return out;
}

function collectSidecarFiles(dir, depth, prefix, out, budget) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    const rel = prefix ? prefix + '/' + e.name : e.name;
    if (e.isDirectory() && depth > 0) collectSidecarFiles(full, depth - 1, rel, out, budget);
    else if (e.isFile() && (IMAGE.test(e.name) || /\.(mtl|bin)$/i.test(e.name))) {
      const sz = fs.statSync(full).size;
      if (budget.left - sz < 0) continue;
      budget.left -= sz;
      out.push([rel, full]);
    }
  }
}

async function assimpToGlb(input, tmpDir) {
  progress('Converting with Assimp');
  const ajs = await require('assimpjs')();
  const fl = new ajs.FileList();
  const name = path.basename(input);
  fl.AddFile(name, new Uint8Array(fs.readFileSync(input)));
  const side = [];
  collectSidecarFiles(path.dirname(input), 2, '', side, { left: 1.5e9 });
  for (const [rel, full] of side) fl.AddFile(rel, new Uint8Array(fs.readFileSync(full)));
  const r = ajs.ConvertFileList(fl, 'glb2');
  if (!r.IsSuccess() || r.FileCount() === 0) throw new Error('Assimp could not read this file (' + r.GetErrorCode() + ')');
  const out = path.join(tmpDir, 'assimp_out.glb');
  fs.writeFileSync(out, r.GetFile(0).GetContent());
  return out;
}

async function gltfpack(input, output, detail) {
  const { pack } = await import('gltfpack/library.js');
  const args = ['-i', input, '-o', output, '-cc', '-mi', '-vp', '16', '-vt', '14', '-vn', '10', '-v'];
  if (detail && detail < 1) args.push('-si', String(detail), '-slb');
  const iface = {
    read: (p) => fs.readFileSync(p),
    write: (p, data) => fs.writeFileSync(p, data),
  };
  progress('Optimizing (gltfpack)');
  const log = await pack(args, iface);
  return log;
}

function readGlbStats(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(20); fs.readSync(fd, head, 0, 20, 0);
    const jl = head.readUInt32LE(12);
    const jb = Buffer.alloc(jl); fs.readSync(fd, jb, 0, jl, 20); fs.closeSync(fd);
    const j = JSON.parse(jb.toString('utf8'));
    let tris = 0;
    for (const m of j.meshes || []) for (const p of m.primitives) {
      const a = j.accessors[p.indices != null ? p.indices : p.attributes.POSITION];
      if (a) tris += (p.indices != null ? a.count : a.count) / 3;
    }
    return { meshes: (j.meshes || []).length, materials: (j.materials || []).length, triangles: Math.round(tris), textures: (j.images || []).length };
  } catch { return {}; }
}

async function main() {
  const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const { input, output, tmpDir } = job;
  fs.mkdirSync(tmpDir, { recursive: true });
  const ext = path.extname(input).toLowerCase();
  const t0 = Date.now();
  const inSize = fs.statSync(input).size;
  progress(`Source: ${path.basename(input)} (${(inSize / 1e6).toFixed(1)} MB)`);

  let unit = require('./units').detectUnit(input, ext);
  if (unit) progress(`Detected units: ${unit} m per unit`);
  let assimpFbx = false;
  let stage; // a glTF/GLB/OBJ that gltfpack can read
  if (DIRECT.has(ext)) stage = input;
  else if (ext === '.fbx') {
    try { stage = await fbxToGlb(input, tmpDir); }
    catch (e) {
      progress('FBX2glTF could not convert this file; trying the Assimp FBX reader instead');
      process.stderr.write('FBX2glTF error: ' + (e && e.message) + '\n');
      stage = await assimpToGlb(input, tmpDir);
      assimpFbx = true;
    }
  }
  else if (ext === '.ifc') { stage = path.join(tmpDir, 'ifc_out.glb'); await require('./ifc2glb').ifcToGlb(input, stage, progress); }
  else if (ASSIMP.has(ext)) stage = await assimpToGlb(input, tmpDir);
  else if (ext === '.skp') throw new Error('SketchUp .skp files cannot be read directly. In SketchUp use File > Export > 3D Model and choose FBX, OBJ or DAE (COLLADA).');
  else if (ext === '.rvt') throw new Error('Revit .rvt files cannot be read directly. In Revit export as FBX (3D view) or IFC.');
  else if (ext === '.3dm') throw new Error('Rhino .3dm files cannot be read directly. In Rhino use Export Selected / Save As and choose FBX, OBJ or glTF.');
  else if (ext === '.pln' || ext === '.pla') throw new Error('ArchiCAD files cannot be read directly. In ArchiCAD use Save As and choose IFC or OBJ / 3DS.');
  else throw new Error('Unsupported file type: ' + ext);

  let optimized = false, warning = null;
  if (assimpFbx) { unit = null; warning = 'Converted with the fallback FBX reader: please check Units / size.'; }
  const tmpOut = output.replace(/\.glb$/i, '') + '.part.glb';
  if (job.optimize !== false) {
    try {
      await gltfpack(stage, tmpOut, job.detail);
      optimized = true;
    } catch (e) {
      warning = (warning ? warning + ' ' : '') + 'Optimizer skipped: ' + (e && e.message ? e.message : String(e)).slice(0, 300);
      progress(warning);
    }
  }
  if (!optimized) {
    if (path.extname(stage).toLowerCase() === '.glb') fs.copyFileSync(stage, tmpOut);
    else {
      // .gltf/.obj that the optimizer failed on: fall back to Assimp to produce a GLB
      const g = await assimpToGlb(stage, tmpDir);
      fs.copyFileSync(g, tmpOut);
    }
  }
  fs.renameSync(tmpOut, output);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  const outSize = fs.statSync(output).size;
  emit({ type: 'done', unit, seconds: (Date.now() - t0) / 1000, inSize, outSize, optimized, warning, stats: readGlbStats(output) });
}

main().catch((e) => { emit({ type: 'error', msg: e && e.message ? e.message : String(e) }); process.exit(1); });
