/**
 * Pure-Node 3D wireframe GIF generator (no external deps).
 * Renders a rotating 3D cube + inner octahedron + orbit ring with depth shading
 * into a valid GIF89a animation.
 */

const W = 160;
const H = 160;
const FRAMES = 16;
const DELAY_CS = 8; // 80ms per frame (~1.28s loop)

/* ---------- 8x8x4 RGB palette (256 colors) ---------- */
function buildPalette() {
  const table = Buffer.alloc(256 * 3);
  for (let i = 0; i < 256; i++) {
    const r = ((i >> 5) & 7) * 36;
    const g = ((i >> 2) & 7) * 36;
    const b = (i & 3) * 85;
    table[i * 3] = r;
    table[i * 3 + 1] = g;
    table[i * 3 + 2] = b;
  }
  return table;
}

function rgbIndex(r, g, b) {
  const qr = Math.min(7, Math.max(0, Math.round(r / 36)));
  const qg = Math.min(7, Math.max(0, Math.round(g / 36)));
  const qb = Math.min(3, Math.max(0, Math.round(b / 85)));
  return (qr << 5) | (qg << 2) | qb;
}

const COL_BG = rgbIndex(0, 0, 10);
const COL_STAR = rgbIndex(36, 72, 170);
const COL_BACK = rgbIndex(36, 108, 255);
const COL_MID = rgbIndex(0, 216, 255);
const COL_FRONT = rgbIndex(216, 252, 255);
const COL_GLOW = rgbIndex(0, 72, 170);
const COL_CORE = rgbIndex(255, 255, 255);

/* ---------- Framebuffer ---------- */
function makeFrame() {
  const buf = Buffer.alloc(W * H, COL_BG);
  // Static starfield dots
  for (let i = 0; i < 40; i++) {
    const x = (i * 37 + 13) % W;
    const y = (i * 53 + 7) % H;
    buf[y * W + x] = COL_STAR;
  }
  return buf;
}

function plot(buf, x, y, c) {
  if (x < 0 || x >= W || y < 0 || y >= H) return;
  buf[y * W + x] = c;
}

function plotGlow(buf, x, y, c) {
  plot(buf, x - 1, y, c);
  plot(buf, x + 1, y, c);
  plot(buf, x, y - 1, c);
  plot(buf, x, y + 1, c);
}

function line(buf, x0, y0, x1, y1, color, glow) {
  x0 = Math.round(x0); y0 = Math.round(y0);
  x1 = Math.round(x1); y1 = Math.round(y1);
  const dx = x1 - x0;
  const dy = y1 - y0;
  const steps = Math.max(Math.abs(dx), Math.abs(dy), 1);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round(x0 + dx * t);
    const y = Math.round(y0 + dy * t);
    if (glow !== undefined) plotGlow(buf, x, y, glow);
    plot(buf, x, y, color);
  }
}

/* ---------- 3D math ---------- */
function rotatePoint([x, y, z], ax, ay, az) {
  // X
  let y1 = y * Math.cos(ax) - z * Math.sin(ax);
  let z1 = y * Math.sin(ax) + z * Math.cos(ax);
  // Y
  let x2 = x * Math.cos(ay) + z1 * Math.sin(ay);
  let z2 = -x * Math.sin(ay) + z1 * Math.cos(ay);
  // Z
  let x3 = x2 * Math.cos(az) - y1 * Math.sin(az);
  let y3 = x2 * Math.sin(az) + y1 * Math.cos(az);
  return [x3, y3, z2];
}

function project([x, y, z]) {
  const dist = 3.6;
  const fov = 210;
  const zz = z + dist;
  const scale = fov / Math.max(0.6, zz);
  return [W / 2 + x * scale, H / 2 + y * scale, z];
}

