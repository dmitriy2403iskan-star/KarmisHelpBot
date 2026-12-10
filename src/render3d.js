// Рендер 3D-моделей через Cloudflare Browser Rendering.
//
// Як це працює:
//  1) файл (.glb/.gltf/.obj/.stl або .zip з ними) завантажується з Telegram;
//  2) усі файли (включно з текстурами, .bin, .mtl із зіпа) віддаються браузеру
//     з віртуальної адреси https://model.local/... через перехоплення запитів —
//     тому .gltf з окремими .bin/текстурами та .obj з .mtl теж працюють;
//  3) three.js малює модель з 4 ракурсів в одну картинку, бот надсилає її у відповідь
//     разом зі статистикою (трикутники, вершини, розміри, матеріали).

import puppeteer from "@cloudflare/puppeteer";
import { unzipSync } from "fflate";

export var MODEL_EXTENSIONS = [".glb", ".gltf", ".obj", ".stl"];
// Bot API дозволяє ботам завантажувати файли лише до 20 МБ
export var MAX_TELEGRAM_FILE_BYTES = 20 * 1024 * 1024;
var MAX_MODELS_PER_UPLOAD = 6;
// скільки моделей рендеримо одночасно (окремі вкладки одного браузера)
var PARALLEL_RENDERS = 3;
// скільки браузерна сесія лишається «теплою» після рендеру.
// Браузер — лише запасний варіант, тож довго тримати сесію немає сенсу.
var KEEP_ALIVE_MS = 60 * 1000;
// загальний бюджет часу на рендер усіх моделей одного файлу
var TIME_BUDGET_MS = 40000;

export function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error(label + ": таймаут " + Math.round(ms / 1000) + " с")), ms); })
  ]).finally(() => clearTimeout(t));
}
var VIRTUAL_HOST = "https://model.local/";
var THREE_VERSION = "0.160.0";
var WIDTH = 1200, HEIGHT = 900;

var MIME = {
  ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".bin": "application/octet-stream",
  ".obj": "text/plain", ".mtl": "text/plain", ".stl": "model/stl",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".ktx2": "image/ktx2", ".tga": "image/x-tga", ".bmp": "image/bmp"
};

export function extensionOf(name) {
  const base = String(name || "").split("/").pop();
  const idx = base.lastIndexOf(".");
  return idx === -1 ? "" : base.slice(idx).toLowerCase();
}

export function isModelFile(name) {
  return MODEL_EXTENSIONS.includes(extensionOf(name));
}

export function isRenderableUpload(name) {
  return extensionOf(name) === ".zip" || isModelFile(name);
}

export function normalizePath(p) {
  const out = [];
  for (const part of String(p).replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop(); else out.push(part);
  }
  return out.join("/");
}

// Повертає { files: Map<path, Uint8Array>, models: [path] }
export function collectFiles(fileName, bytes) {
  const files = new Map();
  if (extensionOf(fileName) === ".zip") {
    const unzipped = unzipSync(bytes, {
      filter: (f) => !f.name.startsWith("__MACOSX/") && !f.name.split("/").pop().startsWith("._") && !f.name.endsWith("/")
    });
    for (const [name, data] of Object.entries(unzipped)) files.set(normalizePath(name), data);
  } else {
    files.set(normalizePath(fileName), bytes);
  }
  // .glb/.gltf/.stl/.obj — моделі; .gltf, на який посилаються інші, все одно рендеримо окремо
  const models = [...files.keys()].filter(isModelFile).sort();
  return { files, models };
}

