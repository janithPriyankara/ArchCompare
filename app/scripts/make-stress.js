// Generates a heavy test model: N small boxes (12 tris each) as raw GLB and OBJ.
const fs = require('fs');
const { writeGLB, Grow } = require('../lib/glb');
const N = +process.argv[2] || 500000, out = process.argv[3];
const pos = new Grow(Float32Array, 1 << 24), nrm = new Grow(Float32Array, 1 << 24), idx = new Grow(Uint32Array, 1 << 24);
const F = [[[1,0,0],[[1,0,0],[1,1,0],[1,1,1],[1,0,1]]],[[-1,0,0],[[0,0,1],[0,1,1],[0,1,0],[0,0,0]]],[[0,1,0],[[0,1,0],[0,1,1],[1,1,1],[1,1,0]]],[[0,-1,0],[[0,0,0],[1,0,0],[1,0,1],[0,0,1]]],[[0,0,1],[[1,0,1],[1,1,1],[0,1,1],[0,0,1]]],[[0,0,-1],[[0,0,0],[0,1,0],[1,1,0],[1,0,0]]]];
const side = Math.ceil(Math.sqrt(N));
let obj = fs.openSync(out + '.obj', 'w'), buf = [], vcount = 0;
const flush = () => { fs.writeSync(obj, buf.join('')); buf = []; };
let k = 0;
for (let i = 0; i < side && k < N; i++) for (let j = 0; j < side && k < N; j++, k++) {
  // "facade bricks": a 60 m x 20 m wall of small blocks behind the plot, plus noise
  const x = -10 + (i / side) * 60, y = (j / side) * 20, z = 24 + ((i * 7 + j * 13) % 10) * 0.004;
  const sx = 60 / side * 0.9, sy = 20 / side * 0.9, sz = 0.2;
  for (const [n, q] of F) {
    const b = pos.n / 3;
    for (const c of q) { const px = x + c[0] * sx, py = y + c[1] * sy, pz = z + c[2] * sz; pos.push3(px, py, -pz); nrm.push3(n[0], n[1], -n[2]); buf.push(`v ${px.toFixed(4)} ${py.toFixed(4)} ${(-pz).toFixed(4)}\n`); }
    idx.push(b); idx.push(b + 2); idx.push(b + 1); idx.push(b); idx.push(b + 3); idx.push(b + 2);
    const o = vcount + 1; buf.push(`f ${o} ${o + 2} ${o + 1}\nf ${o} ${o + 3} ${o + 2}\n`); vcount += 4;
  }
  if (buf.length > 200000) flush();
}
flush(); fs.closeSync(obj);
writeGLB(out + '.glb', [{ name: 'Brick', color: [0.5, 0.25, 0.15, 1] }], [{ name: 'facade', material: 0, positions: pos.view(), normals: nrm.view(), indices: idx.view() }]);
console.log('tris', idx.n / 3, 'verts', pos.n / 3);
