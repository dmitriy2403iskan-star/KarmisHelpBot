// Програмний (без браузера і без GPU) рендер 3D-моделей прямо у воркері.
//
// Підтримує .glb/.gltf (вузли, матриці, індекси, нормалі, UV, кольори вершин,
// baseColor + baseColorTexture PNG/JPEG), .obj (+ .mtl з Kd і map_Kd), .stl (binary/ascii).
// Малює 4 ракурси (перспектива, спереду, збоку, згори) з 2× згладжуванням,
// віддає JPEG і статистику моделі.
//
// Якщо модель використовує те, що тут не підтримано (Draco/Meshopt-стиснення,
// дуже великі текстури) — кидається NeedBrowserError, і бот рендерить її через браузер.

import { unzlibSync } from "fflate";
import jpeg from "jpeg-js";

export class NeedBrowserError extends Error {}

// Колайдери (невидимі в грі об'єкти для фізики) — не малюємо, як і Unity.
// COL_/UCX_/UBX_/UCP_/USP_ — поширені префікси, плюс слова collider/collision у назві.
var COLLIDER_NAME = /^(col|ucx|ubx|ucp|usp|ume)[_.\-]|(^|[_.\-\s])(collider|collision|colliders)([_.\-\s\d]|$)/i;
export function isColliderName(name) {
  return !!name && COLLIDER_NAME.test(String(name));
}

var W = 1200, H = 900;           // підсумкова картинка (2×2 ракурси)
var VW = W / 2, VH = H / 2;      // один ракурс
var SS = 2;                      // суперсемплінг (згладжування країв)
var MAX_TEXTURE_PIXELS = 4.2e6;  // ~2048×2048 на одну текстуру
var MAX_TOTAL_TEXTURE_PIXELS = 12e6;
var MAX_TRIANGLES = 3e6;
var BG = [0x1b, 0x26, 0x30];
var SEP = [0x0d, 0x12, 0x17];

// ---------- маленька векторна математика ----------
var sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
var dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
var cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
var norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

function mat4Mul(a, b) {
  const o = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  }
  return o;
}

function mat4FromTRS(t, q, s) {
  const [x, y, z, w] = q || [0, 0, 0, 1];
  const [sx, sy, sz] = s || [1, 1, 1];
  const o = new Float64Array(16);
  o[0] = (1 - 2 * (y * y + z * z)) * sx; o[1] = 2 * (x * y + z * w) * sx; o[2] = 2 * (x * z - y * w) * sx;
  o[4] = 2 * (x * y - z * w) * sy; o[5] = (1 - 2 * (x * x + z * z)) * sy; o[6] = 2 * (y * z + x * w) * sy;
  o[8] = 2 * (x * z + y * w) * sz; o[9] = 2 * (y * z - x * w) * sz; o[10] = (1 - 2 * (x * x + y * y)) * sz;
  const tt = t || [0, 0, 0];
  o[12] = tt[0]; o[13] = tt[1]; o[14] = tt[2]; o[15] = 1;
  return o;
}

var IDENTITY = mat4FromTRS();

// ---------- модель у спільному форматі ----------
// Mesh: { pos: Float32Array (xyz у світових координатах), nrm: Float32Array|null,
//         uv: Float32Array|null, col: Float32Array|null (rgb 0..1), idx: Uint32Array,
//         mat: { color:[r,g,b] 0..1, tex: {w,h,data RGBA}|null, flipV: bool } }

function baseName(p) { return String(p).split("/").pop().toLowerCase(); }

var IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".tga"];
var stemOf = (n) => { const i = n.lastIndexOf("."); return i === -1 ? n : n.slice(0, i); };

