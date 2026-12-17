'use strict';
// Detect the length unit of a source file, returned as "metres per file unit".
// Returns null when the format carries no reliable unit information.
const fs = require('fs');

function readHead(file, bytes) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  const n = Math.min(bytes, size);
  const b = Buffer.alloc(n);
  fs.readSync(fd, b, 0, n, 0);
  fs.closeSync(fd);
  return b;
}

// FBX: GlobalSettings/UnitScaleFactor = centimetres per unit.
function fbxUnit(file) {
  const b = readHead(file, 64 * 1024 * 1024);
  const key = Buffer.from('UnitScaleFactor');
  let i = b.indexOf(key);
  while (i >= 0) {
    // ASCII FBX:  "UnitScaleFactor", "double", "Number", "",2.54
    const ascii = b.slice(i, i + 120).toString('latin1');
    const m = ascii.match(/^UnitScaleFactor"\s*,\s*"double"\s*,\s*"Number"\s*,\s*"[^"]*"\s*,\s*([-+0-9.eE]+)/);
    if (m) return parseFloat(m[1]) / 100;
    // Binary FBX: S len "UnitScaleFactor" S len "double" S len "Number" S len "" D <f64>
    let p = i + key.length;
    let ok = true;
    for (let s = 0; s < 3 && ok; s++) {
      if (b[p] !== 0x53) { ok = false; break; }
      const len = b.readUInt32LE(p + 1);
      p += 5 + len;
    }
    if (ok && b[p] === 0x44) {
      const v = b.readDoubleLE(p + 1);
      if (v > 0 && v < 1e6) return v / 100;
    }
    i = b.indexOf(key, i + 1);
  }
  return null;
}

const SI_PREFIX = { EXA: 1e18, PETA: 1e15, TERA: 1e12, GIGA: 1e9, MEGA: 1e6, KILO: 1e3, HECTO: 1e2, DECA: 1e1, DECI: 1e-1, CENTI: 1e-2, MILLI: 1e-3, MICRO: 1e-6 };

function ifcUnit(file) {
  const t = readHead(file, 32 * 1024 * 1024).toString('latin1');
  const conv = t.match(/IFCCONVERSIONBASEDUNIT\s*\([^;]*?\.LENGTHUNIT\.\s*,\s*'([^']+)'/i);
  if (conv) {
    const n = conv[1].toUpperCase();
    if (n.includes('INCH')) return 0.0254;
    if (n.includes('FOOT') || n.includes('FEET')) return 0.3048;
  }
  const si = t.match(/IFCSIUNIT\s*\([^;]*?\.LENGTHUNIT\.\s*,\s*(?:\.(\w+)\.|\$)\s*,\s*\.METRE\./i);
  if (si) return si[1] ? (SI_PREFIX[si[1].toUpperCase()] || 1) : 1;
  return null;
}

function detectUnit(file, ext) {
  try {
    if (ext === '.fbx') return fbxUnit(file);
    if (ext === '.ifc') return ifcUnit(file);
    if (ext === '.glb' || ext === '.gltf') return 1; // glTF is metres by specification
  } catch { /* fall through */ }
  return null;
}

module.exports = { detectUnit };