export function viewerHtml(modelPath, mtlPath, opts = {}) {
  const ext = extensionOf(modelPath);
  const url = VIRTUAL_HOST + modelPath.split("/").map(encodeURIComponent).join("/");
  const mtlUrl = mtlPath ? VIRTUAL_HOST + mtlPath.split("/").map(encodeURIComponent).join("/") : null;
  const cdn = `https://cdn.jsdelivr.net/npm/three@${THREE_VERSION}`;
  return `<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;background:#151c23}</style></head><body>
<script type="importmap">{ "imports": { "three": "${cdn}/build/three.module.js", "three/addons/": "${cdn}/examples/jsm/" } }</script>
<script type="module">
  window.__RENDER_DONE__ = false;
  window.__RENDER_FAILED__ = null;
  window.__RENDER_INFO__ = null;
  window.__SENT__ = false;
  window.__SEND_ERR__ = null;
  window.__JPEG__ = null;
  window.__DIRECT_DL__ = false;
  const DIRECT_URL = ${JSON.stringify(opts.directUrl || null)};
  const SEND = ${JSON.stringify(opts.send || null)};
  const captionFor = ${captionFor.toString()};
  const fail = (e) => { window.__RENDER_FAILED__ = String((e && (e.message || e.type)) || e); };
  window.addEventListener("error", (e) => fail(e.message || e));
  window.addEventListener("unhandledrejection", (e) => fail(e.reason));
  setTimeout(() => { if (!window.__RENDER_DONE__ && !window.__RENDER_FAILED__) fail("timeout"); }, 18000);
  try {
    // модулі вантажимо паралельно, а не по черзі
    const [THREE, { GLTFLoader }, { OBJLoader }, { MTLLoader }, { STLLoader }, { DRACOLoader }, { MeshoptDecoder }] = await Promise.all([
      import("three"),
      import("three/addons/loaders/GLTFLoader.js"),
      import("three/addons/loaders/OBJLoader.js"),
      import("three/addons/loaders/MTLLoader.js"),
      import("three/addons/loaders/STLLoader.js"),
      import("three/addons/loaders/DRACOLoader.js"),
      import("three/addons/libs/meshopt_decoder.module.js")
    ]);

    const W = ${WIDTH}, H = ${HEIGHT};
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    renderer.setSize(W, H);
    renderer.setScissorTest(true);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.style.cssText = "position:absolute;left:0;top:0;z-index:-1";
    document.body.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.add(new THREE.HemisphereLight(0xffffff, 0x3a4048, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 2.0); key.position.set(3, 5, 4); scene.add(key);
    const fill = new THREE.DirectionalLight(0xffffff, 0.8); fill.position.set(-4, 2, -3); scene.add(fill);

    let MODEL_URL = ${JSON.stringify(url)};
    // Браузер сам качає модель із Telegram — без проганяння файлу через воркер.
    // Якщо не вийде (мережа/CORS) — модель віддасть воркер через віртуальну адресу.
    if (DIRECT_URL) {
      try {
        const r = await fetch(DIRECT_URL, { signal: AbortSignal.timeout(10000) });
        if (!r.ok) throw new Error("HTTP " + r.status);
        MODEL_URL = URL.createObjectURL(await r.blob());
        window.__DIRECT_DL__ = true;
      } catch (e) {}
    }
    const MTL_URL = ${JSON.stringify(mtlUrl)};
    const defaultMat = () => new THREE.MeshStandardMaterial({ color: 0x9aa7b0, metalness: 0.1, roughness: 0.75 });

    const object = await new Promise((resolve, reject) => {
      const ext = ${JSON.stringify(ext)};
      if (ext === ".glb" || ext === ".gltf") {
        // Draco та Meshopt — стиснуті моделі, які не вміє програмний рендер у воркері
        const draco = new DRACOLoader().setDecoderPath("${cdn}/examples/jsm/libs/draco/gltf/");
        new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder)
          .load(MODEL_URL, (g) => resolve(g.scene), undefined, reject);
      } else if (ext === ".obj") {
        const loadObj = (materials) => {
          const l = new OBJLoader();
          if (materials) { materials.preload(); l.setMaterials(materials); }
          l.load(MODEL_URL, resolve, undefined, reject);
        };
        if (MTL_URL) new MTLLoader().load(MTL_URL, loadObj, undefined, () => loadObj(null));
        else loadObj(null);
      } else if (ext === ".stl") {
        new STLLoader().load(MODEL_URL, (geo) => { geo.computeVertexNormals(); resolve(new THREE.Mesh(geo, defaultMat())); }, undefined, reject);
      } else reject(new Error("unsupported " + ext));
    });

    // колайдери (COL_…, матеріал collider) ховаємо, як у грі
    const COLL = /^(col|ucx|ubx|ucp|usp|ume)[_.\-]|(^|[_.\-\s])(collider|collision|colliders)([_.\-\s\d]|$)/i;
    const toRemove = [];
    object.traverse((o) => {
      const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
      if (COLL.test(o.name || "") || (o.isMesh && mats.length && mats.every((m) => COLL.test(m.name || "")))) toRemove.push(o);
    });
    for (const o of toRemove) o.removeFromParent();

    let tris = 0, verts = 0, meshes = 0;
    const mats = new Set(), texs = new Set();
    object.traverse((o) => {
      if (!o.isMesh) return;
      meshes++;
      const g = o.geometry;
      const vc = g.attributes.position ? g.attributes.position.count : 0;
      verts += vc;
      tris += g.index ? g.index.count / 3 : vc / 3;
      const list = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of list) {
        if (!m) continue;
        mats.add(m);
        for (const k of ["map", "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "aoMap"]) if (m[k]) texs.add(m[k]);
      }
      if (!o.material || (${JSON.stringify(ext)} === ".obj" && !MTL_URL)) o.material = defaultMat();
    });
    if (!meshes) throw new Error("у файлі немає геометрії (mesh)");
    scene.add(object);

    const box = new THREE.Box3().setFromObject(object);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    object.position.sub(center);
    const r = Math.max(size.length() / 2, 1e-6);

    const grid = new THREE.GridHelper(r * 4, 20, 0x56606a, 0x2c343c);
    grid.position.y = -size.y / 2;
    scene.add(grid);

    const persp = new THREE.PerspectiveCamera(40, (W / 2) / (H / 2), r / 100, r * 100);
    const d = r / Math.sin(THREE.MathUtils.degToRad(20)) * 1.05;
    persp.position.set(1, 0.7, 1).normalize().multiplyScalar(d);
    persp.lookAt(0, 0, 0);

    const aspect = (W / 2) / (H / 2);
    const ortho = (pos, up) => {
      const s = r * 1.1;
      const c = new THREE.OrthographicCamera(-s * aspect, s * aspect, s, -s, r / 100, r * 100);
      c.position.copy(pos).multiplyScalar(r * 4);
      if (up) c.up.copy(up);
      c.lookAt(0, 0, 0);
      return c;
    };
    const views = [
      [persp, 0, H / 2],
      [ortho(new THREE.Vector3(0, 0, 1)), W / 2, H / 2],
      [ortho(new THREE.Vector3(1, 0, 0)), 0, 0],
      [ortho(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, -1)), W / 2, 0]
    ];
    renderer.setClearColor(0x1b2630, 1);
    for (const [cam, x, y] of views) {
      grid.visible = cam === persp;
      renderer.setViewport(x, y, W / 2, H / 2);
      renderer.setScissor(x, y, W / 2, H / 2);
      renderer.render(scene, cam);
    }
    // тонкі розділювачі між ракурсами
    renderer.setClearColor(0x0d1217, 1);
    renderer.setScissor(W / 2 - 1, 0, 2, H); renderer.clear();
    renderer.setScissor(0, H / 2 - 1, W, 2); renderer.clear();

    const info = {
      tris: Math.round(tris), verts, meshes, materials: mats.size, textures: texs.size,
      size: [size.x, size.y, size.z]
    };
    window.__RENDER_INFO__ = info;

    // Збираємо JPEG прямо в браузері (з підписами ракурсів) — без скріншота сторінки
    const out = document.createElement("canvas");
    out.width = W; out.height = H;
    const c2 = out.getContext("2d");
    c2.drawImage(renderer.domElement, 0, 0);
    c2.font = "600 15px system-ui, sans-serif";
    c2.textBaseline = "middle";
    for (const [t, x, y] of [["Перспектива", 8, 8], ["Спереду", W / 2 + 8, 8], ["Збоку", 8, H / 2 + 8], ["Згори", W / 2 + 8, H / 2 + 8]]) {
      const w = c2.measureText(t).width + 16;
      c2.fillStyle = "rgba(0,0,0,.45)";
      c2.beginPath(); c2.roundRect(x, y, w, 26, 6); c2.fill();
      c2.fillStyle = "#cfd8df";
      c2.fillText(t, x + 8, y + 13);
    }
    const blob = await new Promise((res) => out.toBlob(res, "image/jpeg", 0.88));

    // Браузер сам відправляє картинку в Telegram; якщо не вийде — віддає її воркеру
    // Шлемо з браузера лише якщо Telegram точно віддає браузеру відповіді (CORS),
    // інакше фото могло б піти, а ми б цього не побачили — і воркер надіслав би дубль.
    let canSend = false;
    if (SEND) {
      if (window.__DIRECT_DL__) canSend = true;
      else {
        try { const pr = await fetch(SEND.probe, { signal: AbortSignal.timeout(4000) }); canSend = (await pr.json()).ok === true; } catch (e) {}
      }
    }
    if (SEND && canSend) {
      try {
        const fd = new FormData();
        fd.set("chat_id", String(SEND.chat_id));
        if (SEND.thread_id) fd.set("message_thread_id", String(SEND.thread_id));
        if (SEND.reply_to) { fd.set("reply_to_message_id", String(SEND.reply_to)); fd.set("allow_sending_without_reply", "true"); }
        fd.set("caption", captionFor(SEND.name, info).slice(0, 1000));
        fd.set("photo", blob, "model.jpg");
        const r = await fetch(SEND.url, { method: "POST", body: fd, signal: AbortSignal.timeout(15000) });
        const j = await r.json();
        if (j.ok) window.__SENT__ = true; else window.__SEND_ERR__ = j.description || "error";
      } catch (e) { window.__SEND_ERR__ = String(e && e.message || e); }
    }
    if (!window.__SENT__) {
      const buf = new Uint8Array(await blob.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      window.__JPEG__ = btoa(bin);
    }
    window.__RENDER_DONE__ = true;
  } catch (e) {
    fail(e);
  }
</script></body></html>`;
}

