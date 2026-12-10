// karmishelpbot — support-бот + промо + адмін-інструменти + рендер 3D-моделей
// у ОДНІЙ дозволеній групі.
//
// НОВЕ В ЦІЙ ВЕРСІЇ: будь-який документ (файл), надісланий у дозволену групу,
// розпаковується (якщо це .zip) або обробляється напряму (.glb/.gltf/.obj/.stl),
// кожна знайдена 3D-модель рендериться через Cloudflare Browser Rendering
// і надсилається фото-відповіддю на те саме повідомлення.
//
// ВИМОГИ ДЛЯ ДЕПЛОЮ (не працює через Quick Edit у дашборді!):
//   - залежності: @cloudflare/puppeteer, fflate (див. package.json)
//   - біндинг Browser Rendering (див. wrangler.toml, [browser])
//   - деплой лише через `wrangler deploy` (CLI / Claude Code / Cowork)

import puppeteer from "@cloudflare/puppeteer";
import { unzipSync } from "fflate";

var CONFIG = {
  welcome: "Привіт! 👋 Це офіційний бот No Longer Watching.\n\nГра ще в розробці, релізу поки не було. Обери потрібний розділ нижче.",
  choose: "Спочатку обери, з якого питання хочеш звернутися до команди 👇",
  write: "✍️ Напиши повідомлення одним або кількома повідомленнями.\n\nПовідомлення буде передане команді No Longer Watching.",
  banned: "Вибач, зв'язок із командою недоступний для цього акаунта.",
  faq: [
    { key: "idea", q: "💡 Запропонувати ідею", a: "Маєш ідею для механіки, сюжету, інтерфейсу, атмосфери або іншої частини No Longer Watching?\n\nНапиши її своїми словами — команда перегляне пропозицію." },
    { key: "contact", q: "👥 Зв'язатися з командою", a: "Напиши своє повідомлення — воно буде передане команді No Longer Watching." }
  ],
  adminHelp: "🎮 No Longer Watching — чат команди.\n\n" +
    "• Відповідай через Reply на звернення — відповідь піде користувачу.\n" +
    "• /ban у Reply — заблокувати користувача.\n" +
    "• /unban у Reply — розблокувати.\n\n" +
    "Промо:\n" +
    "• /promolink — єдине посилання на промокоди (для поста в канал).\n" +
    "• /promopost @канал [текст] — бот сам опублікує пост із кнопкою в канал (бот має бути адміном каналу).\n" +
    "• /promostats — хто і коли отримав код.\n" +
    "• /resetpromo — обнулити лічильник і почати роздачу заново.\n" +
    "• /setpromocodes КОД1, КОД2, КОД3 — змінити коди без передеплою.\n\n" +
    "Загальне:\n" +
    "• /stats — користувачі, бани, прогрес промо.\n" +
    "• /broadcast текст — розіслати всім, хто писав боту.\n" +
    "• /allusers — список усіх, хто писав боту."
};

var JOIN_URL = "https://tally.so/r/WJ5pXL";
var ADMIN_CHAT_ID = "8587108876";
var TTL = 60 * 60 * 24 * 30;

var PROMO_DEFAULT_CODES = ["#NLW", "#Maksym", "#Dokota"];

// ===== Рендер 3D-моделей: дозволена група =====
var MODEL_GROUP_ID = "-1005618086920";
var MODEL_EXTENSIONS = [".glb", ".gltf", ".obj", ".stl"];
var MAX_MODEL_FILE_BYTES = 40 * 1024 * 1024; // 40 MB на один файл моделі
var MAX_MODELS_PER_UPLOAD = 8; // запобіжник від величезних зіпів

var api = (env, method, body) =>
  fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }).then((r) => r.json()).catch((e) => ({ ok: false, description: String(e) }));

var say = (env, chat_id, text, extra) =>
  api(env, "sendMessage", Object.assign({ chat_id, text }, extra || {}));

