// Proud Little Baker — a tiny flour-dusted kitchen robot hoisting a
// hilariously lopsided sourdough loaf overhead.
// Everything is drawn procedurally: a small signed-distance rasterizer
// (supersampled 2x, then box-downsampled) plus a hand-written PNG encoder.
// Node standard library only. No assets, no fonts, no text, no clock,
// no nondeterminism: two runs produce byte-identical output.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

// ---------------------------------------------------------------- canvas
const W = 1024;
const H = 1024;
const SS = 2; // supersampling factor
const DW = W * SS;
const DH = H * SS;
const buf = new Uint8ClampedArray(DW * DH * 4);

// ---------------------------------------------------------------- colours
function hex(s) {
  return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
}
function mix(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

// A paint is either a solid [r,g,b] / [r,g,b,a] or a function (x,y)=>[r,g,b,a].
function solid(c, a = 1) { return [c[0], c[1], c[2], a]; }
function vGrad(y0, y1, cTop, cBot, a = 1) {
  return (x, y) => { const c = mix(cTop, cBot, clamp01((y - y0) / (y1 - y0))); return [c[0], c[1], c[2], a]; };
}
function radial(cx, cy, r, cIn, cOut, a = 1) {
  return (x, y) => {
    const d = Math.hypot(x - cx, y - cy) / r;
    const c = mix(cIn, cOut, clamp01(d));
    return [c[0], c[1], c[2], a];
  };
}

// ---------------------------------------------------------------- raster core
// Fill every device pixel whose logical position satisfies sdf(x,y) <= 0,
// with a soft edge of `soft` logical pixels for anti-aliasing.
function shape(x0, y0, x1, y1, sdf, paint, soft = 1.1) {
  const isFn = typeof paint === "function";
  const dx0 = Math.max(0, Math.floor(x0 * SS));
  const dy0 = Math.max(0, Math.floor(y0 * SS));
  const dx1 = Math.min(DW - 1, Math.ceil(x1 * SS));
  const dy1 = Math.min(DH - 1, Math.ceil(y1 * SS));
  for (let dy = dy0; dy <= dy1; dy++) {
    const y = (dy + 0.5) / SS;
    let idx = (dy * DW + dx0) * 4;
    for (let dx = dx0; dx <= dx1; dx++, idx += 4) {
      const x = (dx + 0.5) / SS;
      const d = sdf(x, y);
      if (d > soft) continue;
      const cov = clamp01(0.5 - d / (2 * soft));
      if (cov <= 0) continue;
      const p = isFn ? paint(x, y) : paint;
      const a = cov * (p.length > 3 ? p[3] : 1);
      if (a <= 0) continue;
      const ia = 1 - a;
      buf[idx] = p[0] * a + buf[idx] * ia;
      buf[idx + 1] = p[1] * a + buf[idx + 1] * ia;
      buf[idx + 2] = p[2] * a + buf[idx + 2] * ia;
      buf[idx + 3] = 255;
    }
  }
}

// Signed-distance helpers (approximations are fine for soft shapes).
function ellipseSdf(cx, cy, rx, ry, rot = 0) {
  const cos = Math.cos(rot), sin = Math.sin(rot);
  const m = Math.min(rx, ry);
  return (x, y) => {
    let dx = x - cx, dy = y - cy;
    if (rot !== 0) { const tx = dx * cos + dy * sin; dy = -dx * sin + dy * cos; dx = tx; }
    const q = (dx / rx) * (dx / rx) + (dy / ry) * (dy / ry);
    return (Math.sqrt(q) - 1) * m;
  };
}
function ellipse(cx, cy, rx, ry, paint, rot = 0, soft = 1.1) {
  const r = Math.max(rx, ry) + soft + 2;
  shape(cx - r, cy - r, cx + r, cy + r, ellipseSdf(cx, cy, rx, ry, rot), paint, soft);
}
function circle(cx, cy, r, paint, soft = 1.1) { ellipse(cx, cy, r, r, paint, 0, soft); }

// Union of ellipses: parts = [cx, cy, rx, ry, rot?]
function blob(parts, paint, soft = 1.1) {
  const sdfs = parts.map((p) => ellipseSdf(p[0], p[1], p[2], p[3], p[4] || 0));
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const p of parts) {
    const r = Math.max(p[2], p[3]) + soft + 2;
    x0 = Math.min(x0, p[0] - r); y0 = Math.min(y0, p[1] - r);
    x1 = Math.max(x1, p[0] + r); y1 = Math.max(y1, p[1] + r);
  }
  shape(x0, y0, x1, y1, (x, y) => {
    let d = 1e9;
    for (const f of sdfs) { const v = f(x, y); if (v < d) d = v; }
    return d;
  }, paint, soft);
}

