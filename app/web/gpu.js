// Detects the graphics hardware and picks a quality tier.
export const PRESETS = {
  high: {
    label: 'High', maxPixelRatio: 2, shadows: true, softShadows: true, shadowSize: 4096,
    ao: true, msaa: 4, targetFps: 50, minScale: 0.5, cacheHidden: 1,
  },
  balanced: {
    label: 'Balanced', maxPixelRatio: 1.25, shadows: true, softShadows: true, shadowSize: 2048,
    ao: true, msaa: 0, targetFps: 40, minScale: 0.4, cacheHidden: 1,
  },
  low: {
    label: 'Performance', maxPixelRatio: 1, shadows: true, softShadows: false, shadowSize: 1024,
    ao: false, msaa: 0, targetFps: 30, minScale: 0.33, cacheHidden: 0,
  },
};

export function detectGPU(renderer) {
  const gl = renderer.getContext();
  let name = 'Unknown GPU', vendor = '';
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) { name = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || name; vendor = gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) || ''; }
  } catch {}
  const s = `${vendor} ${name}`;
  let tier = 'balanced', kind = 'Integrated graphics';
  if (/SwiftShader|llvmpipe|softpipe|Basic Render|Microsoft Basic|Software/i.test(s)) { tier = 'low'; kind = 'Software rendering (no GPU acceleration)'; }
  else if (/GeForce|RTX|GTX|Quadro|NVIDIA|Radeon\s?(\(TM\)\s?)?(RX|Pro|VII|HD 7|R9)|Radeon RX|FirePro|Arc\(TM\) A|Intel\(R\) Arc|Arc A\d/i.test(s)) { tier = 'high'; kind = 'Dedicated graphics card'; }
  else if (/Intel|UHD|Iris|Radeon|Vega|Adreno|Mali|Apple/i.test(s)) { tier = 'balanced'; kind = 'Integrated graphics'; }
  const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  if (tier === 'balanced' && maxTex < 8192) tier = 'low';
  const pretty = name.replace(/^ANGLE \(/, '').replace(/\)$/, '').replace(/Direct3D11.*$/i, '').replace(/,\s*$/, '').replace(/\s*\(0x[0-9A-F]+\)/gi, '').trim();
  return { name: pretty, raw: name, vendor, tier, kind, maxTex, cores: navigator.hardwareConcurrency || 0, memoryGB: navigator.deviceMemory || null };
}