async function sendPhotoBuffer(env, chatId, replyToMessageId, bytes, caption) {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  if (replyToMessageId) form.set("reply_to_message_id", String(replyToMessageId));
  if (caption) form.set("caption", caption.slice(0, 1000));
  form.set("photo", new Blob([bytes], { type: "image/png" }), "model.png");
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, {
    method: "POST",
    body: form
  });
  return response.json();
}

var menu = () => ({
  reply_markup: {
    inline_keyboard: [
      ...CONFIG.faq.map((f, i) => [{ text: f.q, callback_data: "faq:" + i }]),
      [{ text: "🧑‍🎨 Вступити до команди", url: JOIN_URL }],
      [{ text: "✍️ Написати команді", callback_data: "write" }]
    ]
  }
});

var keyboard = () => ({
  reply_markup: {
    keyboard: [
      [{ text: "💡 Запропонувати ідею" }, { text: "👥 Зв'язатися з командою" }],
      [{ text: "🧑‍🎨 Вступити до команди" }],
      [{ text: "✍️ Написати команді" }]
    ],
    resize_keyboard: true,
    is_persistent: true
  }
});

async function handle(update, env) {
  if (update.callback_query) return onCallback(update.callback_query, env);
  const m = update.message;
  if (!m || !m.chat) return;

  // Групу з рендером 3D обробляємо окремо, незалежно від типу чату
  if (String(m.chat.id) === MODEL_GROUP_ID) {
    const handled = await maybeHandleModelUpload(m, env);
    if (handled) return;
    // якщо в цій групі немає файлу моделі — ігноруємо решту (не плутаємо з support-потоком)
    return;
  }

  // Промо-посилання перевіряємо ДО маршрутизації в адмінку —
  // так власник теж може отримати свій промокод по ?start=promo
  if (isPromoStart(m.text)) {
    return handlePromoStart(m, env);
  }

  if (String(m.chat.id) === ADMIN_CHAT_ID) {
    if (m.reply_to_message) return onAdmin(m, env);
    return onAdminTop(m, env);
  }
  if (m.chat.type !== "private") return;
  return onUser(m, env);
}

// ===== 3D-рендер =====

function extensionOf(name) {
  const idx = String(name || "").lastIndexOf(".");
  return idx === -1 ? "" : String(name).slice(idx).toLowerCase();
}

function isModelFile(name) {
  return MODEL_EXTENSIONS.includes(extensionOf(name));
}