function rrectSdf(cx, cy, w, h, r, rot = 0) {
  const cos = Math.cos(rot), sin = Math.sin(rot);
  return (x, y) => {
    let dx = x - cx, dy = y - cy;
    if (rot !== 0) { const tx = dx * cos + dy * sin; dy = -dx * sin + dy * cos; dx = tx; }
    const qx = Math.abs(dx) - (w / 2 - r);
    const qy = Math.abs(dy) - (h / 2 - r);
    const ax = Math.max(qx, 0), ay = Math.max(qy, 0);
    return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
  };
}
function rrect(cx, cy, w, h, r, paint, rot = 0, soft = 1.1) {
  const R = Math.hypot(w, h) / 2 + soft + 2;
  shape(cx - R, cy - R, cx + R, cy + R, rrectSdf(cx, cy, w, h, r, rot), paint, soft);
}

function segDist(x, y, x1, y1, x2, y2) {
  const vx = x2 - x1, vy = y2 - y1;
  const len2 = vx * vx + vy * vy;
  let t = len2 === 0 ? 0 : ((x - x1) * vx + (y - y1) * vy) / len2;
  t = clamp01(t);
  return Math.hypot(x - (x1 + vx * t), y - (y1 + vy * t));
}
// Thick round-capped segment.
function capsule(x1, y1, x2, y2, r, paint, soft = 1.1) {
  shape(Math.min(x1, x2) - r - 2, Math.min(y1, y2) - r - 2,
        Math.max(x1, x2) + r + 2, Math.max(y1, y2) + r + 2,
        (x, y) => segDist(x, y, x1, y1, x2, y2) - r, paint, soft);
}
// Tapered segment: radius r1 at start, r2 at end (stamped circles).
function tapered(x1, y1, x2, y2, r1, r2, paint) {
  const len = Math.hypot(x2 - x1, y2 - y1);
  const steps = Math.max(2, Math.ceil(len / 3));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    circle(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, r1 + (r2 - r1) * t, paint);
  }
}
// Stroke a cubic bezier with width varying via widthFn(t); round stamps.
function bezierStroke(p0, p1, p2, p3, widthFn, paint) {
  const steps = 90;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps, u = 1 - t;
    const x = u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0];
    const y = u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1];
    circle(x, y, widthFn(t) / 2, paint);
  }
}
// Stroke an elliptical arc.
function arcStroke(cx, cy, rx, ry, a0, a1, width, paint, rot = 0) {
  const steps = 70;
  const cos = Math.cos(rot), sin = Math.sin(rot);
  for (let i = 0; i <= steps; i++) {
    const a = a0 + (a1 - a0) * (i / steps);
    const lx = Math.cos(a) * rx, ly = Math.sin(a) * ry;
    circle(cx + lx * cos - ly * sin, cy + lx * sin + ly * cos, width / 2, paint);
  }
}
// Filled polygon (even-odd inside test + edge distance).
function polygon(points, paint, soft = 1.1) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const p of points) {
    x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]);
    x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
  }
  const n = points.length;
  shape(x0 - 2, y0 - 2, x1 + 2, y1 + 2, (x, y) => {
    let inside = false, d = 1e9;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = points[i][0], yi = points[i][1];
      const xj = points[j][0], yj = points[j][1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
      const dd = segDist(x, y, xi, yi, xj, yj);
      if (dd < d) d = dd;
    }
    return inside ? -d : d;
  }, paint, soft);
}
// Soft radial puff (flour clouds, glows, shadows).
function puff(cx, cy, rx, ry, c, maxA) {
  shape(cx - rx, cy - ry, cx + rx, cy + ry, () => -10, (x, y) => {
    const q = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
    const a = q >= 1 ? 0 : maxA * (1 - q) * (1 - q);
    return [c[0], c[1], c[2], a];
  }, 1);
}

// Deterministic scatter (fixed-seed LCG — same sequence every run).
function scatter(seed, count, fn) {
  let s = seed >>> 0;
  const next = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  for (let i = 0; i < count; i++) fn(next(), next(), next(), i);
}