// Шукаємо файл якомога терпиміше: точний шлях → без урахування регістру → лише ім'я файлу →
// те саме ім'я з іншим розширенням (MTL посилається на .tga, а в архіві .png)
function findFile(files, path) {
  path = String(path || "").replace(/\\/g, "/").replace(/^["']|["']$/g, "");
  if (files.has(path)) return files.get(path);
  const lower = path.toLowerCase();
  for (const [k, v] of files) if (k.toLowerCase() === lower) return v;
  const b = baseName(path);
  for (const [k, v] of files) if (baseName(k) === b) return v;
  const st = stemOf(b);
  if (IMAGE_EXTS.some((e) => b.endsWith(e))) {
    for (const [k, v] of files) { const kb = baseName(k); if (stemOf(kb) === st && IMAGE_EXTS.some((e) => kb.endsWith(e))) return v; }
  }
  return null;
}

function dirOf(p) { const i = p.lastIndexOf("/"); return i === -1 ? "" : p.slice(0, i + 1); }

function resolveUri(base, uri) {
  let u;
  try { u = decodeURIComponent(uri); } catch { u = uri; }
  u = u.replace(/\\/g, "/");
  if (/^[a-z]:\//i.test(u) || u.startsWith("/")) return u; // абсолютний шлях з чужого ПК — шукатимемо за ім'ям
  const parts = (dirOf(base) + u).split("/");
  const out = [];
  for (const p of parts) { if (!p || p === ".") continue; if (p === "..") out.pop(); else out.push(p); }
  return out.join("/");
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function dataUriBytes(uri) {
  const m = /^data:[^;,]*(;base64)?,(.*)$/s.exec(uri);
  if (!m) return null;
  return m[1] ? b64ToBytes(m[2]) : new TextEncoder().encode(decodeURIComponent(m[2]));
}

// ---------- текстури ----------
function looksLikeTga(bytes) {
  return bytes.length > 18 && bytes[1] <= 1 && [1, 2, 3, 9, 10, 11].includes(bytes[2]) && [8, 15, 16, 24, 32].includes(bytes[16]);
}

function decodeTga(bytes) {
  const idLen = bytes[0], cmapType = bytes[1], type = bytes[2];
  const cmapLen = bytes[5] | (bytes[6] << 8), cmapDepth = bytes[7];
  const w = bytes[12] | (bytes[13] << 8), h = bytes[14] | (bytes[15] << 8), bpp = bytes[16], desc = bytes[17];
  let off = 18 + idLen + (cmapType ? cmapLen * (cmapDepth >> 3) : 0);
  const px = bpp >> 3, rle = type >= 9, gray = type === 3 || type === 11;
  const raw = new Uint8Array(w * h * px);
  if (rle) {
    let o = 0;
    while (o < raw.length && off < bytes.length) {
      const hdr = bytes[off++], n = (hdr & 127) + 1;
      if (hdr & 128) { for (let i = 0; i < n; i++) for (let k = 0; k < px; k++) raw[o++] = bytes[off + k]; off += px; }
      else { raw.set(bytes.subarray(off, off + n * px), o); o += n * px; off += n * px; }
    }
  } else raw.set(bytes.subarray(off, off + raw.length));
  const out = new Uint8Array(w * h * 4);
  const topDown = (desc & 0x20) !== 0;
  for (let y = 0; y < h; y++) {
    const sy = topDown ? y : h - 1 - y;
    for (let x = 0; x < w; x++) {
      const i = (sy * w + x) * px, o = (y * w + x) * 4;
      if (gray) { out[o] = out[o + 1] = out[o + 2] = raw[i]; out[o + 3] = 255; }
      else if (px === 2) { const v = raw[i] | (raw[i + 1] << 8); out[o] = ((v >> 10) & 31) * 8; out[o + 1] = ((v >> 5) & 31) * 8; out[o + 2] = (v & 31) * 8; out[o + 3] = 255; }
      else { out[o] = raw[i + 2]; out[o + 1] = raw[i + 1]; out[o + 2] = raw[i]; out[o + 3] = px === 4 ? raw[i + 3] : 255; }
    }
  }
  return { w, h, data: out };
}

function imageSize(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) { // PNG
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { type: "png", w: dv.getUint32(16), h: dv.getUint32(20) };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) { // JPEG: шукаємо SOF
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const marker = bytes[i + 1];
      const len = (bytes[i + 2] << 8) | bytes[i + 3];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { type: "jpeg", h: (bytes[i + 5] << 8) | bytes[i + 6], w: (bytes[i + 7] << 8) | bytes[i + 8] };
      }
      i += 2 + len;
    }
    return { type: "jpeg", w: 0, h: 0 };
  }
  if (looksLikeTga(bytes)) return { type: "tga", w: bytes[12] | (bytes[13] << 8), h: bytes[14] | (bytes[15] << 8) };
  return null;
}

function decodePng(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 8, w = 0, h = 0, depth = 8, ctype = 6, interlace = 0, palette = null, trns = null;
  const idat = [];
  while (off < bytes.length) {
    const len = dv.getUint32(off);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = dv.getUint32(off + 8); h = dv.getUint32(off + 12);
      depth = data[8]; ctype = data[9]; interlace = data[12];
    } else if (type === "PLTE") palette = data;
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (interlace) throw new NeedBrowserError("interlaced PNG");
  let total = 0;
  for (const c of idat) total += c.length;
  const z = new Uint8Array(total);
  let p = 0;
  for (const c of idat) { z.set(c, p); p += c.length; }
  const raw = unzlibSync(z);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
  const bitsPP = channels * depth;
  const bpp = Math.max(1, bitsPP >> 3);
  const stride = (w * bitsPP + 7) >> 3;
  const cur = new Uint8Array(stride), prev = new Uint8Array(stride);
  const out = new Uint8Array(w * h * 4);
  let rp = 0;
  for (let y = 0; y < h; y++) {
    const ft = raw[rp++];
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v = raw[rp++];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[x] = v & 255;
    }
    const sample = (i) => { // i-й семпл у рядку (0..255)
      if (depth === 8) return cur[i];
      if (depth === 16) return cur[i * 2];
      const per = 8 / depth, byte = cur[Math.floor(i / per)], shift = 8 - depth * (i % per + 1);
      const v = (byte >> shift) & ((1 << depth) - 1);
      return ctype === 3 ? v : Math.round(v * 255 / ((1 << depth) - 1));
    };
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (ctype === 6) { out[o] = sample(x * 4); out[o + 1] = sample(x * 4 + 1); out[o + 2] = sample(x * 4 + 2); out[o + 3] = sample(x * 4 + 3); }
      else if (ctype === 2) { out[o] = sample(x * 3); out[o + 1] = sample(x * 3 + 1); out[o + 2] = sample(x * 3 + 2); out[o + 3] = 255; }
      else if (ctype === 0) { const g = sample(x); out[o] = out[o + 1] = out[o + 2] = g; out[o + 3] = 255; }
      else if (ctype === 4) { const g = sample(x * 2); out[o] = out[o + 1] = out[o + 2] = g; out[o + 3] = sample(x * 2 + 1); }
      else if (ctype === 3) {
        const i = sample(x);
        out[o] = palette ? palette[i * 3] : 0; out[o + 1] = palette ? palette[i * 3 + 1] : 0; out[o + 2] = palette ? palette[i * 3 + 2] : 0;
        out[o + 3] = trns && i < trns.length ? trns[i] : 255;
      }
    }
    prev.set(cur);
  }
  return { w, h, data: out };
}

function sniffFormat(bytes) {
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) return "WebP";
  if (bytes[0] === 0x44 && bytes[1] === 0x44 && bytes[2] === 0x53) return "DDS";
  if (bytes[0] === 0xab && bytes[1] === 0x4b && bytes[2] === 0x54 && bytes[3] === 0x58) return "KTX2";
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "BMP";
  return "невідомий";
}

