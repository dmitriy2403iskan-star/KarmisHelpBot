// Перевірка 3D-моделі на придатність для гри No Longer Watching (Unity 2022.3 + glTFast).
// Спершу — точні перевірки за вимогами проєкту (без AI), потім AI коротко формулює висновок.
//
// Вимоги: .glb, назва NLW_<Назва>.glb, масштаб у метрах, Y-up, трансформи запечені,
// pivot знизу по центру, без віддзеркалення, стиснуті текстури, без російського тексту.

import jpeg from "jpeg-js";

const CHECK_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const VISION_MODEL = "@cf/google/gemma-4-26b-a4b-it";
const VISION_FALLBACK = "@cf/meta/llama-3.2-11b-vision-instruct";
const MAX_TEX_SCAN = 6;      // скільки текстур на модель перевіряти на написи
const SCAN_SIDE = 1024;      // до якого розміру зменшувати текстуру перед AI

function readGltfJson(bytes) {
  if (bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = dv.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + len)));
    let bin = null;
    const off = 20 + len;
    if (off + 8 <= bytes.length && dv.getUint32(off + 4, true) === 0x004e4942) bin = bytes.subarray(off + 8, off + 8 + dv.getUint32(off, true));
    return { json, bin };
  }
  return { json: JSON.parse(new TextDecoder().decode(bytes)), bin: null };
}

// Розмір картинки з заголовка PNG/JPEG
function imageSize(b) {
  if (!b || b.length < 24) return null;
  if (b[0] === 0x89 && b[1] === 0x50) {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { w: dv.getUint32(16), h: dv.getUint32(20), type: "png" };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const mk = b[i + 1];
      const len = (b[i + 2] << 8) | b[i + 3];
      if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc)
        return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8], type: "jpeg" };
      i += 2 + len;
    }
    return { type: "jpeg" };
  }
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) return { type: "webp" };
  return null;
}

const near = (a, b, eps = 1e-4) => Math.abs(a - b) <= eps;
const RU_LETTERS = /[ыэъё]/i; // літери, яких немає в українській

function fmt(n) {
  return n >= 10 ? n.toFixed(1) : n >= 1 ? n.toFixed(2) : n.toFixed(3);
}