// ---------------------------------------------------------------- palette
const C = {
  wallTop: hex("#fff3da"), wallBot: hex("#f6d9ab"),
  glow: hex("#fff8e6"),
  winFrame: hex("#a9743f"), winPaneTop: hex("#cfeaf7"), winPaneBot: hex("#a8d4ea"),
  sun: hex("#ffe9a3"), hill: hex("#b7ddb0"),
  clockFace: hex("#fff8ea"), clockRim: hex("#c98d54"), clockInk: hex("#8a6a4a"),
  counterTop: hex("#c98a52"), counterEdge: hex("#a96f3c"),
  cabinet: hex("#9db8a4"), cabinetDark: hex("#84a28c"),
  floorTop: hex("#c08a55"), floorBot: hex("#9c6a3c"), floorLine: hex("#7d5229"),
  sack: hex("#e8d3ae"), sackDark: hex("#cbb183"), flour: hex("#ffffff"),
  bowl: hex("#e2705a"), bowlDark: hex("#c2543f"),
  teal: hex("#35a99e"), tealLight: hex("#79d6c8"), tealDark: hex("#1e7a74"), tealDeep: hex("#155e5a"),
  face: hex("#fff6e2"), faceShade: hex("#f3e2c2"),
  coral: hex("#ff7a59"), coralDark: hex("#e6533f"), coralLight: hex("#ffa087"),
  eyeDark: hex("#2b2320"), iris: hex("#5a3a26"),
  blush: hex("#ff9d9d"), mouth: hex("#7c3b2e"), tongue: hex("#ff8f8f"),
  hatWhite: hex("#ffffff"), hatShade: hex("#e3e9f2"), hatLine: hex("#c3cedd"),
  apron: hex("#fffaf0"), apronShade: hex("#efe0c6"),
  crustTop: hex("#f0b45e"), crustMid: hex("#dd8f3a"), crustDark: hex("#a85a20"), crustDeep: hex("#7e3f14"),
  slash: hex("#f9e3b4"), slashShadow: hex("#b06a28"),
  wood: hex("#c98a52"), woodDark: hex("#9c6535"), woodLine: hex("#8a5529"),
  steam: hex("#ffffff"),
  shadow: hex("#7a4a22"),
  crumb: hex("#d99a4e"),
};

// ---------------------------------------------------------------- background
shape(0, 0, W, H, () => -10, vGrad(0, H, C.wallTop, C.wallBot));
// Warm halo behind the hero.
puff(512, 500, 560, 560, C.glow, 0.55);
// Faint backsplash tiles just above the counter (very quiet).
for (let ty = 672; ty < 800; ty += 44) {
  capsule(0, ty, W, ty, 1.6, solid(hex("#eccd9c"), 0.45));
}
for (let tx = 60; tx < W; tx += 120) {
  capsule(tx, 650, tx, 800, 1.6, solid(hex("#eccd9c"), 0.3));
}

// Arched window, upper left.
(function window_() {
  const cx = 178, top = 92, w = 196, h = 300;
  const arch = (grow) => (x, y) => {
    const rect = rrectSdf(cx, top + h / 2, w + grow * 2, h + grow * 2, 26)(x, y);
    const dome = ellipseSdf(cx, top + 40, w / 2 + grow, 108 + grow)(x, y);
    return Math.min(rect, dome);
  };
  shape(cx - w / 2 - 22, top - 90, cx + w / 2 + 22, top + h + 22, arch(13), solid(C.winFrame));
  shape(cx - w / 2 - 8, top - 80, cx + w / 2 + 8, top + h + 8, arch(0),
    vGrad(top - 70, top + h, C.winPaneTop, C.winPaneBot));
  // Sun + hills, clipped to the inside of the arch.
  const clipIn = (sdf) => (x, y) => Math.max(sdf(x, y), arch(0)(x, y));
  shape(cx - 80, top + 20, cx, top + 110, clipIn(ellipseSdf(cx - 42, top + 62, 30, 30)),
    solid(C.sun, 0.95));
  shape(cx - w / 2, top + h - 70, cx + w / 2, top + h + 4,
    clipIn(ellipseSdf(cx - 70, top + h - 6, 120, 52)), solid(C.hill, 0.8));
  shape(cx - w / 2, top + h - 70, cx + w / 2, top + h + 4,
    clipIn(ellipseSdf(cx + 78, top + h + 4, 110, 60)), solid(hex("#9fd094"), 0.8));
  // Mullions.
  capsule(cx, top - 62, cx, top + h, 6, solid(C.winFrame));
  capsule(cx - w / 2, top + 118, cx + w / 2, top + 118, 6, solid(C.winFrame));
  capsule(cx - w / 2, top + 216, cx + w / 2, top + 216, 6, solid(C.winFrame));
  // Sill.
  rrect(cx, top + h + 16, w + 56, 20, 9, solid(C.winFrame));
  // Morning light spill.
  polygon([[cx + 40, top + 120], [cx + 300, top + 430], [cx + 60, top + 470], [cx - 60, top + 200]],
    solid(hex("#fff2c4"), 0.16), 30);
})();

// Round wall clock, upper right (no numerals — ticks only).
(function clock() {
  const cx = 862, cy = 182, r = 82;
  circle(cx, cy + 6, r, solid(C.shadow, 0.18), 6);
  circle(cx, cy, r, solid(C.clockRim));
  circle(cx, cy, r - 13, solid(C.clockFace));
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const big = i % 3 === 0;
    capsule(cx + Math.cos(a) * (r - 30), cy + Math.sin(a) * (r - 30),
            cx + Math.cos(a) * (r - (big ? 20 : 24)), cy + Math.sin(a) * (r - (big ? 20 : 24)),
            big ? 4 : 2.6, solid(C.clockInk, 0.75));
  }
  capsule(cx, cy, cx - 30, cy - 38, 6, solid(C.clockInk));       // hour hand ~10
  capsule(cx, cy, cx + 44, cy - 30, 4.5, solid(C.clockInk));     // minute hand
  capsule(cx, cy, cx + 12, cy + 48, 2.6, solid(C.coral, 0.9));   // second hand
  circle(cx, cy, 7, solid(C.coralDark));
})();

