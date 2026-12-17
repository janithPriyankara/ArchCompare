// Approximate solar position (accurate to ~1 degree; good for presentation lighting).
// latitude in degrees (+N), month 1-12, day 1-31, hour = local solar time (decimal),
// northDeg rotates the compass relative to the model (-Z is model north at 0).
import { Vector3, MathUtils } from 'three';

const DAYS = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];

export function sunDirection(latitude, month, day, hour, northDeg = 0) {
  const N = DAYS[Math.max(0, Math.min(11, (month | 0) - 1))] + (day || 1);
  const rad = Math.PI / 180;
  const decl = 23.44 * Math.sin(rad * (360 / 365) * (N - 81));
  const H = 15 * (hour - 12);
  const lat = latitude * rad, d = decl * rad, h = H * rad;
  const sinEl = Math.sin(lat) * Math.sin(d) + Math.cos(lat) * Math.cos(d) * Math.cos(h);
  const el = Math.asin(MathUtils.clamp(sinEl, -1, 1));
  // azimuth measured clockwise from north
  const az = Math.atan2(Math.sin(h), Math.cos(h) * Math.sin(lat) - Math.tan(d) * Math.cos(lat)) + Math.PI;
  const elVis = Math.max(el, 2 * rad); // keep a grazing light at night/dawn so the model stays readable
  const v = new Vector3(Math.cos(elVis) * Math.sin(az), Math.sin(elVis), -Math.cos(elVis) * Math.cos(az));
  v.applyAxisAngle(new Vector3(0, 1, 0), -northDeg * rad);
  return { dir: v.normalize(), elevation: el / rad, azimuth: az / rad };
}