// path — шлях моделі в архіві, files — Map шлях→байти, info — дані рендеру (може бути null)
export function checkModel(path, files, info) {
  const name = String(path).split(/[\\/]/).pop();
  const ext = (name.match(/\.[^.]+$/) || [""])[0].toLowerCase();
  const bytes = files.get(path);
  const items = []; // { level: "ok"|"warn"|"bad"|"info", text }
  const add = (level, text) => items.push({ level, text });

  // Формат і назва
  if (ext === ".glb") add("ok", "формат .glb");
  else add("warn", `формат ${ext} — у проєкт потрібен .glb (glTFast)`);
  if (/^NLW_[A-Za-z0-9][A-Za-z0-9_]*\.glb$/.test(name)) add("ok", "назва за правилом NLW_…");
  else add("warn", `назва «${name}» — має бути NLW_<Назва>.glb (латиницею, без пробілів)`);
  if (bytes && bytes.length > 15 * 1024 * 1024) add("warn", `файл важкий: ${(bytes.length / 1048576).toFixed(1)} МБ`);

  // Розмір і pivot (за даними рендеру, у метрах)
  if (info?.bounds) {
    const { min, max } = info.bounds;
    const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    const big = Math.max(...size);
    if (big > 120) add("bad", `розмір ${size.map(fmt).join(" × ")} — схоже на сантиметри замість метрів (зменш у 100 разів)`);
    else if (big > 40) add("warn", `розмір ${size.map(fmt).join(" × ")} м — дуже великий, перевір масштаб (метри?)`);
    else if (big < 0.01) add("bad", `розмір ${size.map(fmt).join(" × ")} — замалий, схоже на неправильні одиниці`);
    else add("ok", `масштаб ${size.map(fmt).join(" × ")} м`);
    const h = Math.max(size[1], 1e-6);
    const cx = (max[0] + min[0]) / 2, cz = (max[2] + min[2]) / 2;
    const bottomOk = Math.abs(min[1]) <= Math.max(0.01, h * 0.02);
    const centerOk = Math.abs(cx) <= Math.max(0.02, size[0] * 0.1) && Math.abs(cz) <= Math.max(0.02, size[2] * 0.1);
    if (bottomOk && centerOk) add("ok", "pivot знизу по центру");
    else if (big > 8) add("info", `велика модель / локація — pivot не знизу по центру (низ Y=${fmt(min[1])}, центр X=${fmt(cx)}, Z=${fmt(cz)}); для частини рівня це нормально, для пропа — виправ`);
    else add("warn", `pivot не знизу по центру (низ на Y=${fmt(min[1])}, центр X=${fmt(cx)}, Z=${fmt(cz)}) — модель «висітиме» або зсунеться в сцені`);
    if (size[1] < big * 0.08 && size[2] > size[1] * 8 && big > 0.3) add("warn", "модель дуже пласка по висоті — перевір, чи не лежить на боці (Y-up)");
  }

  // Трикутники
  if (info?.tris) {
    if (info.tris > 300000) add("bad", `трикутників ${info.tris.toLocaleString("uk-UA")} — забагато для гри, потрібна оптимізація`);
    else if (info.tris > 100000) add("warn", `трикутників ${info.tris.toLocaleString("uk-UA")} — важкувато для пропа`);
    else add("ok", `трикутників ${info.tris.toLocaleString("uk-UA")}`);
  }

  // glTF: трансформи, віддзеркалення, текстури, стиснення, назви
  if ((ext === ".glb" || ext === ".gltf") && bytes) {
    let g = null;
    try { g = readGltfJson(bytes); } catch { add("warn", "не вдалося прочитати структуру glTF"); }
    if (g) {
      const { json, bin } = g;
      const nodes = json.nodes || [];
      const scene = (json.scenes || [])[json.scene || 0] || { nodes: nodes.map((_, i) => i) };
      const roots = scene.nodes || [];
      let notBaked = 0, mirrored = 0, zUp = 0;
      for (const i of roots) {
        const n = nodes[i] || {};
        const s = n.scale || [1, 1, 1], r = n.rotation || [0, 0, 0, 1];
        if (!near(s[0], 1, 1e-3) || !near(s[1], 1, 1e-3) || !near(s[2], 1, 1e-3)) notBaked++;
        if (!near(r[3], 1, 1e-3) && !near(r[3], -1, 1e-3)) {
          notBaked++;
          if (near(Math.abs(r[0]), Math.SQRT1_2, 1e-2) && near(Math.abs(r[3]), Math.SQRT1_2, 1e-2)) zUp++;
        }
        if (n.matrix) notBaked++;
      }
      for (const n of nodes) {
        const s = n.scale || [1, 1, 1];
        if (s[0] * s[1] * s[2] < 0) mirrored++;
      }
      if (zUp) add("warn", "на корені поворот 90° по X — схоже на Z-up; застосуй поворот (Apply Rotation)");
      if (notBaked) add("warn", `трансформи не запечені (${notBaked}) — у Blender: Ctrl+A → All Transforms`);
      else add("ok", "трансформи запечені");
      if (mirrored) add("bad", `віддзеркалені об'єкти (від'ємний масштаб): ${mirrored} — у грі можуть бути навиворіт, застосуй масштаб`);

      const exts = json.extensionsUsed || [];
      if (exts.includes("KHR_draco_mesh_compression")) add("warn", "Draco-стиснення — у Unity потрібен окремий пакет, краще експортувати без нього");
      if (exts.includes("EXT_meshopt_compression")) add("warn", "Meshopt-стиснення — краще експортувати без нього");
      if (exts.includes("KHR_texture_basisu") || exts.includes("EXT_texture_webp")) add("warn", "текстури KTX2/WebP — краще JPEG/PNG");

      // текстури
      const images = json.images || [];
      let heavy = 0, total = 0, huge = 0, pngNormals = 0;
      for (const img of images) {
        let b = null;
        if (img.bufferView != null && bin) {
          const bv = json.bufferViews?.[img.bufferView];
          if (bv) b = bin.subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength);
        } else if (img.uri && !img.uri.startsWith("data:")) {
          const dir = String(path).includes("/") ? String(path).replace(/[^/]*$/, "") : "";
          b = files.get(dir + decodeURIComponent(img.uri)) || null;
        }
        if (!b) continue;
        total += b.length;
        const sz = imageSize(b);
        if (sz?.type === "png" && b.length > 2 * 1024 * 1024) heavy++;
        if (sz?.w && Math.max(sz.w, sz.h) > 2048) huge++;
      }
      for (const mat of json.materials || []) {
        const ni = mat.normalTexture?.index;
        const src = ni != null ? json.textures?.[ni]?.source : null;
        if (src != null && /png/i.test(images[src]?.mimeType || images[src]?.uri || "")) pngNormals++;
      }
      if (images.length) {
        const mb = (total / 1048576).toFixed(1);
        if (heavy || total > 20 * 1048576) add("warn", `текстури важкі (${mb} МБ, важких PNG: ${heavy}) — стисни, JPEG замість PNG`);
        else add("ok", `текстури ${images.length} шт., ${mb} МБ`);
        if (huge) add("warn", `текстур більше 2048 px: ${huge} — для пропа зазвичай досить 2K`);
        if (pngNormals && total > 8 * 1048576) add("info", "карти нормалей у PNG — за брифом краще JPEG");
      }

      // колайдери і назви
      const allNames = [...nodes.map((n) => n.name || ""), ...(json.materials || []).map((m) => m.name || ""), ...(json.meshes || []).map((m) => m.name || "")];
      const cols = nodes.filter((n) => /^COL_/i.test(n.name || "")).length;
      if (cols) add("info", `колайдерів COL_: ${cols} — стануть BoxCollider`);
      const ru = allNames.filter((s) => RU_LETTERS.test(s));
      if (ru.length) add("warn", `схоже на російські назви: ${ru.slice(0, 3).join(", ")} — лише укр. або англ.`);
      if ((json.animations || []).length) add("info", `анімацій: ${json.animations.length}`);
    }
  }

  const bad = items.filter((i) => i.level === "bad").length;
  const warn = items.filter((i) => i.level === "warn").length;
  const verdict = bad ? "bad" : warn ? "warn" : "ok";
  return { name, items, verdict };
}