// Counter + cabinets + floor.
rrect(512, 800, 1100, 34, 8, vGrad(783, 817, C.counterTop, C.counterEdge));
shape(0, 817, W, 905, () => -10, vGrad(817, 905, C.cabinet, C.cabinetDark));
for (let i = 0; i < 5; i++) {
  const x = 108 + i * 204;
  rrect(x, 862, 168, 66, 10, solid(C.cabinetDark, 0.55));
  rrect(x, 862, 150, 50, 8, solid(C.cabinet, 0.9));
  circle(x + 62, 862, 6, solid(hex("#6d8a74")));
}
shape(0, 905, W, H, () => -10, vGrad(905, H, C.floorTop, C.floorBot));
for (let i = 0; i < 4; i++) capsule(0, 932 + i * 30, W, 932 + i * 30, 2, solid(C.floorLine, 0.45));
for (let i = 0; i < 7; i++) capsule(70 + i * 150, 905, 30 + i * 160, H, 2, solid(C.floorLine, 0.3));

// Flour sack, left edge of counter.
(function sack() {
  ellipse(128, 792, 78, 14, solid(C.shadow, 0.25), 0, 5);
  blob([[128, 716, 66, 78], [86, 758, 40, 44], [170, 758, 40, 44]],
    vGrad(640, 795, hex("#f2e2c0"), C.sackDark));
  ellipse(128, 652, 52, 20, solid(C.sackDark));
  ellipse(128, 646, 46, 17, solid(C.flour));                    // flour mound
  ellipse(112, 640, 22, 10, solid(C.flour));
  capsule(150, 646, 196, 606, 7, solid(C.woodDark));            // scoop handle
  ellipse(202, 600, 20, 13, solid(C.wood), -0.7);
  ellipse(202, 596, 15, 8, solid(C.flour), -0.7);
  // Folded rim + vertical sack creases (no smile-like arc).
  rrect(128, 668, 118, 26, 12, vGrad(655, 682, hex("#f2e2c0"), C.sackDark));
  bezierStroke([92, 690], [84, 730], [86, 762], [94, 788], () => 4, solid(C.sackDark, 0.55));
  bezierStroke([164, 690], [172, 730], [170, 762], [162, 788], () => 4, solid(C.sackDark, 0.55));
  scatter(41, 26, (a, b, c) => {
    circle(52 + a * 160, 786 + b * 16, 1.6 + c * 2.6, solid(C.flour, 0.75));
  });
})();

// Small bowl, right edge of counter.
(function bowl() {
  ellipse(898, 794, 74, 12, solid(C.shadow, 0.25), 0, 5);
  shape(820, 716, 976, 800, (x, y) => Math.max(ellipseSdf(898, 742, 76, 52)(x, y), 726 - y),
    vGrad(726, 796, C.bowl, C.bowlDark));
  ellipse(898, 728, 76, 15, solid(C.bowlDark));
  ellipse(898, 726, 66, 12, solid(C.flour));                    // flour in bowl
  ellipse(878, 720, 26, 9, solid(C.flour));
  capsule(946, 700, 990, 652, 6, solid(C.woodDark));            // spoon
  ellipse(994, 646, 15, 10, solid(C.wood), -0.8);
  scatter(97, 20, (a, b, c) => {
    circle(812 + a * 180, 788 + b * 14, 1.6 + c * 2.4, solid(C.flour, 0.7));
  });
})();

// Contact shadow under the robot.
puff(512, 962, 250, 42, C.shadow, 0.38);
puff(512, 958, 160, 30, C.shadow, 0.35);

// ---------------------------------------------------------------- robot: legs
// Kicked-up leg (right, joy!) behind body — bent knee, foot flicked up.
tapered(578, 858, 664, 852, 30, 26, vGrad(820, 890, C.teal, C.tealDark));
circle(664, 852, 27, radial(654, 842, 52, C.teal, C.tealDark)); // knee joint
tapered(664, 852, 712, 796, 25, 21, vGrad(770, 860, C.tealLight, C.teal));
// Kicked shoe: toe pointing up-right, cream sole along its lower edge.
ellipse(742, 772, 54, 28, vGrad(742, 800, C.coral, C.coralDark), -0.62);
ellipse(772, 744, 27, 18, solid(C.coralLight), -0.62);
capsule(712, 816, 792, 762, 7.5, solid(C.face));                // sole along underside
// Planted leg + shoe (drawn strong; flour cloud goes behind it later).
tapered(468, 862, 458, 932, 28, 24, vGrad(855, 940, C.teal, C.tealDark));
ellipse(452, 948, 60, 26, vGrad(924, 972, C.coral, C.coralDark));
ellipse(416, 940, 29, 16, solid(C.coralLight));
arcStroke(452, 948, 44, 20, Math.PI * 1.15, Math.PI * 1.7, 4.5, solid(C.coralDark, 0.55)); // toe-cap seam
rrect(452, 968, 114, 15, 7, solid(C.face));