function dataUrlFor(ext, bytes) {
  const mime = { ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".obj": "text/plain", ".stl": "model/stl" }[ext] || "application/octet-stream";
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

function viewerHtml(ext, dataUrl) {
  const loaderScript = {
    ".glb": `
      const loader = new GLTFLoader();
      loader.load(MODEL_URL, (gltf) => onLoaded(gltf.scene));`,
    ".gltf": `
      const loader = new GLTFLoader();
      loader.load(MODEL_URL, (gltf) => onLoaded(gltf.scene));`,
    ".obj": `
      const loader = new OBJLoader();
      loader.load(MODEL_URL, (obj) => onLoaded(obj));`,
    ".stl": `
      const loader = new STLLoader();
      loader.load(MODEL_URL, (geometry) => {
        const material = new THREE.MeshStandardMaterial({ color: 0x9aa7b0, metalness: 0.1, roughness: 0.8 });
        onLoaded(new THREE.Mesh(geometry, material));
      });`
  }[ext];

  return `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
<script type="importmap">
  { "imports": { "three": "https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js" } }
</script>
<script type="module">
  import * as THREE from "three";
  import { GLTFLoader } from "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/loaders/GLTFLoader.js";
  import { OBJLoader } from "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/loaders/OBJLoader.js";
  import { STLLoader } from "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/loaders/STLLoader.js";
  window.__RENDER_DONE__ = false;
  window.__RENDER_FAILED__ = null;
  const MODEL_URL = ${JSON.stringify(dataUrl)};
  const WIDTH = 900, HEIGHT = 700;
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setSize(WIDTH, HEIGHT);
  renderer.setClearColor(0x1b2630, 1);
  document.body.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, WIDTH / HEIGHT, 0.01, 10000);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 1.2));
  const dir = new THREE.DirectionalLight(0xffffff, 1.0);
  dir.position.set(3, 5, 4);
  scene.add(dir);

  function onLoaded(object) {
    try {
      scene.add(object);
      const box = new THREE.Box3().setFromObject(object);
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const maxDim = Math.max(size.x, size.y, size.z) || 1;
      object.position.sub(center);
      const dist = maxDim * 1.8;
      camera.position.set(dist, dist * 0.7, dist);
      camera.lookAt(0, 0, 0);
      renderer.render(scene, camera);
      window.__RENDER_DONE__ = true;
    } catch (e) {
      window.__RENDER_FAILED__ = String(e && e.message || e);
    }
  }

  try {
    ${loaderScript}
  } catch (e) {
    window.__RENDER_FAILED__ = String(e && e.message || e);
  }
  setTimeout(() => { if (!window.__RENDER_DONE__ && !window.__RENDER_FAILED__) window.__RENDER_FAILED__ = "timeout"; }, 15000);
</script>
</body></html>`;
}

async function renderModelToPng(browser, ext, bytes) {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 900, height: 700 });
    const dataUrl = dataUrlFor(ext, bytes);
    await page.setContent(viewerHtml(ext, dataUrl), { waitUntil: "load" });
    await page.waitForFunction(
      "window.__RENDER_DONE__ === true || window.__RENDER_FAILED__ !== null",
      { timeout: 20000 }
    );
    const failed = await page.evaluate(() => window.__RENDER_FAILED__);
    if (failed) throw new Error("Render failed: " + failed);
    const screenshot = await page.screenshot({ type: "png" });
    return screenshot;
  } finally {
    await page.close();
  }
}

function collectModelEntries(fileName, bytes) {
  const ext = extensionOf(fileName);
  if (ext === ".zip") {
    const unzipped = unzipSync(bytes);
    const entries = [];
    for (const [name, data] of Object.entries(unzipped)) {
      if (isModelFile(name)) entries.push({ name, bytes: data });
      if (entries.length >= MAX_MODELS_PER_UPLOAD) break;
    }
    return entries;
  }
  if (isModelFile(fileName)) return [{ name: fileName, bytes }];
  return [];
}