const ICON = { ok: "✅", warn: "⚠️", bad: "❌", info: "ℹ️" };

export function formatCheck(res, advice = "") {
  const head = res.verdict === "ok" ? "✅ Готова для гри" : res.verdict === "warn" ? "⚠️ Можна в гру, але краще виправити" : "❌ Поки не для гри — треба виправити";
  const problems = res.items.filter((i) => i.level === "bad" || i.level === "warn");
  const infos = res.items.filter((i) => i.level === "info");
  const oks = res.items.filter((i) => i.level === "ok").map((i) => i.text);
  const lines = [`🔍 Перевірка для гри — ${res.name}`, head];
  for (const p of problems) lines.push(`${ICON[p.level]} ${p.text}`);
  for (const p of infos) lines.push(`${ICON.info} ${p.text}`);
  if (oks.length) lines.push(`✅ ${oks.join(" · ")}`);
  if (advice) lines.push("", "🤖 " + advice);
  return lines.join("\n");
}

// Коротка порада від AI на основі перевірок (1–2 речення). Без AI — порожньо.
export async function aiAdvice(env, res) {
  if (!env.AI || res.verdict === "ok") return "";
  const facts = res.items.map((i) => `${i.level}: ${i.text}`).join("\n");
  try {
    const out = await Promise.race([
      env.AI.run(CHECK_MODEL, {
        messages: [
          { role: "system", content: "Ты технический художник игры No Longer Watching (Unity 2022.3, glTFast, модели .glb в метрах, Y-up, pivot снизу по центру). По результатам автоматической проверки 3D-модели дай моделлеру 1–2 коротких предложения на украинском: что исправить в первую очередь и как (например, в Blender). Без приветствий, без списков, без Markdown. Не повторяй все пункты, не выдумывай проблем, которых нет в данных." },
          { role: "user", content: `Модель: ${res.name}\nПроверки:\n${facts}` }
        ],
        max_tokens: 160,
        temperature: 0.2
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 12000))
    ]);
    return String(out?.response ?? out?.choices?.[0]?.message?.content ?? "").replace(/\*\*/g, "").trim().slice(0, 500);
  } catch (e) {
    console.error("model check AI failed", e);
    return "";
  }
}