const CUBE_VERTS = [
  [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
  [-1, -1, 1],  [1, -1, 1],  [1, 1, 1],  [-1, 1, 1],
];
const CUBE_EDGES = [
  [0,1],[1,2],[2,3],[3,0],
  [4,5],[5,6],[6,7],[7,4],
  [0,4],[1,5],[2,6],[3,7],
];

const OCTA_VERTS = [
  [1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1],
];
const OCTA_EDGES = [
  [0,2],[0,3],[0,4],[0,5],
  [1,2],[1,3],[1,4],[1,5],
  [2,4],[4,3],[3,5],[5,2],
];

function drawEdges(buf, verts3d, edges, brightBoost = 0) {
  // Sort edges by average z (back to front)
  const prepared = edges.map(([a, b]) => {
    const p1 = verts3d[a];
    const p2 = verts3d[b];
    return { p1, p2, avgZ: (p1[2] + p2[2]) / 2 };
  }).sort((e1, e2) => e2.avgZ - e1.avgZ);

  for (const { p1, p2, avgZ } of prepared) {
    const s1 = project(p1);
    const s2 = project(p2);

    let color = COL_MID;
    let glow = COL_GLOW;
    if (avgZ < -0.35) {
      color = COL_FRONT;
      glow = COL_MID;
    } else if (avgZ < 0.15) {
      color = COL_MID;
      glow = COL_BACK;
    } else {
      color = COL_BACK;
      glow = COL_GLOW;
    }
    if (brightBoost > 0) {
      color = COL_FRONT;
      glow = COL_MID;
    }
    line(buf, s1[0], s1[1], s2[0], s2[1], color, glow);
  }
}

function renderFrame(frameIdx) {
  const buf = makeFrame();
  const t = (frameIdx / FRAMES) * Math.PI * 2;

  // Outer cube
  const ax1 = t * 0.85 + 0.35;
  const ay1 = t * 1.1;
  const az1 = t * 0.4;
  const cube3d = CUBE_VERTS.map((v) => rotatePoint(v.map((c) => c * 1.15), ax1, ay1, az1));
  drawEdges(buf, cube3d, CUBE_EDGES);

  // Inner octahedron (counter-rotating)
  const ax2 = -t * 1.4;
  const ay2 = t * 0.9 + 0.7;
  const octa3d = OCTA_VERTS.map((v) => rotatePoint(v.map((c) => c * 0.72), ax2, ay2, t * 0.6));
  drawEdges(buf, octa3d, OCTA_EDGES, 1);

  // Orbit ring (24 points around tilted circle)
  const ringPts = [];
  const R = 1.65;
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    const raw = [Math.cos(a) * R, Math.sin(a) * R, 0];
    ringPts.push(rotatePoint(raw, Math.PI / 2.6, t * 0.7, 0));
  }
  for (let i = 0; i < ringPts.length; i++) {
    const p1 = project(ringPts[i]);
    const p2 = project(ringPts[(i + 1) % ringPts.length]);
    const zAvg = (ringPts[i][2] + ringPts[(i + 1) % ringPts.length][2]) / 2;
    const col = zAvg < 0 ? COL_MID : COL_BACK;
    line(buf, p1[0], p1[1], p2[0], p2[1], col);
  }

  // Core dot
  const core = project([0, 0, 0]);
  for (let dx = -2; dx <= 2; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      if (dx * dx + dy * dy <= 4) plot(buf, Math.round(core[0]) + dx, Math.round(core[1]) + dy, COL_CORE);
    }
  }

  return buf;
}

/* ---------- GIF LZW (uncompressed with frequent Clear Code) ---------- */
function lzwEncode8(pixels) {
  const out = [];
  let bitBuf = 0;
  let bitCount = 0;

  const writeCode = (code, bits) => {
    bitBuf |= code << bitCount;
    bitCount += bits;
    while (bitCount >= 8) {
      out.push(bitBuf & 0xff);
      bitBuf >>= 8;
      bitCount -= 8;
    }
  };

  const CLEAR = 256;
  const EOI = 257;
  const MAX_CHUNK = 180; // keep dictionary well below 512 so 9-bit codes always valid

  writeCode(CLEAR, 9);
  let sinceClear = 0;

  for (let i = 0; i < pixels.length; i++) {
    writeCode(pixels[i], 9);
    sinceClear++;
    if (sinceClear === MAX_CHUNK) {
      writeCode(CLEAR, 9);
      sinceClear = 0;
    }
  }

  writeCode(CLEAR, 9);
  writeCode(EOI, 9);

  if (bitCount > 0) out.push(bitBuf & 0xff);
  return Buffer.from(out);
}

function toSubBlocks(buf) {
  const parts = [];
  for (let i = 0; i < buf.length; i += 255) {
    const slice = buf.subarray(i, i + 255);
    parts.push(Buffer.from([slice.length]), slice);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

let cachedGif = null;

export function generate3dGif() {
  if (cachedGif) return cachedGif;

  const header = Buffer.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    W & 0xff, (W >> 8) & 0xff,
    H & 0xff, (H >> 8) & 0xff,
    0xf7, // global color table (256 colors)
    0x00,
    0x00,
  ]);

  const palette = buildPalette();

  // Netscape looping extension (infinite loop)
  const netscape = Buffer.from([
    0x21, 0xff, 0x0b,
    0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
    0x03, 0x01, 0x00, 0x00, 0x00,
  ]);

  const framesBuf = [];
  for (let f = 0; f < FRAMES; f++) {
    const pixels = renderFrame(f);
    const lzw = lzwEncode8(pixels);
    const gce = Buffer.from([
      0x21, 0xf9, 0x04, 0x04,
      DELAY_CS & 0xff, (DELAY_CS >> 8) & 0xff,
      0x00, 0x00,
    ]);
    const imgDesc = Buffer.from([
      0x2c, 0x00, 0x00, 0x00, 0x00,
      W & 0xff, (W >> 8) & 0xff,
      H & 0xff, (H >> 8) & 0xff,
      0x00,
    ]);
    const minCodeSize = Buffer.from([0x08]);
    framesBuf.push(Buffer.concat([gce, imgDesc, minCodeSize, toSubBlocks(lzw)]));
  }

  const trailer = Buffer.from([0x3b]);

  cachedGif = Buffer.concat([header, palette, netscape, ...framesBuf, trailer]);
  return cachedGif;
}