async function maybeHandleModelUpload(m, env) {
  const doc = m.document;
  if (!doc) return false;

  const fileName = doc.file_name || "file";
  const isZip = extensionOf(fileName) === ".zip";
  if (!isZip && !isModelFile(fileName)) return false; // не наш файл — не чіпаємо

  if ((doc.file_size || 0) > MAX_MODEL_FILE_BYTES) {
    await say(env, m.chat.id, "⚠️ Файл завеликий для рендеру (ліміт ~40 МБ).", { reply_to_message_id: m.message_id });
    return true;
  }

  const fileInfo = await api(env, "getFile", { file_id: doc.file_id });
  if (!fileInfo.ok || !fileInfo.result?.file_path) {
    await say(env, m.chat.id, "⚠️ Не вдалося отримати файл із Telegram.", { reply_to_message_id: m.message_id });
    return true;
  }

  const download = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${fileInfo.result.file_path}`);
  if (!download.ok) {
    await say(env, m.chat.id, "⚠️ Не вдалося завантажити файл.", { reply_to_message_id: m.message_id });
    return true;
  }
  const bytes = new Uint8Array(await download.arrayBuffer());

  let entries;
  try {
    entries = collectModelEntries(fileName, bytes);
  } catch (e) {
    await say(env, m.chat.id, "⚠️ Не вдалося розпакувати архів: " + String(e?.message || e), { reply_to_message_id: m.message_id });
    return true;
  }

  if (!entries.length) {
    await say(env, m.chat.id, "У файлі не знайдено 3D-моделей (.glb, .gltf, .obj, .stl).", { reply_to_message_id: m.message_id });
    return true;
  }

  if (!env.BROWSER) {
    await say(env, m.chat.id, "⚠️ Browser Rendering не підключено в цьому воркері — рендер недоступний.", { reply_to_message_id: m.message_id });
    return true;
  }

  const browser = await puppeteer.launch(env.BROWSER);
  try {
    for (const entry of entries) {
      const ext = extensionOf(entry.name);
      try {
        const png = await renderModelToPng(browser, ext, entry.bytes);
        await sendPhotoBuffer(env, m.chat.id, m.message_id, png, `🧊 ${entry.name}`);
      } catch (e) {
        await say(env, m.chat.id, `⚠️ Не вдалося відрендерити ${entry.name}: ${String(e?.message || e)}`, { reply_to_message_id: m.message_id });
      }
    }
  } finally {
    await browser.close();
  }
  return true;
}

// ===== Промо-код =====
// Схема: одне спільне посилання https://t.me/<бот>?start=promo публікується в канал.
// Кожен, хто натискає, відкриває бота → Telegram надсилає "/start promo" →
// бот видає цьому користувачу ОКРЕМИЙ код зі списку. Один користувач = один код.
// Коли всі коди (ліміт = кількість кодів, зараз 3) роздані — бот повідомляє, що їх більше немає.
var PROMO_PAYLOAD = "promo";

// Коди можна розділяти комою, крапкою з комою, пробілом або новим рядком
function splitCodes(text) {
  return [...new Set(String(text || "").split(/[\s,;]+/).map((c) => c.trim()).filter(Boolean))];
}

async function getPromoCodes(env) {
  const raw = await env.SUPPORT_KV.get("promo:codes");
  if (raw) {
    try {
      const codes = JSON.parse(raw);
      // підтримка старих записів, де всі коди потрапили в один рядок через пробіл/новий рядок
      const flat = Array.isArray(codes) ? splitCodes(codes.join(",")) : [];
      if (flat.length) return flat;
    } catch {}
  }
  return PROMO_DEFAULT_CODES;
}

async function getPromoState(env) {
  const raw = await env.SUPPORT_KV.get("promo:state");
  let state;
  try { state = raw ? JSON.parse(raw) : null; } catch { state = null; }
  if (!state || !Array.isArray(state.claimedBy)) state = { given: 0, claimedBy: [] };
  state.given = state.claimedBy.length;
  return state;
}

async function getBotUsername(env) {
  if (env.BOT_USERNAME) return String(env.BOT_USERNAME).replace(/^@/, "");
  const cached = await env.SUPPORT_KV.get("bot:username");
  if (cached) return cached;
  const me = await api(env, "getMe", {});
  const username = me?.ok ? me.result?.username : null;
  if (username) await env.SUPPORT_KV.put("bot:username", username, { expirationTtl: TTL });
  return username || null;
}

async function getPromoLink(env) {
  const username = await getBotUsername(env);
  return username ? `https://t.me/${username}?start=${PROMO_PAYLOAD}` : null;
}

function isPromoStart(text) {
  return /^\/start(@\w+)?\s+promo(\s|$)/i.test(String(text || "").trim());
}

function formatUser(from) {
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ") || "—";
  const username = from.username ? "@" + from.username : "(без username)";
  return `ID: ${from.id}\nІм'я: ${name}\nUsername: ${username}`;
}

var sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Видача коду. KV не має транзакцій, тому:
//  1) код, вже виданий користувачу, зберігається ще й окремим ключем promo:user:<id>
//     (повторне натискання завжди повертає ТОЙ САМИЙ код);
//  2) після запису стан перечитується — якщо хтось одночасно забрав той самий код,
//     пробуємо ще раз з наступним вільним кодом.
async function claimPromo(env, from) {
  const uid = String(from.id);
  const existing = await env.SUPPORT_KV.get("promo:user:" + uid);
  if (existing) return { status: "existing", code: existing };

  const codes = await getPromoCodes(env);
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = await getPromoState(env);
    const mine = state.claimedBy.find((u) => String(u.id) === uid);
    if (mine) {
      const code = mine.code ?? codes[state.claimedBy.indexOf(mine)];
      if (code) await env.SUPPORT_KV.put("promo:user:" + uid, code);
      return { status: "existing", code };
    }

    const used = new Set(state.claimedBy.map((u, i) => u.code ?? codes[i]));
    const free = codes.filter((c) => !used.has(c));
    if (!free.length) return { status: "exhausted", total: codes.length };

    const code = free[0];
    state.claimedBy.push({
      id: from.id,
      code,
      name: [from.first_name, from.last_name].filter(Boolean).join(" ") || null,
      username: from.username || null,
      at: Date.now()
    });
    state.given = state.claimedBy.length;
    await env.SUPPORT_KV.put("promo:state", JSON.stringify(state));

    await sleep(150 + Math.floor(Math.random() * 250));
    const check = await getPromoState(env);
    const holders = check.claimedBy.filter((u) => u.code === code);
    if (holders.length && String(holders[0].id) === uid) {
      await env.SUPPORT_KV.put("promo:user:" + uid, code);
      return { status: "new", code, given: check.claimedBy.length, total: codes.length };
    }
    // конфлікт — хтось інший встиг першим, пробуємо знову
  }
  return { status: "error" };
}

async function handlePromoStart(m, env) {
  const chatId = m.chat.id;
  if (m.chat.type !== "private" || !m.from) return;
  if (await env.SUPPORT_KV.get("ban:" + m.from.id)) return say(env, chatId, CONFIG.banned);
  await addUserIfNew(env, m.from.id, m.from);

  const res = await claimPromo(env, m.from);

  if (res.status === "existing") {
    return say(env, chatId, `🎟 Ти вже отримав свій промокод:\n\n${res.code}\n\nОдин користувач — один код.`);
  }

  if (res.status === "exhausted") {
    await say(env, chatId, "😔 На жаль, усі промокоди вже розібрали.");
    await say(env, ADMIN_CHAT_ID, `🚫 Спроба після вичерпання ліміту (${res.total}/${res.total})\n\n${formatUser(m.from)}`);
    return;
  }

  if (res.status !== "new") {
    return say(env, chatId, "⚠️ Не вдалося видати промокод. Спробуй ще раз через хвилину.");
  }

  await say(env, chatId, `🎉 Твій особистий промокод:\n\n${res.code}\n\nЗбережи його — цей код закріплений за тобою.`);
  await say(env, ADMIN_CHAT_ID, `✅ Видано промокод ${res.given}/${res.total}: ${res.code}\n\n${formatUser(m.from)}`);
}

function promoButton(link) {
  return { reply_markup: { inline_keyboard: [[{ text: "🎁 Отримати промокод", url: link }]] } };
}

// ===== Користувачі (для статистики і розсилки) =====
async function getUsersList(env) {
  const raw = await env.SUPPORT_KV.get("users:all");
  return raw ? JSON.parse(raw) : {};
}

async function addUserIfNew(env, uid, from) {
  const users = await getUsersList(env);
  if (!users[uid]) {
    const name = [from.first_name, from.last_name].filter(Boolean).join(" ") || "—";
    users[uid] = { name, username: from.username || null, first_seen: Date.now() };
    await env.SUPPORT_KV.put("users:all", JSON.stringify(users));
  }
}

