// Maps between a frame's viewport pixels and the tab's. A map is [a, b, c, d, e, f], as in DOMMatrix:
// x' = a x + c y + e, y' = b x + d y + f. A frame element's content quad (four corners clockwise from
// the top left, as DevTools gives it) and the frame's own viewport size give one step; turns, scaling and
// zoom are in the quad. A quad that is not a parallelogram (a 3D turn) cannot be mapped this way.

export const IDENTITY = [1, 0, 0, 1, 0, 0];

export function quadMap(q, w, h) {
  if (!Array.isArray(q) || q.length !== 8 || !(w > 0) || !(h > 0)) throw new Error('The frame has no size on the page');
  const [x0, y0, x1, y1, x2, y2, x3, y3] = q;
  if (Math.abs(x0 + x2 - x1 - x3) > 1.5 || Math.abs(y0 + y2 - y1 - y3) > 1.5) throw new Error('The frame is turned in depth');
  return [(x1 - x0) / w, (y1 - y0) / w, (x3 - x0) / h, (y3 - y0) / h, x0, y0];
}

// m after n: a point goes through n first.
export const compose = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

export const apply = (m, { x, y }) => ({ x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] });

export function invert(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-9) throw new Error('The frame has no size on the page');
  const [a, b, c, d, e, f] = m;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

// The size of a w by h box after the map, for a close-up around it.
export const mappedSize = (m, w, h) => ({ w: Math.abs(m[0]) * w + Math.abs(m[2]) * h, h: Math.abs(m[1]) * w + Math.abs(m[3]) * h });