async function renderOne(browser, files, modelPath, deadline, opts = {}) {
  const page = await withTimeout(browser.newPage(), 8000, "нова вкладка");
  let mtlPath = null;
  if (extensionOf(modelPath) === ".obj") {
    const stem = modelPath.slice(0, -4).toLowerCase();
    mtlPath = [...files.keys()].find((k) => k.toLowerCase() === stem + ".mtl")
      || [...files.keys()].find((k) => extensionOf(k) === ".mtl") || null;
  }
  const viewerUrl = VIRTUAL_HOST + "__viewer__.html";
  const send = opts.send ? Object.assign({}, opts.send, { name: modelPath }) : null;
  const html = viewerHtml(modelPath, mtlPath, { directUrl: opts.directUrl, send });
  try {
    await page.setViewport({ width: WIDTH, height: HEIGHT });
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const u = req.url();
      if (!u.startsWith(VIRTUAL_HOST)) return req.continue();
      if (u === viewerUrl) return req.respond({ status: 200, contentType: "text/html; charset=utf-8", body: html });
      let path;
      try { path = normalizePath(decodeURIComponent(new URL(u).pathname)); } catch { path = ""; }
      let data = files.get(path);
      if (!data && path === modelPath && opts.lazy) {
        // запасний шлях: браузер не зміг сам завантажити файл — качає воркер
        return opts.lazy().then(
          (bytes) => { files.set(path, bytes); return req.respond({ status: 200, contentType: MIME[extensionOf(path)] || "application/octet-stream", body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) }); },
          () => req.respond({ status: 502, contentType: "text/plain", body: "download failed" })
        );
      }
      if (!data) {
        // запасний варіант: шукаємо файл за назвою (часто в .gltf/.mtl неправильні шляхи до текстур)
        const base = path.split("/").pop().toLowerCase();
        for (const [k, v] of files) if (k.split("/").pop().toLowerCase() === base) { data = v; break; }
      }
      if (!data) return req.respond({ status: 404, contentType: "text/plain", body: "not found" });
      req.respond({
        status: 200,
        contentType: MIME[extensionOf(path)] || "application/octet-stream",
        body: Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      });
    });

    // сторінка відкривається з тієї ж віртуальної адреси, що й файли моделі — без CORS-проблем
    await page.goto(viewerUrl, { waitUntil: "domcontentloaded", timeout: 15000 });
    const left = Math.max(3000, deadline - Date.now());
    await page.waitForFunction("window.__RENDER_DONE__ === true || window.__RENDER_FAILED__ !== null", { timeout: Math.min(left, 20000) });
    const failed = await page.evaluate(() => window.__RENDER_FAILED__);
    if (failed) throw new Error(failed);
    const r = await page.evaluate(() => ({
      info: window.__RENDER_INFO__, sent: window.__SENT__, sendErr: window.__SEND_ERR__,
      jpeg: window.__JPEG__, direct: window.__DIRECT_DL__
    }));
    let png = null;
    if (!r.sent && r.jpeg) {
      const bin = atob(r.jpeg);
      png = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) png[i] = bin.charCodeAt(i);
    }
    return { png, info: r.info, sent: r.sent, sendErr: r.sendErr, direct: r.direct };
  } finally {
    await page.close().catch(() => {});
  }
}