async function onCallback(q, env) {
  await api(env, "answerCallbackQuery", { callback_query_id: q.id });
  const chat = q.message?.chat?.id;
  if (!chat) return;
  if (q.data === "write") {
    await env.SUPPORT_KV.put("mode:" + chat, "contact", { expirationTtl: TTL });
    return say(env, chat, CONFIG.write, keyboard());
  }
  const match = /^faq:(\d+)$/.exec(q.data || "");
  const item = match && CONFIG.faq[Number(match[1])];
  if (!item) return;
  await env.SUPPORT_KV.put("mode:" + chat, item.key, { expirationTtl: TTL });
  return say(env, chat, item.a + "\n\nНе знайшов відповіді? Просто напиши суди.", keyboard());
}

async function onUser(m, env) {
  const uid = m.from.id;
  await addUserIfNew(env, uid, m.from);

  if (await env.SUPPORT_KV.get("ban:" + uid))
    return say(env, m.chat.id, CONFIG.banned);

  if (m.text && /^\/(start|help|faq)(@\w+)?(\s|$)/i.test(m.text)) {
    await env.SUPPORT_KV.delete("mode:" + uid);
    return say(env, m.chat.id, CONFIG.welcome, menu());
  }

  const text = (m.text || "").trim();
  const keyboardModes = {
    "💡 Запропонувати ідею": "idea",
    "👥 Зв'язатися з командою": "contact",
    "✍️ Написати команді": "contact"
  };

  if (text === "🧑‍🎨 Вступити до команди")
    return say(env, m.chat.id, "🧑‍🎨 Заявка на вступ до команди:", {
      reply_markup: { inline_keyboard: [[{ text: "Відкрити форму заявки", url: JOIN_URL }]] }
    });

  if (keyboardModes[text]) {
    const mode2 = keyboardModes[text];
    await env.SUPPORT_KV.put("mode:" + uid, mode2, { expirationTtl: TTL });
    const item = CONFIG.faq.find((x) => x.key === mode2);
    return say(env, m.chat.id, item ? item.a + "\n\nНе знайшов відповіді? Просто напиши суди." : CONFIG.write, keyboard());
  }

  const mode = await env.SUPPORT_KV.get("mode:" + uid);
  if (!mode)
    return say(env, m.chat.id, CONFIG.choose, menu());

  const name = [m.from.first_name, m.from.last_name].filter(Boolean).join(" ") || "Без імені";
  const labels = { idea: "💡 ІДЕЯ", contact: "👥 ЗВ'ЯЗОК З КОМАНДОЮ" };
  const type = labels[mode] || "👥 ЗВ'ЯЗОК З КОМАНДОЮ";
  const who = `📩 НОВЕ ЗВЕРНЕННЯ\nТип: ${type}\nКористувач: ${name}${m.from.username ? " @" + m.from.username : ""} · ID ${uid}`;

  const admin = ADMIN_CHAT_ID;
  const remember = (res) =>
    res?.ok ? env.SUPPORT_KV.put("m:" + res.result.message_id, JSON.stringify({ uid, mode }), { expirationTtl: TTL }) : null;

  let sent;
  if (m.text) {
    sent = await say(env, admin, `${who}\n\n${m.text}`.slice(0, 4000));
  } else {
    const media = m.photo || m.video || m.document || m.audio || m.voice || m.animation;
    if (!media) return say(env, m.chat.id, "Надішли текстове повідомлення або медіафайл після вибору розділу.");
    sent = await api(env, "copyMessage", { chat_id: admin, from_chat_id: m.chat.id, message_id: m.message_id });
  }

  if (!sent?.ok)
    return say(env, m.chat.id, "Не вдалося передати повідомлення команді. Спробуй ще раз трохи пізніше.");

  await remember(sent);
  await say(env, m.chat.id, "✅ Повідомлення отримано! Команда No Longer Watching його побачить.\n\nЯкщо потрібна відповідь, ми напишемо суди.", keyboard());
  await env.SUPPORT_KV.delete("mode:" + uid);
}