function makeTextureLoader(warnings) {
  let budget = MAX_TOTAL_TEXTURE_PIXELS;
  const cache = new Map();
  const load = (bytes, key, name) => {
    const label = name || key;
    if (cache.has(key)) return cache.get(key);
    if (!bytes) {
      warnings.push(`текстуру «${label}» не знайдено — надішли .zip разом із файлами текстур`);
      cache.set(key, null);
      return null;
    }
    const info = imageSize(bytes);
    if (!info) {
      const fmt = sniffFormat(bytes);
      // WebP браузер покаже правильно
      if (fmt === "WebP") throw new NeedBrowserError("WebP-текстури");
      warnings.push(`текстура «${label}» у форматі ${fmt} — не підтримується, переконвертуй у PNG або JPEG`);
      cache.set(key, null);
      return null;
    }
    const px = info.w * info.h;
    if (px > MAX_TEXTURE_PIXELS || px > budget) throw new NeedBrowserError("завеликі текстури");
    budget -= px;
    let tex;
    try {
      tex = info.type === "png" ? decodePng(bytes)
        : info.type === "tga" ? decodeTga(bytes)
        : (() => { const d = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 20, maxMemoryUsageInMB: 64 }); return { w: d.width, h: d.height, data: d.data }; })();
    } catch (e) {
      if (e instanceof NeedBrowserError) throw e;
      warnings.push(`текстуру «${label}» не вдалося прочитати (${String(e?.message || e).slice(0, 80)})`);
      tex = null;
    }
    if (tex) tex.name = label;
    cache.set(key, tex);
    return tex;
  };
  // усі розкодовані текстури (для перевірки написів)
  load.all = () => [...cache.values()].filter(Boolean);
  return load;
}

// ---------- glTF / GLB ----------
var COMP = { 5120: [Int8Array, 1], 5121: [Uint8Array, 1], 5122: [Int16Array, 2], 5123: [Uint16Array, 2], 5125: [Uint32Array, 4], 5126: [Float32Array, 4] };
var NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