// Самодостатня функція: її текст вставляється й у сторінку браузера
export function captionFor(path, info) {
  if (!info) return "🧊 " + path;
  const num = (n) => Number(n).toLocaleString("uk-UA");
  const f = (x) => (Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 1 ? x.toFixed(2) : x.toPrecision(2));
  return "🧊 " + path + "\n" +
    "△ Трикутників: " + num(info.tris) + " · Вершин: " + num(info.verts) + "\n" +
    "▦ Мешів: " + info.meshes + " · Матеріалів: " + info.materials + " · Текстур: " + info.textures + "\n" +
    "📐 Розмір (X × Y × Z): " + info.size.map(f).join(" × ") + " од.";
}

// Підключаємося до вже запущеної («теплої») браузерної сесії, якщо вона є —
// це економить кілька секунд на запуску браузера. Інакше запускаємо нову з keep_alive.
export async function acquireBrowser(env) {
  try {
    const active = await withTimeout(puppeteer.sessions(env.BROWSER), 4000, "список сесій");
    for (const sess of active) {
      if (sess.connectionId) continue; // зайнята іншим запитом
      try {
        return await withTimeout(puppeteer.connect(env.BROWSER, sess.sessionId), 5000, "підключення до браузера");
      } catch {}
    }
  } catch {}
  return withTimeout(puppeteer.launch(env.BROWSER, { keep_alive: KEEP_ALIVE_MS }), 25000, "запуск браузера");
}