// ===== Написи на текстурах (AI-зір) =====

// Зменшити RGBA-текстуру до side px по довшій стороні (усереднення) і закодувати в JPEG
function textureToJpeg(tex, side = SCAN_SIDE) {
  const k = Math.max(1, Math.ceil(Math.max(tex.w, tex.h) / side));
  const w = Math.max(1, Math.floor(tex.w / k)), h = Math.max(1, Math.floor(tex.h / k));
  const out = new Uint8Array(w * h * 4);
  let sum = 0, sum2 = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) {
      const sx = x * k + dx, sy = y * k + dy;
      if (sx >= tex.w || sy >= tex.h) continue;
      const i = (sy * tex.w + sx) * 4;
      r += tex.data[i]; g += tex.data[i + 1]; b += tex.data[i + 2]; n++;
    }
    const o = (y * w + x) * 4;
    out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
    const l = (r + g + b) / (3 * n);
    sum += l; sum2 += l * l;
  }
  const px = w * h, mean = sum / px;
  const std = Math.sqrt(Math.max(0, sum2 / px - mean * mean));
  const enc = jpeg.encode({ data: out, width: w, height: h }, 85).data;
  return { bytes: new Uint8Array(enc.buffer, enc.byteOffset, enc.byteLength), std };
}

function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const OCR_PROMPT = "Это текстура 3D-модели для игры. Найди на ней любой читаемый текст: надписи, буквы, слова, логотипы, вывески, этикетки, цифры с буквами. " +
  "Перепиши текст точно, как написано, ничего не переводя и не придумывая. Если текста нет — так и скажи. " +
  "Ответь ТОЛЬКО JSON: {\"text\": \"найденный текст или пустая строка\", \"lang\": \"uk|en|ru|other|none\"}. " +
  "uk — украинский, en — английский, ru — русский. Русский отличается буквами ы, э, ъ, ё; украинский — і, ї, є, ґ.";

async function ocrOne(env, dataUri) {
  const tries = [
    () => env.AI.run(VISION_MODEL, {
      messages: [{ role: "user", content: [{ type: "text", text: OCR_PROMPT }, { type: "image_url", image_url: { url: dataUri } }] }],
      max_tokens: 200, temperature: 0, chat_template_kwargs: { enable_thinking: false }
    }),
    () => env.AI.run(VISION_FALLBACK, { messages: [{ role: "user", content: OCR_PROMPT }], image: dataUri, max_tokens: 200, temperature: 0 })
  ];
  for (const t of tries) {
    try {
      const res = await Promise.race([t(), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 20000))]);
      const raw = String(res?.response ?? res?.choices?.[0]?.message?.content ?? res?.description ?? "");
      const j = /\{[\s\S]*\}/.exec(raw);
      if (j) { try { return JSON.parse(j[0]); } catch {} }
      if (raw) return { text: "", lang: "none" };
    } catch (e) {
      console.error("ocr failed", e);
    }
  }
  return null;
}