// ---------------------------------------------------------------- robot: arms (behind head/body, raised overhead)
function arm(sx, sy, ex, ey, hx, hy) {
  tapered(sx, sy, ex, ey, 34, 29, vGrad(hy, sy, C.tealLight, C.teal));
  circle(ex, ey, 30, solid(C.tealDark));                        // elbow joint
  circle(ex, ey, 30, radial(ex - 10, ey - 12, 46, C.teal, C.tealDark));
  tapered(ex, ey, hx, hy, 27, 23, vGrad(hy, ey, C.tealLight, C.teal));
  // Flour dusting on the forearm.
  scatter(sx > 512 ? 7 : 13, 22, (a, b, c) => {
    const t = a;
    circle(ex + (hx - ex) * t + (b - 0.5) * 34, ey + (hy - ey) * t + (c - 0.5) * 26,
      2 + b * 4.5, solid(C.flour, 0.55 + c * 0.4));
  });
}
arm(402, 668, 306, 548, 318, 404);   // left arm up to board (elbow bowed out)
arm(628, 668, 724, 548, 706, 380);   // right arm up to board

// ---------------------------------------------------------------- robot: body
blob([[515, 772, 142, 128], [515, 700, 118, 84]],
  radial(455, 690, 330, C.tealLight, C.tealDark));
// Belly shading + rim light.
puff(600, 830, 120, 110, C.tealDeep, 0.28);
arcStroke(515, 765, 138, 124, -1.15, 0.55, 9, solid(hex("#b8f2e6"), 0.65));
// Rivets.
for (const [rx, ry] of [[402, 726], [628, 726], [398, 800], [632, 800]]) {
  circle(rx, ry, 6, solid(C.tealDeep, 0.8));
  circle(rx - 2, ry - 2, 2.4, solid(C.tealLight, 0.9));
}
// Neck.
rrect(515, 662, 74, 44, 16, vGrad(642, 684, C.tealDark, C.tealDeep));

// Apron.
blob([[515, 792, 108, 104], [515, 716, 84, 62]],
  vGrad(660, 900, C.apron, C.apronShade));
capsule(452, 700, 428, 648, 11, solid(C.apronShade));           // straps
capsule(578, 700, 602, 648, 11, solid(C.apronShade));
arcStroke(515, 800, 104, 98, 0.15, Math.PI - 0.15, 4, solid(hex("#e2cfa8"), 0.8));
// Coral pocket with stitched edge and a curved opening.
rrect(515, 842, 98, 66, 18, vGrad(810, 876, C.coral, C.coralDark));
arcStroke(515, 824, 46, 20, 0.1, Math.PI - 0.1, 6, solid(C.coralDark, 0.85));
capsule(478, 828, 478, 862, 3, solid(hex("#ffd9cd"), 0.8));      // side stitching
capsule(552, 828, 552, 862, 3, solid(hex("#ffd9cd"), 0.8));
// Glowing heart-light on the bib.
puff(515, 738, 46, 46, C.coral, 0.4);
blob([[499, 726, 15, 15], [531, 726, 15, 15]], solid(C.coral));
polygon([[486, 732], [544, 732], [515, 768]], solid(C.coral));
circle(503, 722, 5, solid(hex("#ffd9cd"), 0.95));
// Flour handprint smudge on the apron.
(function handprint() {
  const cx = 448, cy = 806;
  ellipse(cx, cy, 21, 25, solid(C.flour, 0.92), 0.3);
  const fingers = [[-20, -30], [-7, -38], [7, -38], [19, -29], [27, -8]];
  for (const [fx, fy] of fingers) {
    capsule(cx + fx * 0.55, cy + fy * 0.55, cx + fx, cy + fy, 6.5, solid(C.flour, 0.92));
  }
  scatter(23, 30, (a, b, c) => {
    circle(430 + a * 180, 700 + b * 180, 1.8 + c * 4, solid(C.flour, 0.35 + c * 0.45));
  });
})();
// Big flour patch on the body's left side.
puff(428, 760, 52, 66, C.flour, 0.75);

