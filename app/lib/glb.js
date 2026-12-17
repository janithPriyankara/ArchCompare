'use strict';
// Minimal, dependency-free GLB (glTF 2.0 binary) writer.
// Meshes are triangle lists with baked (world-space) positions and normals.

const fs = require('fs');

/**
 * @param {Array<{name:string, color:number[], metallic?:number, roughness?:number, doubleSided?:boolean}>} materials
 * @param {Array<{name:string, material:number, positions:Float32Array, normals?:Float32Array, indices?:Uint32Array}>} meshes
 * @returns {Buffer}
 */
function buildGLB(materials, meshes, extras) {
  const bufferViews = [];
  const accessors = [];
  const chunks = [];
  let byteLength = 0;

  function addView(typed, target) {
    const pad = (4 - (byteLength % 4)) % 4;
    if (pad) { chunks.push(Buffer.alloc(pad)); byteLength += pad; }
    const b = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
    chunks.push(b);
    bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: b.length, target });
    byteLength += b.length;
    return bufferViews.length - 1;
  }

  function minMax(pos) {
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const v = pos[i + k];
        if (v < mn[k]) mn[k] = v;
        if (v > mx[k]) mx[k] = v;
      }
    }
    return [mn, mx];
  }

  const gltfMeshes = [];
  const nodes = [];
  for (const m of meshes) {
    if (!m.positions || m.positions.length < 9) continue;
    const vcount = m.positions.length / 3;
    const [mn, mx] = minMax(m.positions);
    const attributes = {};
    accessors.push({ bufferView: addView(m.positions, 34962), componentType: 5126, count: vcount, type: 'VEC3', min: mn, max: mx });
    attributes.POSITION = accessors.length - 1;
    if (m.normals && m.normals.length === m.positions.length) {
      accessors.push({ bufferView: addView(m.normals, 34962), componentType: 5126, count: vcount, type: 'VEC3' });
      attributes.NORMAL = accessors.length - 1;
    }
    const prim = { attributes, material: m.material, mode: 4 };
    if (m.indices && m.indices.length) {
      const idx = vcount <= 65535 ? Uint16Array.from(m.indices) : m.indices;
      accessors.push({ bufferView: addView(idx, 34963), componentType: idx instanceof Uint16Array ? 5123 : 5125, count: idx.length, type: 'SCALAR' });
      prim.indices = accessors.length - 1;
    }
    gltfMeshes.push({ name: m.name, primitives: [prim] });
    nodes.push({ name: m.name, mesh: gltfMeshes.length - 1 });
  }

  const gltf = {
    asset: { version: '2.0', generator: 'ArchCompare' },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes: gltfMeshes,
    materials: materials.map((mt) => {
      const c = mt.color || [0.8, 0.8, 0.8, 1];
      const out = {
        name: mt.name,
        pbrMetallicRoughness: {
          baseColorFactor: [c[0], c[1], c[2], c[3] == null ? 1 : c[3]],
          metallicFactor: mt.metallic == null ? 0 : mt.metallic,
          roughnessFactor: mt.roughness == null ? 0.85 : mt.roughness,
        },
        doubleSided: mt.doubleSided !== false,
      };
      if (c[3] != null && c[3] < 0.999) out.alphaMode = 'BLEND';
      return out;
    }),
    accessors,
    bufferViews,
    buffers: [{ byteLength }],
  };
  if (extras) gltf.extras = extras;
  if (!gltf.meshes.length) { delete gltf.meshes; }

  let json = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jpad = (4 - (json.length % 4)) % 4;
  if (jpad) json = Buffer.concat([json, Buffer.alloc(jpad, 0x20)]);
  const bpad = (4 - (byteLength % 4)) % 4;
  if (bpad) { chunks.push(Buffer.alloc(bpad)); byteLength += bpad; }

  const header = Buffer.alloc(12);
  const total = 12 + 8 + json.length + 8 + byteLength;
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(json.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(byteLength, 0); bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jh, json, bh, ...chunks]);
}

function writeGLB(file, materials, meshes, extras) {
  fs.writeFileSync(file, buildGLB(materials, meshes, extras));
}

/** Growable float/uint arrays used while accumulating geometry. */
class Grow {
  constructor(Type, initial = 1 << 16) { this.Type = Type; this.a = new Type(initial); this.n = 0; }
  reserve(k) {
    if (this.n + k <= this.a.length) return;
    let cap = this.a.length * 2;
    while (cap < this.n + k) cap *= 2;
    const b = new this.Type(cap); b.set(this.a.subarray(0, this.n)); this.a = b;
  }
  push3(x, y, z) { this.reserve(3); const a = this.a; a[this.n++] = x; a[this.n++] = y; a[this.n++] = z; }
  push(v) { this.reserve(1); this.a[this.n++] = v; }
  view() { return this.a.subarray(0, this.n); }
}

module.exports = { buildGLB, writeGLB, Grow };
