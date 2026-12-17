'use strict';
// IFC -> GLB using web-ifc (WASM, runs fully offline).
// Geometry is baked to world space and grouped by colour, which keeps
// draw calls low even for very large BIM models.

const fs = require('fs');
const path = require('path');
const { writeGLB, Grow } = require('./glb');

async function ifcToGlb(inputFile, outputFile, progress = () => {}) {
  const WebIFC = require('web-ifc');
  const api = new WebIFC.IfcAPI();
  const wasmDir = path.dirname(require.resolve('web-ifc'));
  api.SetWasmPath(wasmDir + path.sep, true);
  await api.Init();

  progress('Reading IFC file');
  const data = fs.readFileSync(inputFile);
  const modelID = api.OpenModel(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), {
    COORDINATE_TO_ORIGIN: false,
    CIRCLE_SEGMENTS: 16,
  });
  if (modelID < 0) throw new Error('web-ifc could not open this IFC file');

  const groups = new Map(); // colour key -> {color, pos, nrm, idx}
  let elements = 0, tris = 0;
  const t0 = Date.now();

  api.StreamAllMeshes(modelID, (flatMesh) => {
    const pgs = flatMesh.geometries;
    const count = pgs.size();
    for (let i = 0; i < count; i++) {
      const pg = pgs.get(i);
      const geom = api.GetGeometry(modelID, pg.geometryExpressID);
      const verts = api.GetVertexArray(geom.GetVertexData(), geom.GetVertexDataSize());
      const idx = api.GetIndexArray(geom.GetIndexData(), geom.GetIndexDataSize());
      const c = pg.color;
      const key = [c.x, c.y, c.z, c.w].map((v) => Math.round(v * 255)).join(',');
      let g = groups.get(key);
      if (!g) {
        g = { color: [c.x, c.y, c.z, c.w], pos: new Grow(Float32Array), nrm: new Grow(Float32Array), idx: new Grow(Uint32Array) };
        groups.set(key, g);
      }
      const m = pg.flatTransformation; // column-major 4x4
      const base = g.pos.n / 3;
      const vcount = verts.length / 6;
      g.pos.reserve(vcount * 3); g.nrm.reserve(vcount * 3);
      for (let v = 0; v < vcount; v++) {
        const x = verts[v * 6], y = verts[v * 6 + 1], z = verts[v * 6 + 2];
        const nx = verts[v * 6 + 3], ny = verts[v * 6 + 4], nz = verts[v * 6 + 5];
        g.pos.push3(
          m[0] * x + m[4] * y + m[8] * z + m[12],
          m[1] * x + m[5] * y + m[9] * z + m[13],
          m[2] * x + m[6] * y + m[10] * z + m[14]);
        let tx = m[0] * nx + m[4] * ny + m[8] * nz;
        let ty = m[1] * nx + m[5] * ny + m[9] * nz;
        let tz = m[2] * nx + m[6] * ny + m[10] * nz;
        const l = Math.hypot(tx, ty, tz) || 1;
        g.nrm.push3(tx / l, ty / l, tz / l);
      }
      g.idx.reserve(idx.length);
      for (let k = 0; k < idx.length; k++) g.idx.push(base + idx[k]);
      tris += idx.length / 3;
      geom.delete();
    }
    elements++;
    if (elements % 500 === 0) progress(`Reading IFC geometry: ${elements} elements, ${(tris / 1e6).toFixed(2)}M triangles`);
  });
  api.CloseModel(modelID);

  progress(`IFC read: ${elements} elements, ${(tris / 1e6).toFixed(2)}M triangles in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  const materials = [];
  const meshes = [];
  // Split very large groups so a single accessor never gets unwieldy (~4M verts).
  const MAXV = 4_000_000;
  for (const [key, g] of groups) {
    const mi = materials.length;
    materials.push({ name: 'ifc_' + key.replace(/,/g, '_'), color: g.color, roughness: 0.8, metallic: 0 });
    const P = g.pos.view(), N = g.nrm.view(), I = g.idx.view();
    const totalV = P.length / 3;
    if (totalV <= MAXV) { meshes.push({ name: 'ifc_' + mi, material: mi, positions: P, normals: N, indices: I }); continue; }
    // chunk by triangles, remapping vertices
    let start = 0;
    while (start < I.length) {
      const remap = new Map();
      const pos = new Grow(Float32Array), nrm = new Grow(Float32Array), ind = new Grow(Uint32Array);
      let t = start;
      while (t < I.length && remap.size < MAXV - 3) {
        for (let k = 0; k < 3; k++) {
          const o = I[t + k];
          let n = remap.get(o);
          if (n === undefined) {
            n = remap.size; remap.set(o, n);
            pos.push3(P[o * 3], P[o * 3 + 1], P[o * 3 + 2]);
            nrm.push3(N[o * 3], N[o * 3 + 1], N[o * 3 + 2]);
          }
          ind.push(n);
        }
        t += 3;
      }
      meshes.push({ name: 'ifc_' + mi + '_' + meshes.length, material: mi, positions: pos.view(), normals: nrm.view(), indices: ind.view() });
      start = t;
    }
  }
  progress('Writing GLB');
  writeGLB(outputFile, materials, meshes, { source: 'ifc' });
  return { elements, triangles: tris };
}

module.exports = { ifcToGlb };