function parseGltf(path, bytes, files, loadTex, warnings) {
  let json, bin = null;
  if (bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46) { // "glTF"
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let off = 12;
    while (off < bytes.length) {
      const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
      const chunk = bytes.subarray(off + 8, off + 8 + len);
      if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk));
      else if (type === 0x004e4942) bin = chunk;
      off += 8 + len;
    }
  } else {
    json = JSON.parse(new TextDecoder().decode(bytes));
  }
  if (!json) throw new Error("пошкоджений glTF");
  const req = json.extensionsRequired || [];
  for (const ext of ["KHR_draco_mesh_compression", "EXT_meshopt_compression", "KHR_meshopt_compression"])
    if (req.includes(ext) || (json.extensionsUsed || []).includes(ext)) throw new NeedBrowserError(ext);

  const buffers = (json.buffers || []).map((b, i) => {
    if (b.uri == null) return i === 0 ? bin : null;
    if (b.uri.startsWith("data:")) return dataUriBytes(b.uri);
    const f = findFile(files, resolveUri(path, b.uri));
    if (!f) throw new Error("не знайдено файл буфера " + b.uri + " (поклади його в .zip разом із .gltf)");
    return f;
  });

  const viewBytes = (vi) => {
    const v = json.bufferViews[vi];
    const buf = buffers[v.buffer];
    if (!buf) throw new Error("порожній буфер");
    return { bytes: buf.subarray(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength), stride: v.byteStride || 0 };
  };

  const readAccessor = (ai) => {
    const a = json.accessors[ai];
    const n = NCOMP[a.type];
    const [Arr, size] = COMP[a.componentType];
    const out = new Float32Array(a.count * n);
    if (a.bufferView == null) return { data: out, n }; // sparse без бази — нулі
    const { bytes: vb, stride } = viewBytes(a.bufferView);
    const elem = n * size;
    const st = stride || elem;
    const base = a.byteOffset || 0;
    const dv = new DataView(vb.buffer, vb.byteOffset, vb.byteLength);
    const get = {
      5120: (o) => dv.getInt8(o), 5121: (o) => dv.getUint8(o), 5122: (o) => dv.getInt16(o, true),
      5123: (o) => dv.getUint16(o, true), 5125: (o) => dv.getUint32(o, true), 5126: (o) => dv.getFloat32(o, true)
    }[a.componentType];
    const scale = a.normalized ? { 5120: 1 / 127, 5121: 1 / 255, 5122: 1 / 32767, 5123: 1 / 65535 }[a.componentType] || 1 : 1;
    if (a.componentType === 5126 && st === elem && (vb.byteOffset + base) % 4 === 0) {
      out.set(new Float32Array(vb.buffer, vb.byteOffset + base, a.count * n));
    } else {
      for (let i = 0; i < a.count; i++) for (let k = 0; k < n; k++) {
        let v = get(base + i * st + k * size) * scale;
        if (a.normalized && v < -1) v = -1;
        out[i * n + k] = v;
      }
    }
    return { data: out, n };
  };

  const readIndices = (ai) => {
    const a = json.accessors[ai];
    const { bytes: vb } = viewBytes(a.bufferView);
    const base = (a.byteOffset || 0);
    const dv = new DataView(vb.buffer, vb.byteOffset, vb.byteLength);
    const out = new Uint32Array(a.count);
    if (a.componentType === 5125) for (let i = 0; i < a.count; i++) out[i] = dv.getUint32(base + i * 4, true);
    else if (a.componentType === 5123) for (let i = 0; i < a.count; i++) out[i] = dv.getUint16(base + i * 2, true);
    else for (let i = 0; i < a.count; i++) out[i] = dv.getUint8(base + i);
    return out;
  };

  const textures = new Map();
  const texFor = (ti) => {
    if (ti == null) return null;
    if (textures.has(ti)) return textures.get(ti);
    const t = json.textures?.[ti];
    const src = t?.source ?? t?.extensions?.KHR_texture_basisu?.source;
    const img = src != null ? json.images?.[src] : null;
    let bytes = null;
    if (img) {
      if (img.bufferView != null) bytes = viewBytes(img.bufferView).bytes;
      else if (img.uri?.startsWith("data:")) bytes = dataUriBytes(img.uri);
      else if (img.uri) bytes = findFile(files, resolveUri(path, img.uri));
    }
    const name = img?.uri && !img.uri.startsWith("data:") ? img.uri : (img?.name || t?.name || `текстура №${ti}`);
    const tex = loadTex(bytes, "gltf:" + ti, name);
    textures.set(ti, tex);
    return tex;
  };

  const materials = (json.materials || []).map((m) => {
    const pbr = m.pbrMetallicRoughness || {};
    const sg = m.extensions?.KHR_materials_pbrSpecularGlossiness;
    const f = pbr.baseColorFactor || sg?.diffuseFactor || [1, 1, 1, 1];
    let info = pbr.baseColorTexture || sg?.diffuseTexture;
    let color = [f[0], f[1], f[2]];
    if (!info && m.emissiveTexture) { info = m.emissiveTexture; color = [1, 1, 1]; } // «запечені» моделі часто кладуть колір в emissive
    const ti = info?.index;
    const tt = info?.extensions?.KHR_texture_transform || null;
    return { color, tex: texFor(ti), texIndex: ti, texCoord: tt?.texCoord ?? info?.texCoord ?? 0, transform: tt, flipV: false };
  });
  const defaultMat = { color: [0.6, 0.65, 0.69], tex: null, flipV: false };

  const meshes = [];
  let materialsUsed = new Set();
  let hidden = 0;
  const visit = (ni, parent) => {
    const node = json.nodes[ni];
    if (isColliderName(node.name) || (node.mesh != null && isColliderName(json.meshes[node.mesh].name))) {
      // рахуємо всі меші в прихованій гілці (буває спільний вузол «Colliders» з дітьми)
      const count = (i) => (json.nodes[i].mesh != null ? 1 : 0) + (json.nodes[i].children || []).reduce((a, c) => a + count(c), 0);
      hidden += Math.max(1, count(ni));
      return;
    }
    const local = node.matrix ? Float64Array.from(node.matrix) : mat4FromTRS(node.translation, node.rotation, node.scale);
    const world = mat4Mul(parent, local);
    if (node.mesh != null) {
      const nm = new Float64Array(9); // нормальна матриця (без нерівномірного масштабу — достатньо)
      nm.set([world[0], world[1], world[2], world[4], world[5], world[6], world[8], world[9], world[10]]);
      for (const prim of json.meshes[node.mesh].primitives) {
        const mode = prim.mode ?? 4;
        if (mode < 4) continue; // точки/лінії не малюємо
        if (prim.material != null && isColliderName(json.materials[prim.material]?.name)) { hidden++; continue; }
        if (prim.extensions?.KHR_draco_mesh_compression) throw new NeedBrowserError("Draco");
        const P = readAccessor(prim.attributes.POSITION).data;
        const vc = P.length / 3;
        const pos = new Float32Array(vc * 3);
        for (let i = 0; i < vc; i++) {
          const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
          pos[i * 3] = world[0] * x + world[4] * y + world[8] * z + world[12];
          pos[i * 3 + 1] = world[1] * x + world[5] * y + world[9] * z + world[13];
          pos[i * 3 + 2] = world[2] * x + world[6] * y + world[10] * z + world[14];
        }
        let nrm = null;
        if (prim.attributes.NORMAL != null) {
          const N = readAccessor(prim.attributes.NORMAL).data;
          nrm = new Float32Array(vc * 3);
          for (let i = 0; i < vc; i++) {
            const x = N[i * 3], y = N[i * 3 + 1], z = N[i * 3 + 2];
            const v = norm([nm[0] * x + nm[3] * y + nm[6] * z, nm[1] * x + nm[4] * y + nm[7] * z, nm[2] * x + nm[5] * y + nm[8] * z]);
            nrm[i * 3] = v[0]; nrm[i * 3 + 1] = v[1]; nrm[i * 3 + 2] = v[2];
          }
        }
        const mat = prim.material != null ? materials[prim.material] : defaultMat;
        const uvAttr = prim.attributes["TEXCOORD_" + (mat.texCoord || 0)];
        let uv = mat.tex && uvAttr != null ? readAccessor(uvAttr).data : null;
        if (uv && mat.transform) { // KHR_texture_transform: зсув/масштаб/поворот UV (атласи)
          const [ox, oy] = mat.transform.offset || [0, 0], [sx, sy] = mat.transform.scale || [1, 1], r = mat.transform.rotation || 0;
          const c = Math.cos(r), sn = Math.sin(r);
          for (let i = 0; i < uv.length; i += 2) {
            const u0 = uv[i] * sx, v0 = uv[i + 1] * sy;
            uv[i] = c * u0 + sn * v0 + ox; uv[i + 1] = -sn * u0 + c * v0 + oy;
          }
        }
        if (mat.tex && uvAttr == null) warnings.push("у моделі є текстура, але немає UV-розгортки — текстуру не накласти");
        let col = null;
        if (prim.attributes.COLOR_0 != null) {
          const C = readAccessor(prim.attributes.COLOR_0);
          col = new Float32Array(vc * 3);
          for (let i = 0; i < vc; i++) { col[i * 3] = C.data[i * C.n]; col[i * 3 + 1] = C.data[i * C.n + 1]; col[i * 3 + 2] = C.data[i * C.n + 2]; }
        }
        let idx = prim.indices != null ? readIndices(prim.indices) : Uint32Array.from({ length: vc }, (_, i) => i);
        if (mode === 5 || mode === 6) { // strip / fan → список трикутників
          const t = [];
          for (let i = 2; i < idx.length; i++) {
            if (mode === 5) t.push(...(i % 2 ? [idx[i - 1], idx[i - 2], idx[i]] : [idx[i - 2], idx[i - 1], idx[i]]));
            else t.push(idx[0], idx[i - 1], idx[i]);
          }
          idx = Uint32Array.from(t);
        }
        // від'ємний детермінант — модель «віддзеркалена», міняємо порядок вершин
        const det = world[0] * (world[5] * world[10] - world[6] * world[9]) - world[4] * (world[1] * world[10] - world[2] * world[9]) + world[8] * (world[1] * world[6] - world[2] * world[5]);
        if (det < 0) for (let i = 0; i < idx.length; i += 3) { const t = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = t; }
        materialsUsed.add(prim.material ?? -1);
        meshes.push({ pos, nrm, uv, col, idx, mat });
      }
    }
    for (const c of node.children || []) visit(c, world);
  };

  let roots;
  if (json.scenes?.length) roots = json.scenes[json.scene ?? 0].nodes || [];
  else {
    const child = new Set();
    for (const n of json.nodes || []) for (const c of n.children || []) child.add(c);
    roots = (json.nodes || []).map((_, i) => i).filter((i) => !child.has(i));
  }
  for (const r of roots) visit(r, IDENTITY);
  const texCount = new Set(meshes.filter((m) => m.mat.tex).map((m) => m.mat.texIndex)).size;
  return { meshes, materials: materialsUsed.size, textures: texCount, hidden };
}

