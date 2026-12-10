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
// скільки браузерна сесія лишається «теплою» після рендеру (макс. 10 хв)
var KEEP_ALIVE_MS = 10 * 60 * 1000;
// після відповіді Telegram у воркера є ~30 с; лишаємо запас
var TIME_BUDGET_MS = 24000;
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

function normalizePath(p) {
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

export function viewerHtml(modelPath, mtlPath) {
  const ext = extensionOf(modelPath);
  const url = VIRTUAL_HOST + modelPath.split("/").map(encodeURIComponent).join("/");
  const mtlUrl = mtlPath ? VIRTUAL_HOST + mtlPath.split("/").map(encodeURIComponent).join("/") : null;
  const cdn = `https://cdn.jsdelivr.net/npm/three@${THREE_VERSION}`;
  return `<!doctype html><html><head><meta charset="utf-8">
<style>
  html,body{margin:0;background:#151c23;font:600 15px system-ui,sans-serif;color:#cfd8df}
  .lbl{position:absolute;padding:4px 8px;background:rgba(0,0,0,.45);border-radius:6px}
</style></head><body>
<div class="lbl" style="left:8px;top:8px">Перспектива</div>
<div class="lbl" style="left:${WIDTH / 2 + 8}px;top:8px">Спереду</div>
<div class="lbl" style="left:8px;top:${HEIGHT / 2 + 8}px">Збоку</div>
<div class="lbl" style="left:${WIDTH / 2 + 8}px;top:${HEIGHT / 2 + 8}px">Згори</div>
<script type="importmap">{ "imports": { "three": "${cdn}/build/three.module.js", "three/addons/": "${cdn}/examples/jsm/" } }</script>
<script type="module">
  window.__RENDER_DONE__ = false;
  window.__RENDER_FAILED__ = null;
  window.__RENDER_INFO__ = null;
  const fail = (e) => { window.__RENDER_FAILED__ = String((e && (e.message || e.type)) || e); };
  window.addEventListener("error", (e) => fail(e.message || e));
  window.addEventListener("unhandledrejection", (e) => fail(e.reason));
  setTimeout(() => { if (!window.__RENDER_DONE__ && !window.__RENDER_FAILED__) fail("timeout"); }, 18000);
  try {
    // модулі вантажимо паралельно, а не по черзі
    const [THREE, { GLTFLoader }, { OBJLoader }, { MTLLoader }, { STLLoader }] = await Promise.all([
      import("three"),
      import("three/addons/loaders/GLTFLoader.js"),
      import("three/addons/loaders/OBJLoader.js"),
      import("three/addons/loaders/MTLLoader.js"),
      import("three/addons/loaders/STLLoader.js")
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

    const MODEL_URL = ${JSON.stringify(url)};
    const MTL_URL = ${JSON.stringify(mtlUrl)};
    const defaultMat = () => new THREE.MeshStandardMaterial({ color: 0x9aa7b0, metalness: 0.1, roughness: 0.75 });

    const object = await new Promise((resolve, reject) => {
      const ext = ${JSON.stringify(ext)};
      if (ext === ".glb" || ext === ".gltf") {
        new GLTFLoader().load(MODEL_URL, (g) => resolve(g.scene), undefined, reject);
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

    window.__RENDER_INFO__ = {
      tris: Math.round(tris), verts, meshes, materials: mats.size, textures: texs.size,
      size: [size.x, size.y, size.z]
    };
    window.__RENDER_DONE__ = true;
  } catch (e) {
    fail(e);
  }
</script></body></html>`;
}

async function renderOne(browser, files, modelPath, deadline) {
  const page = await browser.newPage();
  let mtlPath = null;
  if (extensionOf(modelPath) === ".obj") {
    const stem = modelPath.slice(0, -4).toLowerCase();
    mtlPath = [...files.keys()].find((k) => k.toLowerCase() === stem + ".mtl")
      || [...files.keys()].find((k) => extensionOf(k) === ".mtl") || null;
  }
  const viewerUrl = VIRTUAL_HOST + "__viewer__.html";
  const html = viewerHtml(modelPath, mtlPath);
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
    const info = await page.evaluate(() => window.__RENDER_INFO__);
    // JPEG стискається і відправляється в Telegram помітно швидше за PNG
    const png = await page.screenshot({ type: "jpeg", quality: 88 });
    return { png, info };
  } finally {
    await page.close().catch(() => {});
  }
}

function fmtNum(n) {
  return Number(n).toLocaleString("uk-UA");
}

function fmtSize(v) {
  const f = (x) => (Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 1 ? x.toFixed(2) : x.toPrecision(2));
  return v.map(f).join(" × ");
}

export function captionFor(path, info) {
  if (!info) return `🧊 ${path}`;
  return `🧊 ${path}\n` +
    `△ Трикутників: ${fmtNum(info.tris)} · Вершин: ${fmtNum(info.verts)}\n` +
    `▦ Мешів: ${info.meshes} · Матеріалів: ${info.materials} · Текстур: ${info.textures}\n` +
    `📐 Розмір (X × Y × Z): ${fmtSize(info.size)} од.`;
}

// Підключаємося до вже запущеної («теплої») браузерної сесії, якщо вона є —
// це економить кілька секунд на запуску браузера. Інакше запускаємо нову з keep_alive.
export async function acquireBrowser(env) {
  try {
    const active = await puppeteer.sessions(env.BROWSER);
    for (const sess of active) {
      if (sess.connectionId) continue; // зайнята іншим запитом
      try {
        return await puppeteer.connect(env.BROWSER, sess.sessionId);
      } catch {}
    }
  } catch {}
  return puppeteer.launch(env.BROWSER, { keep_alive: KEEP_ALIVE_MS });
}

// Відпускаємо браузер, але НЕ закриваємо — наступний файл відрендериться швидше
export async function releaseBrowser(browser) {
  try { await browser.disconnect(); } catch { try { await browser.close(); } catch {} }
}

// onResult(path, {png, info} | {error}) викликається для кожної моделі
export async function renderUpload(browserPromise, files, models, onResult) {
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
        try { res = await renderOne(browser, files, path, deadline); }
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