// Стан браузерного сервісу Cloudflare для команди /status
export async function browserStats(env) {
  const out = { limits: null, active: null, usedTodayMs: null, sessionsToday: null, error: null };
  const errs = [];
  await Promise.all([
    withTimeout(puppeteer.limits(env.BROWSER), 5000, "limits").then((l) => { out.limits = l; }, (e) => errs.push(e.message)),
    withTimeout(puppeteer.sessions(env.BROWSER), 5000, "sessions").then((a) => { out.active = a; }, (e) => errs.push(e.message)),
    withTimeout(puppeteer.history(env.BROWSER), 5000, "history").then((h) => {
      const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
      const from = dayStart.getTime();
      let ms = 0, n = 0;
      for (const sess of h || []) {
        const start = Math.max(Number(sess.startTime) || 0, from);
        const end = Number(sess.endTime) || Date.now();
        if (end > start) { ms += end - start; n++; }
      }
      out.usedTodayMs = ms; out.sessionsToday = n;
    }, (e) => errs.push(e.message))
  ]);
  // активні сесії теж «їдять» час
  if (out.active && out.usedTodayMs != null) {
    const from = new Date().setUTCHours(0, 0, 0, 0);
    for (const sess of out.active) out.usedTodayMs += Date.now() - Math.max(Number(sess.startTime) || Date.now(), from);
  }
  if (errs.length) out.error = errs.join("; ");
  return out;
}

// Відпускаємо браузер, але НЕ закриваємо — наступний файл відрендериться швидше
export async function releaseBrowser(browser) {
  try { await browser.disconnect(); } catch { try { await browser.close(); } catch {} }
}

// onResult(path, {png, info} | {error}) викликається для кожної моделі
export async function renderUpload(browserPromise, files, models, onResult, opts = {}) {
  const deadline = Date.now() + TIME_BUDGET_MS;
  const list = models.slice(0, MAX_MODELS_PER_UPLOAD);
  const skipped = models.slice(MAX_MODELS_PER_UPLOAD);
  const browser = await browserPromise;
  const notDone = [];
  try {
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const path = list[next++];
        if (Date.now() > deadline - 4000) { notDone.push(path); continue; }
        let res;
        try { res = await renderOne(browser, files, path, deadline, opts); }
        catch (e) { res = { error: String(e?.message || e) }; }
        await onResult(path, res);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_RENDERS, list.length) }, worker));
  } finally {
    await releaseBrowser(browser);
  }
  return { skipped: skipped.concat(notDone) };
}
