// Перевірка 3D-моделі на придатність для гри No Longer Watching (Unity 2022.3 + glTFast).
// Спершу — точні перевірки за вимогами проєкту (без AI), потім AI коротко формулює висновок.
//
// Вимоги: .glb, назва NLW_<Назва>.glb, масштаб у метрах, Y-up, трансформи запечені,
// pivot знизу по центру, без віддзеркалення, стиснуті текстури, без російського тексту.

const CHECK_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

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