// ---------- OBJ (+MTL) ----------
// аргументи опцій у map_* (щоб відрізнити їх від імені файлу)
var MTL_OPT_ARGS = { "-blendu": 1, "-blendv": 1, "-bm": 1, "-boost": 1, "-cc": 1, "-clamp": 1, "-imfchan": 1, "-mm": 2, "-o": 3, "-s": 3, "-t": 3, "-texres": 1, "-type": 1 };

function mtlMapFile(tokens) {
  let i = 0;
  while (i < tokens.length - 1 && tokens[i].startsWith("-") && MTL_OPT_ARGS[tokens[i].toLowerCase()] != null) {
    const k = tokens[i].toLowerCase();
    if (["-o", "-s", "-t"].includes(k)) { // 1–3 числа
      i++;
      let n = 0;
      while (n < 3 && i < tokens.length - 1 && tokens[i] !== "" && !isNaN(+tokens[i])) { i++; n++; }
    } else i += 1 + MTL_OPT_ARGS[k];
  }
  return tokens.slice(i).join(" ");
}

function parseMtl(text, objPath, files, loadTex) {
  const mats = {};
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim().split(/\s+/);
    const key = (t[0] || "").toLowerCase();
    if (key === "newmtl") { cur = mats[t.slice(1).join(" ")] = { color: [0.8, 0.8, 0.8], tex: null, flipV: true }; }
    else if (!cur) continue;
    else if (key === "kd") cur.color = [+t[1], +t[2], +t[3]];
    else if (key === "map_kd" || (key === "map_ka" && !cur.texName)) {
      const file = mtlMapFile(t.slice(1));
      if (!file) continue;
      cur.texName = file;
      cur.tex = loadTex(findFile(files, resolveUri(objPath, file)), "obj:" + file, file);
    }
  }
  // якщо Kd майже чорний, а текстура є — не даємо йому «з'їсти» текстуру
  for (const m of Object.values(mats)) if (m.tex && Math.max(...m.color) < 0.05) m.color = [1, 1, 1];
  return mats;
}

function parseObj(path, bytes, files, loadTex, warnings) {
  const text = new TextDecoder().decode(bytes);
  const P = [], T = [], N = [];
  const groups = new Map(); // matName → {pos,uv,nrm} масиви
  let mtl = {};
  let curMat = "";
  let curObjCollider = false;
  const hiddenNames = new Set();
  const g = () => {
    if (!groups.has(curMat)) groups.set(curMat, { pos: [], uv: [], nrm: [], hasUv: false, hasN: false });
    return groups.get(curMat);
  };
  for (const line of text.split(/\r?\n/)) {
    const c0 = line.charCodeAt(0);
    if (c0 !== 118 && c0 !== 102 && c0 !== 117 && c0 !== 109 && c0 !== 111 && c0 !== 103) continue; // v f u m o g
    const t = line.trim().split(/\s+/);
    if (t[0] === "v") P.push(+t[1], +t[2], +t[3]);
    else if (t[0] === "vt") T.push(+t[1], +(t[2] || 0));
    else if (t[0] === "vn") N.push(+t[1], +t[2], +t[3]);
    else if (t[0] === "mtllib") {
      const name = t.slice(1).join(" ");
      const f = findFile(files, resolveUri(path, name)) || findFile(files, stemOf(path) + ".mtl");
      if (f) mtl = Object.assign(mtl, parseMtl(new TextDecoder().decode(f), path, files, loadTex));
      else warnings.push(`файл матеріалів «${name}» не знайдено — надішли .zip разом із .mtl і текстурами`);
    } else if (t[0] === "usemtl") curMat = t.slice(1).join(" ");
    else if (t[0] === "o" || t[0] === "g") {
      const nm = t.slice(1).join(" ");
      if (t[0] === "o" || nm) curObjCollider = isColliderName(nm);
      if (curObjCollider) hiddenNames.add(nm);
    }
    else if (t[0] === "f") {
      if (curObjCollider || isColliderName(curMat)) { if (isColliderName(curMat)) hiddenNames.add("mtl:" + curMat); continue; }
      const vs = t.slice(1).map((s) => {
        const [a, b, c] = s.split("/");
        const fix = (v, len) => { const n = parseInt(v, 10); return n < 0 ? len + n : n - 1; };
        return [fix(a, P.length / 3), b ? fix(b, T.length / 2) : -1, c ? fix(c, N.length / 3) : -1];
      });
      const grp = g();
      for (let i = 1; i + 1 < vs.length; i++) {
        for (const v of [vs[0], vs[i], vs[i + 1]]) {
          grp.pos.push(P[v[0] * 3], P[v[0] * 3 + 1], P[v[0] * 3 + 2]);
          if (v[1] >= 0) { grp.uv.push(T[v[1] * 2], T[v[1] * 2 + 1]); grp.hasUv = true; } else grp.uv.push(0, 0);
          if (v[2] >= 0) { grp.nrm.push(N[v[2] * 3], N[v[2] * 3 + 1], N[v[2] * 3 + 2]); grp.hasN = true; } else grp.nrm.push(0, 0, 0);
        }
      }
    }
  }
  const meshes = [];
  const usedMats = new Set();
  for (const [name, grp] of groups) {
    const vc = grp.pos.length / 3;
    if (!vc) continue;
    const mat = mtl[name] || { color: [0.6, 0.65, 0.69], tex: null, flipV: true };
    if (mtl[name]) usedMats.add(name);
    if (mat.tex && !grp.hasUv) warnings.push(`матеріал «${name}» має текстуру, але в моделі немає UV-координат`);
    meshes.push({
      pos: Float32Array.from(grp.pos), nrm: grp.hasN ? Float32Array.from(grp.nrm).map((v) => v) : null,
      uv: grp.hasUv && mat.tex ? Float32Array.from(grp.uv) : null, col: null,
      idx: Uint32Array.from({ length: vc }, (_, i) => i), mat
    });
  }
  if (meshes.some((m) => m.nrm)) for (const m of meshes) if (m.nrm) normalizeArr(m.nrm);
  const texCount = new Set(meshes.filter((m) => m.mat.tex).map((m) => m.mat.texName)).size;
  return { meshes, materials: usedMats.size || 1, textures: texCount, hidden: hiddenNames.size };
}