async function onAdminTop(m, env) {
  const text = (m.text || "").trim();

  if (/^\/(start|help)(@\w+)?(\s|$)/i.test(text))
    return say(env, m.chat.id, CONFIG.adminHelp);

  if (/^\/stats(@\w+)?(\s|$)/i.test(text)) {
    const users = await getUsersList(env);
    const banned = await env.SUPPORT_KV.list({ prefix: "ban:" });
    const codes = await getPromoCodes(env);
    const promo = await getPromoState(env);
    return say(env, m.chat.id,
      `📊 Статистика бота\n\nКористувачів: ${Object.keys(users).length}\nЗабанено: ${banned.keys.length}\n\nПромо: видано ${promo.given}/${codes.length}`
    );
  }

  if (/^\/promostats(@\w+)?(\s|$)/i.test(text)) {
    const codes = await getPromoCodes(env);
    const promo = await getPromoState(env);
    const lines = promo.claimedBy.map((u, i) =>
      `${i + 1}. ID ${u.id}${u.username ? " @" + u.username : ""} — код "${u.code ?? codes[i] ?? "?"}" — ${new Date(u.at).toLocaleString("uk-UA")}`
    );
    const link = await getPromoLink(env);
    return say(env, m.chat.id,
      `🎟 Промо-статистика\n\nВидано: ${promo.given}/${codes.length}\nКоди: ${codes.join(", ")}\n\n` +
      (lines.join("\n") || "Ще ніхто не отримав код.") +
      (link ? `\n\nПосилання: ${link}` : "")
    );
  }

  if (/^\/resetpromo(@\w+)?(\s|$)/i.test(text)) {
    const old = await getPromoState(env);
    for (const u of old.claimedBy) await env.SUPPORT_KV.delete("promo:user:" + u.id);
    await env.SUPPORT_KV.delete("promo:state");
    return say(env, m.chat.id, "♻️ Промо-лічильник скинуто. Усі слоти знову доступні.");
  }

  if (/^\/promolink(@\w+)?(\s|$)/i.test(text)) {
    const link = await getPromoLink(env);
    if (!link) return say(env, m.chat.id, "❌ Не вдалося отримати username бота (перевір BOT_TOKEN).");
    const codes = await getPromoCodes(env);
    const promo = await getPromoState(env);
    return say(env, m.chat.id,
      `🎁 Єдине посилання на промокоди (встав у пост каналу):\n\n${link}\n\n` +
      `Кожен, хто натисне, отримає свій окремий код. Видано: ${promo.given}/${codes.length}.\n\n` +
      `Або перешли в канал повідомлення нижче 👇`
    ).then(() => say(env, m.chat.id, "🎁 Забирай свій промокод — кількість обмежена!", promoButton(link)));
  }

  const postMatch = /^\/promopost(@\w+)?\s+(@[\w\d_]+|-100\d+)(?:\s+([\s\S]+))?$/i.exec(text);
  if (postMatch) {
    const link = await getPromoLink(env);
    if (!link) return say(env, m.chat.id, "❌ Не вдалося отримати username бота (перевір BOT_TOKEN).");
    const postText = postMatch[3] || "🎁 Забирай свій промокод — кількість обмежена!";
    const res = await say(env, postMatch[2], postText, promoButton(link));
    return say(env, m.chat.id, res?.ok
      ? `✅ Пост із кнопкою опубліковано в ${postMatch[2]}.`
      : `❌ Не вдалося опублікувати: ${res?.description || "невідома помилка"}.\nДодай бота адміністратором каналу з правом публікації.`);
  }

  const setMatch = /^\/setpromocodes(@\w+)?\s+([\s\S]+)$/i.exec(text);
  if (setMatch) {
    const codes = splitCodes(setMatch[2]);
    if (!codes.length) return say(env, m.chat.id, "Вкажи коди через кому, напр.: /setpromocodes CODE1, CODE2, CODE3");
    await env.SUPPORT_KV.put("promo:codes", JSON.stringify(codes));
    return say(env, m.chat.id, `✅ Нові промокоди встановлено (${codes.length}):\n${codes.join("\n")}`);
  }

  const broadcastMatch = /^\/broadcast(@\w+)?\s+([\s\S]+)$/i.exec(text);
  if (broadcastMatch) {
    const payload = broadcastMatch[2];
    const users = await getUsersList(env);
    let ok = 0, fail = 0;
    for (const uid of Object.keys(users)) {
      const res = await say(env, uid, payload);
      if (res?.ok) ok++; else fail++;
    }
    return say(env, m.chat.id, `📣 Розсилка завершена.\nДоставлено: ${ok}\nНе вдалося: ${fail}`);
  }

  if (/^\/allusers(@\w+)?(\s|$)/i.test(text)) {
    const users = await getUsersList(env);
    const entries = Object.entries(users).sort((a, b) => a[1].first_seen - b[1].first_seen);
    if (!entries.length) return say(env, m.chat.id, "Поки що ніхто не писав боту.");
    const lines = entries.map(([uid, u], i) => {
      const uname = u.username ? "@" + u.username : "(без username)";
      const date = new Date(u.first_seen).toLocaleString("uk-UA");
      return `${i + 1}. ID ${uid} — ${u.name} — ${uname} — перше звернення: ${date}`;
    });
    const full = `👥 Усього користувачів: ${entries.length}\n\n` + lines.join("\n");
    for (let i = 0; i < full.length; i += 3500) {
      await say(env, m.chat.id, full.slice(i, i + 3500));
    }
    return;
  }
}