// ---------------------------------------------------------------- robot: head
// Ear caps behind head.
for (const ex of [368, 662]) {
  circle(ex, 552, 40, radial(ex - 12, 536, 70, C.coralLight, C.coralDark));
  circle(ex, 552, 22, solid(C.coralDark));
  circle(ex, 552, 11, solid(C.coralLight));
}
// Head shell.
ellipse(515, 548, 156, 142, radial(450, 462, 340, C.tealLight, C.teal));
// Lower-head shading + rim.
puff(515, 668, 150, 60, C.tealDeep, 0.3);
arcStroke(515, 548, 150, 136, -2.25, -0.75, 10, solid(hex("#c2f5ea"), 0.75));
// Panel line.
arcStroke(515, 548, 140, 126, 0.35, Math.PI - 0.35, 3.5, solid(C.tealDeep, 0.35));
// Cream face panel.
ellipse(515, 560, 126, 112, radial(472, 492, 280, hex("#fffaf0"), C.faceShade));
arcStroke(515, 560, 122, 108, 0.2, Math.PI - 0.2, 4, solid(hex("#ecd9b8"), 0.9));

// Antenna, bent with effort, springing out from the head's right side.
bezierStroke([646, 470], [712, 436], [756, 452], [768, 498], () => 10, solid(C.tealDark));
puff(770, 512, 32, 32, C.coral, 0.25);
circle(770, 512, 20, radial(762, 502, 34, C.coralLight, C.coralDark));
circle(762, 503, 6, solid(hex("#ffe3d9"), 0.95));

// Chef hat, tilted jauntily on the upper-left of the head.
(function hat() {
  const rot = -0.54, cx = 376, cy = 488;
  const cos = Math.cos(rot), sin = Math.sin(rot);
  const at = (lx, ly) => [cx + lx * cos - ly * sin, cy + lx * sin + ly * cos];
  // Puffy crown lobes.
  const lobes = [[-68, -20, 58], [0, -52, 68], [68, -20, 58], [-34, -64, 54], [38, -64, 54]]
    .map(([lx, ly, r]) => { const [x, y] = at(lx, ly); return [x, y, r, r * 0.92]; });
  blob(lobes, vGrad(cy - 120, cy + 30, C.hatWhite, C.hatShade));
  // Fold shading.
  for (const lx of [-44, 0, 44]) {
    const [x1, y1] = at(lx, -78), [x2, y2] = at(lx * 1.25, -14);
    bezierStroke([x1, y1], [(x1 + x2) / 2 - 8, (y1 + y2) / 2], [(x1 + x2) / 2 + 8, (y1 + y2) / 2], [x2, y2],
      () => 6, solid(C.hatLine, 0.65));
  }
  // Band.
  rrect(cx, cy + 16, 168, 46, 20, vGrad(cy - 6, cy + 40, C.hatWhite, hex("#dbe4f0")), rot);
  const [bx, by] = at(-38, 8);
  puff(bx, by, 40, 22, hex("#f3e9d2"), 0.8);                    // floury smudge on band
})();

// Face — eyes looking up at the loaf, squeezed-happy brows, proud open grin.
function eye(cx) {
  ellipse(cx, 548, 33, 41, solid(hex("#ffffff")));
  ellipse(cx, 548, 33, 41, radial(cx, 522, 60, hex("#ffffff"), hex("#e8ddc8"), 0.55));
  circle(cx, 532, 19, solid(C.iris));                           // iris pushed up
  circle(cx, 530, 11, solid(C.eyeDark));
  circle(cx - 6, 522, 5.5, solid(C.flour, 0.98));
  circle(cx + 7, 540, 3, solid(C.flour, 0.85));
  arcStroke(cx, 548, 33, 41, Math.PI * 1.08, Math.PI * 1.92, 6, solid(C.tealDeep, 0.85)); // upper lid line
}
eye(462);
eye(568);
// Raised happy brows.
arcStroke(462, 508, 34, 26, Math.PI * 1.12, Math.PI * 1.88, 9, solid(C.tealDeep));
arcStroke(568, 508, 34, 26, Math.PI * 1.12, Math.PI * 1.88, 9, solid(C.tealDeep));
// Blush.
puff(412, 606, 34, 22, C.blush, 0.85);
puff(618, 606, 34, 22, C.blush, 0.85);
// Open smiling mouth (little "ooh!" of pride).
shape(478, 588, 552, 660, (x, y) => Math.max(ellipseSdf(515, 618, 34, 30)(x, y), 596 - y),
  solid(C.mouth));
shape(486, 616, 544, 656, (x, y) => Math.max(ellipseSdf(515, 640, 24, 17)(x, y), 624 - y),
  solid(C.tongue));
rrect(515, 602, 44, 13, 6, solid(C.flour));                     // top teeth
arcStroke(515, 612, 40, 34, 0.12, Math.PI - 0.12, 5, solid(hex("#a85a44"), 0.8));
// Flour on the face: forehead streak + cheek patch + nose dusting.
puff(462, 478, 58, 30, C.flour, 0.95);
puff(414, 584, 46, 38, C.flour, 0.95);
puff(622, 560, 34, 30, C.flour, 0.8);
puff(515, 586, 20, 12, C.flour, 0.85);
scatter(31, 36, (a, b, c) => {
  const ang = a * Math.PI * 2, rr = Math.sqrt(b);
  circle(515 + Math.cos(ang) * rr * 118, 552 + Math.sin(ang) * rr * 104,
    1.6 + c * 3.6, solid(C.flour, 0.4 + c * 0.5));
});
// Flour dusting across the top of the head shell.
puff(560, 428, 70, 34, C.flour, 0.8);