function normalizeArr(a) {
  for (let i = 0; i < a.length; i += 3) {
    const l = Math.hypot(a[i], a[i + 1], a[i + 2]) || 1;
    a[i] /= l; a[i + 1] /= l; a[i + 2] /= l;
  }
}

// ---------- STL ----------
function parseStl(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isBinary = bytes.length >= 84 && 84 + dv.getUint32(80, true) * 50 === bytes.length;
  let pos;
  if (isBinary) {
    const n = dv.getUint32(80, true);
    pos = new Float32Array(n * 9);
    for (let i = 0; i < n; i++) {
      const o = 84 + i * 50 + 12;
      for (let k = 0; k < 9; k++) pos[i * 9 + k] = dv.getFloat32(o + k * 4, true);
    }
  } else {
    const v = [];
    const re = /vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g;
    const text = new TextDecoder().decode(bytes);
    let m;
    while ((m = re.exec(text))) v.push(+m[1], +m[2], +m[3]);
    pos = Float32Array.from(v);
  }
  const vc = pos.length / 3;
  return {
    meshes: [{ pos, nrm: null, uv: null, col: null, idx: Uint32Array.from({ length: vc }, (_, i) => i), mat: { color: [0.6, 0.65, 0.69], tex: null } }],
    materials: 1, textures: 0
  };
}

// ---------- освітлення ----------
var KEY = norm([3, 5, 4]), FILL = norm([-4, 2, -3]);
function light(nx, ny, nz) {
  const hemi = 0.5 + 0.5 * ny; // небо згори, «земля» знизу
  const amb = 0.34 + 0.3 * hemi;
  const k = Math.max(0, nx * KEY[0] + ny * KEY[1] + nz * KEY[2]);
  const f = Math.max(0, nx * FILL[0] + ny * FILL[1] + nz * FILL[2]);
  return amb + 0.62 * k + 0.22 * f;
}

// Немає нормалей — як і three.js, малюємо пласкі грані: кожен трикутник отримує власні вершини
function flatten(mesh) {
  const idx = mesh.idx, p = mesh.pos, n3 = idx.length;
  const pos = new Float32Array(n3 * 3), nrm = new Float32Array(n3 * 3);
  const uv = mesh.uv ? new Float32Array(n3 * 2) : null, col = mesh.col ? new Float32Array(n3 * 3) : null;
  for (let i = 0; i < n3; i += 3) {
    const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
    const e1x = p[b] - p[a], e1y = p[b + 1] - p[a + 1], e1z = p[b + 2] - p[a + 2];
    const e2x = p[c] - p[a], e2y = p[c + 1] - p[a + 1], e2z = p[c + 2] - p[a + 2];
    let fx = e1y * e2z - e1z * e2y, fy = e1z * e2x - e1x * e2z, fz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(fx, fy, fz) || 1; fx /= l; fy /= l; fz /= l;
    for (let k = 0; k < 3; k++) {
      const v = idx[i + k], o = (i + k) * 3;
      pos[o] = p[v * 3]; pos[o + 1] = p[v * 3 + 1]; pos[o + 2] = p[v * 3 + 2];
      nrm[o] = fx; nrm[o + 1] = fy; nrm[o + 2] = fz;
      if (uv) { uv[(i + k) * 2] = mesh.uv[v * 2]; uv[(i + k) * 2 + 1] = mesh.uv[v * 2 + 1]; }
      if (col) { col[o] = mesh.col[v * 3]; col[o + 1] = mesh.col[v * 3 + 1]; col[o + 2] = mesh.col[v * 3 + 2]; }
    }
  }
  mesh.pos = pos; mesh.nrm = nrm; mesh.uv = uv; mesh.col = col;
  mesh.idx = Uint32Array.from({ length: n3 }, (_, i) => i);
}

// інтенсивність освітлення на вершину (для лицьового і зворотного боку)
function prepareLighting(mesh) {
  if (!mesh.nrm) flatten(mesh);
  const vc = mesh.pos.length / 3;
  const n = mesh.nrm;
  const front = new Float32Array(vc), back = new Float32Array(vc);
  for (let i = 0; i < vc; i++) {
    const x = n[i * 3], y = n[i * 3 + 1], z = n[i * 3 + 2];
    front[i] = light(x, y, z);
    back[i] = light(-x, -y, -z);
  }
  mesh.lf = front; mesh.lb = back;
}