function langOf(text, hint) {
  if (/[ыэъё]/i.test(text)) return "ru";
  if (/[іїєґ]/i.test(text)) return "uk";
  if (/[а-я]/i.test(text)) return hint === "uk" ? "uk" : hint === "ru" ? "ru" : "cyr";
  if (/[a-z]/i.test(text)) return "en";
  return hint || "other";
}

// textures — розкодовані текстури з рендеру ({w,h,data,name}). Повертає пункти перевірки.
export async function scanTextureText(env, textures) {
  if (!env.AI || !textures?.length) return [];
  // пріоритет: вивіски/наліпки/постери і витягнуті текстури; тайлові (плитка, метал…) — в кінці
  const score = (t) => {
    const n = (t.name || "").toLowerCase();
    const ar = Math.max(t.w, t.h) / Math.min(t.w, t.h);
    let sc = 0;
    if (/sign|label|text|logo|poster|decal|banner|board|plate|sticker|book|paper|screen|box|pack|вывес|вивіс|напис|табл|етикет|этикет/.test(n)) sc += 100;
    if (ar >= 1.8) sc += 40;
    if (/tile|plaster|concrete|brick|wood|ground|grass|metal|paint|rust|dirt|asphalt|floor|wall|detail|noise|fabric|leather/.test(n)) sc -= 50;
    return sc + Math.min(20, (t.w * t.h) / 65536);
  };
  const pick = [...textures]
    .filter((t) => Math.min(t.w, t.h) >= 64 && Math.max(t.w, t.h) >= 128 && !/norm|nrm|_n\.|rough|_orm|occlu|_ao|height|disp|mask/i.test(t.name || ""))
    .sort((a, b) => score(b) - score(a));
  const jobs = [];
  for (const t of pick) {
    if (jobs.length >= MAX_TEX_SCAN) break;
    const { bytes, std } = textureToJpeg(t);
    if (std < 6) continue; // однотонна текстура — написів там нема
    jobs.push({ name: t.name, uri: "data:image/jpeg;base64," + toBase64(bytes) });
  }
  if (!jobs.length) return [];
  const results = await Promise.all(jobs.map((j) => ocrOne(env, j.uri)));
  const items = [];
  const found = [];
  let checked = 0;
  results.forEach((r, i) => {
    if (!r) return;
    checked++;
    const text = String(r.text || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!text || r.lang === "none") return;
    found.push({ tex: jobs[i].name, text, lang: langOf(text, r.lang) });
  });
  for (const f of found) {
    if (f.lang === "ru") items.push({ level: "bad", text: `російський напис на текстурі «${f.tex}»: «${f.text}» — прибрати або замінити на укр./англ.` });
    else if (f.lang === "uk" || f.lang === "en") items.push({ level: "info", text: `напис на текстурі «${f.tex}»: «${f.text}» (${f.lang === "uk" ? "укр." : "англ."}) — ок` });
    else if (f.lang === "cyr") items.push({ level: "warn", text: `кирилиця на текстурі «${f.tex}»: «${f.text}» — перевір, чи це не російська` });
    else items.push({ level: "warn", text: `напис на текстурі «${f.tex}»: «${f.text}» — мова не укр./англ., перевір` });
  }
  if (checked && !found.length) items.push({ level: "ok", text: `написів на текстурах не знайдено (перевірено ${checked})` });
  return items;
}

// Перерахувати вердикт після додавання пунктів
export function finalizeCheck(res, extra = []) {
  res.items.push(...extra);
  const bad = res.items.some((i) => i.level === "bad");
  const warn = res.items.some((i) => i.level === "warn");
  res.verdict = bad ? "bad" : warn ? "warn" : "ok";
  return res;
}