// Soft shadow cast by the board onto the head.
puff(515, 428, 190, 44, C.shadow, 0.22);

// ---------------------------------------------------------------- board + loaf
const boardCx = 502, boardCy = 356, boardRot = -0.045; // sags toward the heavy left side
// Board thickness + top.
ellipse(boardCx, boardCy + 14, 288, 48, solid(C.woodDark), boardRot);
ellipse(boardCx, boardCy, 288, 48, radial(boardCx - 90, boardCy - 26, 430, hex("#dda668"), C.wood), boardRot);
// Grain arcs.
for (const [grx, gry, ga] of [[250, 38, 0.5], [196, 29, 0.4], [140, 20, 0.32]]) {
  arcStroke(boardCx, boardCy, grx, gry, 0.15, Math.PI - 0.15, 3.4, solid(C.woodLine, ga), boardRot);
  arcStroke(boardCx, boardCy, grx, gry, Math.PI + 0.3, Math.PI * 2 - 0.3, 3, solid(C.woodLine, ga * 0.7), boardRot);
}

// Hands gripping the board underside + fingertips over the front edge.
function hand(hx, hy) {
  // Mitten cupped under the board, small fingertips curled over its front edge.
  ellipse(hx, hy, 35, 26, radial(hx - 10, hy - 12, 62, C.tealLight, C.tealDark));
  for (let i = -1; i <= 1; i++) {
    ellipse(hx + i * 17, hy - 16, 8.5, 10.5, solid(C.teal));
  }
  puff(hx - 8, hy + 6, 24, 15, C.flour, 0.8);
}
hand(330, 414);
hand(706, 392);

// The loaf: one huge drooping bulge on the left, a small nub on the right.
const loafParts = [
  [445, 255, 225, 115],        // main mass
  [255, 305, 125, 110],        // drooping bulge over the board's left edge
  [320, 195, 145, 90],         // left shoulder
  [485, 178, 140, 82],         // crown, left of centre
  [628, 284, 72, 54],          // small right nub
  [188, 364, 70, 62],          // droop tip hanging lowest
];
function loafPaint(x, y) {
  const t = clamp01((y - 120) / 300);
  let c = t < 0.45 ? mix(C.crustTop, C.crustMid, t / 0.45)
                   : mix(C.crustMid, C.crustDark, (t - 0.45) / 0.55);
  const edge = clamp01((Math.hypot(x - 440, y - 250) - 190) / 190);
  c = mix(c, C.crustDeep, edge * 0.45);
  const hi = clamp01(1 - Math.hypot(x - 400, y - 168) / 230);
  c = mix(c, hex("#ffd98f"), hi * hi * 0.55);
  return [c[0], c[1], c[2], 1];
}
// Contact shadow on board, then loaf with a darker under-rim for separation.
puff(452, 352, 270, 40, C.crustDeep, 0.4);
blob(loafParts.map(([x, y, rx, ry]) => [x, y + 7, rx, ry]), solid(C.crustDeep));
blob(loafParts, loafPaint);
// Baked spots.
scatter(53, 26, (a, b, c) => {
  const ang = a * Math.PI * 2, rr = 0.35 + b * 0.6;
  const x = 440 + Math.cos(ang) * rr * 230, y = 248 + Math.sin(ang) * rr * 104;
  ellipse(x, y, 6 + c * 13, 4 + c * 8, solid(C.crustDeep, 0.16 + c * 0.2), a * 3);
});
// Flour dusting on the crust.
puff(360, 176, 150, 56, C.flour, 0.5);
puff(560, 196, 110, 44, C.flour, 0.42);
puff(240, 262, 70, 60, C.flour, 0.4);
scatter(67, 60, (a, b, c) => {
  const ang = a * Math.PI * 2, rr = Math.sqrt(b);
  circle(440 + Math.cos(ang) * rr * 235, 240 + Math.sin(ang) * rr * 108,
    1.6 + c * 3.4, solid(C.flour, 0.3 + c * 0.5));
});
// Scoring slashes: pale, opening along the crown, shadow lip beneath.
function slash(cx, cy, len, rot) {
  // Thin crescent score: dark lip below, pale opened crumb above.
  ellipse(cx + 2, cy + 5, len / 2, 8.5, solid(C.slashShadow, 0.9), rot);
  ellipse(cx, cy, len / 2, 7.5, vGrad(cy - 9, cy + 9, hex("#fdf0cd"), C.slash), rot);
  ellipse(cx - len * 0.16, cy - 2, len / 4.6, 3.4, solid(hex("#fff8e2"), 0.95), rot);
}
slash(330, 200, 122, -0.46);
slash(472, 170, 136, -0.32);
slash(592, 208, 94, -0.16);
// Short fissures where the droop strains (kept vertical so they can't read as a smile).
bezierStroke([288, 336], [296, 352], [302, 362], [312, 372], () => 4, solid(C.crustDeep, 0.32));
bezierStroke([236, 362], [242, 376], [246, 384], [254, 392], () => 3.6, solid(C.crustDeep, 0.3));