// ---------- растеризація одного ракурсу ----------
function makeView(kind, r) {
  const aspect = VW / VH;
  if (kind === "persp") {
    const fov = 40 * Math.PI / 180;
    const d = r / Math.sin(fov / 2) * 1.05;
    const eye = norm([1, 0.7, 1]).map((v) => v * d);
    return { persp: true, eye, ...basis(eye, [0, 0, 0], [0, 1, 0]), tanY: Math.tan(fov / 2), aspect };
  }
  const s = r * 1.1;
  const dir = { front: [0, 0, 1], side: [1, 0, 0], top: [0, 1, 0] }[kind];
  const up = kind === "top" ? [0, 0, -1] : [0, 1, 0];
  const eye = dir.map((v) => v * r * 4);
  return { persp: false, eye, ...basis(eye, [0, 0, 0], up), sy: s, sx: s * aspect };
}

function basis(eye, target, up) {
  const f = norm(sub(target, eye));
  const right = norm(cross(f, up));
  const u = cross(right, f);
  return { f, right, u };
}

function rasterView(meshes, view, grid) {
  const w = VW * SS, h = VH * SS;
  const color = new Uint8Array(w * h * 3);
  const depth = new Float32Array(w * h).fill(-Infinity);
  for (let i = 0; i < w * h; i++) { color[i * 3] = BG[0]; color[i * 3 + 1] = BG[1]; color[i * 3 + 2] = BG[2]; }
  const { eye, f, right, u } = view;

  const project = (x, y, z, out, o) => {
    const rx = x - eye[0], ry = y - eye[1], rz = z - eye[2];
    const xv = rx * right[0] + ry * right[1] + rz * right[2];
    const yv = rx * u[0] + ry * u[1] + rz * u[2];
    const zv = rx * f[0] + ry * f[1] + rz * f[2];
    let sx, sy, q;
    if (view.persp) {
      if (zv <= 1e-6) { out[o + 3] = NaN; return; }
      sx = xv / (zv * view.tanY * view.aspect); sy = yv / (zv * view.tanY); q = 1 / zv;
    } else { sx = xv / view.sx; sy = yv / view.sy; q = -zv; }
    out[o] = (sx * 0.5 + 0.5) * w;
    out[o + 1] = (0.5 - sy * 0.5) * h;
    out[o + 2] = q;
    out[o + 3] = view.persp ? q : 1; // множник для перспективно-коректної інтерполяції
  };

  // сітка «підлоги» лише в перспективі
  if (grid) {
    const [y0, R] = grid;
    const p = new Float64Array(8);
    const line = (ax, az, bx, bz, c) => {
      project(ax, y0, az, p, 0); project(bx, y0, bz, p, 4);
      if (Number.isNaN(p[3]) || Number.isNaN(p[7])) return;
      const steps = Math.ceil(Math.hypot(p[4] - p[0], p[5] - p[1]));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const x = Math.round(p[0] + (p[4] - p[0]) * t), y = Math.round(p[1] + (p[5] - p[1]) * t);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        // глибина: інтерполюємо 1/z лінійно в екрані
        const q = p[2] + (p[6] - p[2]) * t;
        const i = y * w + x;
        if (q < depth[i]) continue;
        depth[i] = q;
        color[i * 3] = c[0]; color[i * 3 + 1] = c[1]; color[i * 3 + 2] = c[2];
      }
    };
    const N = 20;
    for (let k = 0; k <= N; k++) {
      const t = -R + (2 * R * k) / N;
      const c = k === N / 2 ? [0x56, 0x60, 0x6a] : [0x2c, 0x34, 0x3c];
      line(t, -R, t, R, c); line(-R, t, R, t, c);
    }
    // сітка лежить «під» моделлю — модель має перекривати її
    for (let i = 0; i < w * h; i++) if (depth[i] !== -Infinity) depth[i] = -Infinity;
  }

  for (const m of meshes) {
    const vc = m.pos.length / 3;
    const scr = new Float64Array(vc * 4);
    for (let i = 0; i < vc; i++) project(m.pos[i * 3], m.pos[i * 3 + 1], m.pos[i * 3 + 2], scr, i * 4);
    const idx = m.idx, tex = m.mat.tex, uv = m.uv, col = m.col, lf = m.lf, lb = m.lb;
    const mc = m.mat.color;
    const tw = tex ? tex.w : 0, th = tex ? tex.h : 0, td = tex ? tex.data : null;
    const flipV = !!m.mat.flipV;
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      const ax = scr[a * 4], ay = scr[a * 4 + 1], bx = scr[b * 4], by = scr[b * 4 + 1], cx = scr[c * 4], cy = scr[c * 4 + 1];
      if (Number.isNaN(scr[a * 4 + 3]) || Number.isNaN(scr[b * 4 + 3]) || Number.isNaN(scr[c * 4 + 3])) continue;
      const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (area === 0 || !Number.isFinite(area)) continue;
      // у піксельних координатах вісь Y вниз, тож CCW-грань (лицьова) має від'ємну площу
      const L = area < 0 ? lf : lb;
      let minX = Math.max(0, Math.floor(Math.min(ax, bx, cx))), maxX = Math.min(w - 1, Math.ceil(Math.max(ax, bx, cx)));
      let minY = Math.max(0, Math.floor(Math.min(ay, by, cy))), maxY = Math.min(h - 1, Math.ceil(Math.max(ay, by, cy)));
      if (minX > maxX || minY > maxY) continue;
      const inv = 1 / area;
      const qa = scr[a * 4 + 2], qb = scr[b * 4 + 2], qc = scr[c * 4 + 2];
      const wa = scr[a * 4 + 3], wb = scr[b * 4 + 3], wc = scr[c * 4 + 3];
      const la = L[a] * wa, lbv = L[b] * wb, lc = L[c] * wc;
      let ua = 0, ub = 0, uc = 0, va = 0, vb = 0, vcc = 0;
      if (tex && uv) { ua = uv[a * 2] * wa; ub = uv[b * 2] * wb; uc = uv[c * 2] * wc; va = uv[a * 2 + 1] * wa; vb = uv[b * 2 + 1] * wb; vcc = uv[c * 2 + 1] * wc; }
      let ra = mc[0], ga = mc[1], ba = mc[2], rb = ra, gb = ga, bb = ba, rc = ra, gc = ga, bc = ba;
      if (col) {
        ra *= col[a * 3]; ga *= col[a * 3 + 1]; ba *= col[a * 3 + 2];
        rb = mc[0] * col[b * 3]; gb = mc[1] * col[b * 3 + 1]; bb = mc[2] * col[b * 3 + 2];
        rc = mc[0] * col[c * 3]; gc = mc[1] * col[c * 3 + 1]; bc = mc[2] * col[c * 3 + 2];
      }
      for (let y = minY; y <= maxY; y++) {
        const py = y + 0.5;
        for (let x = minX; x <= maxX; x++) {
          const px = x + 0.5;
          let w0 = ((bx - px) * (cy - py) - (by - py) * (cx - px)) * inv;
          let w1 = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) * inv;
          const w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const q = w0 * qa + w1 * qb + w2 * qc;
          const i = y * w + x;
          if (q <= depth[i]) continue;
          depth[i] = q;
          const pw = w0 * wa + w1 * wb + w2 * wc; // для перспективної корекції
          const li = (w0 * la + w1 * lbv + w2 * lc) / pw;
          let r = w0 * ra + w1 * rb + w2 * rc, g = w0 * ga + w1 * gb + w2 * gc, bl = w0 * ba + w1 * bb + w2 * bc;
          if (tex && uv) {
            let s = (w0 * ua + w1 * ub + w2 * uc) / pw, tt = (w0 * va + w1 * vb + w2 * vcc) / pw;
            s -= Math.floor(s); tt -= Math.floor(tt);
            if (flipV) tt = 1 - tt;
            const tx = Math.min(tw - 1, (s * tw) | 0), ty = Math.min(th - 1, (tt * th) | 0);
            const o = (ty * tw + tx) * 4;
            r *= td[o] / 255; g *= td[o + 1] / 255; bl *= td[o + 2] / 255;
          }
          color[i * 3] = Math.min(255, r * li * 255);
          color[i * 3 + 1] = Math.min(255, g * li * 255);
          color[i * 3 + 2] = Math.min(255, bl * li * 255);
        }
      }
    }
  }
  return color;
}