async function onAdmin(m, env) {
  const text = (m.text || "").trim();
  const r = m.reply_to_message;
  const raw = await env.SUPPORT_KV.get("m:" + r.message_id);
  let data;
  try { data = JSON.parse(raw); } catch { data = raw ? { uid: raw } : null; }
  const uid = data?.uid;
  if (!uid)
    return say(env, m.chat.id, "Не знаю, кому це повідомлення. Відповідай через Reply саме на звернення користувача.", { reply_to_message_id: m.message_id });

  if (/^\/(ban|unban)(@\w+)?(\s|$)/i.test(text)) {
    if (/^\/ban/i.test(text)) {
      await env.SUPPORT_KV.put("ban:" + uid, "1");
      return say(env, m.chat.id, "🚫 Користувача заблоковано.", { reply_to_message_id: m.message_id });
    }
    await env.SUPPORT_KV.delete("ban:" + uid);
    return say(env, m.chat.id, "✅ Користувача розблоковано.", { reply_to_message_id: m.message_id });
  }

  if (m.text) {
    const res2 = await say(env, uid, text);
    return say(env, m.chat.id, res2?.ok ? "✅ Відповідь надіслано користувачу." : "❌ Не вдалося надіслати відповідь. Можливо, користувач заблокував бота.", { reply_to_message_id: m.message_id });
  }

  const res = await api(env, "copyMessage", { chat_id: uid, from_chat_id: m.chat.id, message_id: m.message_id });
  return say(env, m.chat.id, res?.ok ? "✅ Відповідь надіслано користувачу." : "❌ Не вдалося надіслати відповідь. Можливо, користувач заблокував бота.", { reply_to_message_id: m.message_id });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET")
      return new Response("No Longer Watching Support Bot: OK");
    if (request.method !== "POST" || url.pathname !== "/webhook")
      return new Response("not found", { status: 404 });
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
      return new Response("forbidden", { status: 403 });
    let update;
    try { update = await request.json(); } catch { return new Response("bad request", { status: 400 }); }
    try { await handle(update, env); } catch (e) { console.error("handler error", e); }
    return new Response("ok");
  }
};