// Steam curls.
function steam(x, y, h, lean) {
  bezierStroke([x, y], [x - 34, y - h * 0.34], [x + 38 + lean, y - h * 0.62], [x + lean, y - h],
    (t) => 17 * (1 - t * 0.55) + 4, solid(C.steam, 0.5));
  bezierStroke([x, y], [x - 34, y - h * 0.34], [x + 38 + lean, y - h * 0.62], [x + lean, y - h],
    (t) => 8 * (1 - t * 0.5) + 2, solid(C.steam, 0.75));
}
steam(330, 128, 92, -16);
steam(492, 104, 80, 12);
steam(640, 196, 74, 22);

// Falling crumbs + flour motes from the drooping side.
scatter(83, 10, (a, b, c) => {
  const x = 176 + a * 110, y = 436 + b * 130;
  if (c > 0.4) circle(x, y, 3.4 + c * 4.5, solid(C.crumb, 0.95));
  else circle(x, y, 2.2 + c * 3, solid(C.flour, 0.9));
});
circle(228, 452, 6, solid(C.crumb));
circle(268, 502, 4.5, solid(C.crumb));
circle(196, 528, 4, solid(C.crumb, 0.9));

// Flour cloud puffing around (not over) the planted shoe.
puff(336, 956, 96, 30, C.flour, 0.8);
puff(580, 964, 120, 28, C.flour, 0.65);
puff(676, 942, 76, 26, C.flour, 0.5);
puff(452, 982, 90, 20, C.flour, 0.55);
scatter(101, 70, (a, b, c) => {
  circle(300 + a * 440, 918 + b * 78, 1.8 + c * 4.2, solid(C.flour, 0.45 + c * 0.5));
});
// A few flour motes in the air around the hero.
scatter(113, 20, (a, b, c) => {
  circle(200 + a * 640, 400 + b * 400, 1.6 + c * 2.8, solid(C.flour, 0.22 + c * 0.35));
});

// Gentle vignette to finish.
shape(0, 0, W, H, () => -10, (x, y) => {
  const d = Math.hypot(x - 512, y - 500) / 760;
  const a = clamp01((d - 0.72) / 0.5) * 0.16;
  return [122, 74, 34, a];
});

// ---------------------------------------------------------------- downsample
const img = new Uint8Array(W * H * 3);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    let r = 0, g = 0, b = 0;
    for (let sy = 0; sy < SS; sy++) {
      let idx = ((y * SS + sy) * DW + x * SS) * 4;
      for (let sx = 0; sx < SS; sx++, idx += 4) {
        r += buf[idx]; g += buf[idx + 1]; b += buf[idx + 2];
      }
    }
    const n = SS * SS, o = (y * W + x) * 3;
    img[o] = Math.round(r / n); img[o + 1] = Math.round(g / n); img[o + 2] = Math.round(b / n);
  }
}

// ---------------------------------------------------------------- PNG encoder
const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
// Filter each scanline with whichever of the five PNG filters gives the
// smallest sum of absolute signed bytes (deterministic, compresses well).
function filterScanlines() {
  const stride = W * 3;
  const out = new Uint8Array(H * (stride + 1));
  const cand = new Uint8Array(stride);
  for (let y = 0; y < H; y++) {
    const row = y * stride, prev = row - stride;
    let bestType = 0, bestScore = Infinity;
    let best = null;
    for (let type = 0; type <= 4; type++) {
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const raw = img[row + i];
        const a = i >= 3 ? img[row + i - 3] : 0;
        const b = y > 0 ? img[prev + i] : 0;
        const c = y > 0 && i >= 3 ? img[prev + i - 3] : 0;
        let pred = 0;
        if (type === 1) pred = a;
        else if (type === 2) pred = b;
        else if (type === 3) pred = (a + b) >> 1;
        else if (type === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        const v = (raw - pred) & 0xff;
        cand[i] = v;
        score += v < 128 ? v : 256 - v;
        if (score >= bestScore) break;
      }
      if (score < bestScore) { bestScore = score; bestType = type; best = Uint8Array.from(cand); }
    }
    const o = y * (stride + 1);
    out[o] = bestType;
    out.set(best, o + 1);
  }
  return out;
}
function encodePng() {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, W);
  view.setUint32(4, H);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // colour type: truecolour RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const idat = deflateSync(filterScanlines(), { level: 9 });
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { png.set(p, off); off += p.length; }
  return png;
}

const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "entry.png"), encodePng());