// ---------- головна функція ----------
export function softRender(path, files) {
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  const bytes = files.get(path);
  if (!bytes) throw new Error("файл не знайдено: " + path);
  const warnings = [];
  const loadTex = makeTextureLoader(warnings);
  const model = ext === ".glb" || ext === ".gltf" ? parseGltf(path, bytes, files, loadTex, warnings)
    : ext === ".obj" ? parseObj(path, bytes, files, loadTex, warnings)
    : ext === ".stl" ? parseStl(bytes)
    : null;
  if (!model) throw new Error("непідтримуваний формат " + ext);
  const meshes = model.meshes.filter((m) => m.idx.length >= 3);
  if (!meshes.length) throw new Error(model.hidden ? "у файлі лише колайдери — видимої геометрії немає" : "у файлі немає геометрії (mesh)");
  if (model.hidden) warnings.unshift(`приховано колайдерів: ${model.hidden} (COL_/collider — як у грі)`);

  let tris = 0, verts = 0;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const m of meshes) {
    tris += m.idx.length / 3;
    verts += m.pos.length / 3;
    for (let i = 0; i < m.pos.length; i += 3) for (let k = 0; k < 3; k++) {
      const v = m.pos[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }
  if (tris > MAX_TRIANGLES) throw new NeedBrowserError("забагато трикутників");
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const center = [(max[0] + min[0]) / 2, (max[1] + min[1]) / 2, (max[2] + min[2]) / 2];
  for (const m of meshes) {
    for (let i = 0; i < m.pos.length; i += 3) { m.pos[i] -= center[0]; m.pos[i + 1] -= center[1]; m.pos[i + 2] -= center[2]; }
    prepareLighting(m);
  }
  const r = Math.max(Math.hypot(size[0], size[1], size[2]) / 2, 1e-6);

  // 4 ракурси → одна картинка W×H (з даунсемплом SS×SS)
  const out = new Uint8Array(W * H * 4);
  const views = [["persp", 0, 0], ["front", VW, 0], ["side", 0, VH], ["top", VW, VH]];
  for (const [kind, ox, oy] of views) {
    const buf = rasterView(meshes, makeView(kind, r), kind === "persp" ? [-size[1] / 2, r * 2] : null);
    const bw = VW * SS;
    for (let y = 0; y < VH; y++) for (let x = 0; x < VW; x++) {
      let rr = 0, gg = 0, bb = 0;
      for (let dy = 0; dy < SS; dy++) for (let dx = 0; dx < SS; dx++) {
        const i = ((y * SS + dy) * bw + x * SS + dx) * 3;
        rr += buf[i]; gg += buf[i + 1]; bb += buf[i + 2];
      }
      const o = ((oy + y) * W + ox + x) * 4, n = SS * SS;
      out[o] = rr / n; out[o + 1] = gg / n; out[o + 2] = bb / n; out[o + 3] = 255;
    }
  }
  // розділювачі між ракурсами
  for (let y = 0; y < H; y++) for (const x of [VW - 1, VW]) { const o = (y * W + x) * 4; out[o] = SEP[0]; out[o + 1] = SEP[1]; out[o + 2] = SEP[2]; }
  for (const y of [VH - 1, VH]) for (let x = 0; x < W; x++) { const o = (y * W + x) * 4; out[o] = SEP[0]; out[o + 1] = SEP[1]; out[o + 2] = SEP[2]; }

  const jpg = jpeg.encode({ data: out, width: W, height: H }, 88).data;
  return {
    jpeg: new Uint8Array(jpg.buffer, jpg.byteOffset, jpg.byteLength),
    info: { tris: Math.round(tris), verts, meshes: meshes.length, materials: model.materials, textures: model.textures, size, bounds: { min, max } },
    texImages: loadTex.all(),
    warnings: [...new Set(warnings)]
  };
}
