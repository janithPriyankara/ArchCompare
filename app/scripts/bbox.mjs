// Prints the world-space bounding box of a (non-compressed) GLB.
import fs from 'fs';
import * as THREE from 'three';
const b = fs.readFileSync(process.argv[2]);
const j = JSON.parse(b.slice(20, 20 + b.readUInt32LE(12)));
const box = new THREE.Box3();
const walk = (ni, parent) => {
  const n = j.nodes[ni];
  const m = new THREE.Matrix4();
  if (n.matrix) m.fromArray(n.matrix);
  else m.compose(new THREE.Vector3(...(n.translation || [0, 0, 0])), new THREE.Quaternion(...(n.rotation || [0, 0, 0, 1])), new THREE.Vector3(...(n.scale || [1, 1, 1])));
  const w = parent.clone().multiply(m);
  if (n.mesh != null) for (const p of j.meshes[n.mesh].primitives) {
    const a = j.accessors[p.attributes.POSITION];
    const lb = new THREE.Box3(new THREE.Vector3(...a.min), new THREE.Vector3(...a.max));
    box.union(lb.applyMatrix4(w));
  }
  for (const c of n.children || []) walk(c, w);
};
for (const r of j.scenes[j.scene || 0].nodes) walk(r, new THREE.Matrix4());
const s = box.getSize(new THREE.Vector3());
console.log('size', s.toArray().map((v) => v.toFixed(2)).join(' x '));
