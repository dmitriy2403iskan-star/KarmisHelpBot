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
//   - деплой: Cloudflare Workers Builds автоматично після push у main
//   - сам рендер — у src/render3d.js

import {
  isRenderableUpload, collectFiles, renderUpload, captionFor, MAX_TELEGRAM_FILE_BYTES,
  acquireBrowser, releaseBrowser, normalizePath, extensionOf, withTimeout, browserStats
} from "./render3d.js";
import { softRender, NeedBrowserError } from "./softrender.js";
import {
  AI_NAME, AI_DEFAULT_MODEL, askAi, resetAiHistory, aiStatusText, getKnowledge, isAiEnabled
} from "./ai.js";

var CONFIG = {
  welcome: "Привіт! 👋 Це офіційний бот No Longer Watching.\n\nГра ще в розробці, релізу поки не було. Обери потрібний розділ нижче.\n\n🤖 Є питання про гру? Запитай No Longer Watching AI — він відповідає одразу.",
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
    "No Longer Watching AI:\n" +
    "• /ai питання — перевірити, як відповідає AI.\n" +
    "• /aistatus — стан AI, модель, статистика за сьогодні.\n" +
    "• /aiknow текст — ЗАМІНИТИ базу знань AI (тільки публічна інфа, без спойлерів!).\n" +
    "• /aiknowadd текст — дописати до бази знань.\n" +
    "• /aiknowshow — показати поточну базу знань.\n" +
    "• /aiknowreset — повернути стандартну базу знань.\n" +
    "• /aimodel [@cf/...] — показати або змінити модель (без аргументу — стандартна).\n" +
    "• /aioff, /aion — вимкнути / увімкнути AI для користувачів.\n\n" +
    "3D-рендер:\n" +
    "• /setmodelgroup — надіслати В ПОТРІБНІЙ ГІЛЦІ групи: рендер працюватиме лише там.\n" +
    "• /status — статус рендеру: що рендериться зараз, останні рендери, ліміт браузера.\n" +
    "• /modelstatus — перевірити, чи все налаштовано.\n" +
    "• /chatid — показати ID групи.\n\n" +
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
// Значення за замовчуванням; власник може змінити командою /setmodelgroup прямо в потрібній групі.
var MODEL_GROUP_ID = "-1005618086920";

var api = (env, method, body) =>
  fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }).then((r) => r.json()).catch((e) => ({ ok: false, description: String(e) }));

var say = (env, chat_id, text, extra) =>
  api(env, "sendMessage", Object.assign({ chat_id, text }, extra || {}));

async function sendPhotoBuffer(env, chatId, replyToMessageId, bytes, caption, threadId) {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  if (threadId) form.set("message_thread_id", String(threadId));
  if (replyToMessageId) form.set("reply_to_message_id", String(replyToMessageId));
  if (caption) form.set("caption", caption.slice(0, 1000));
  form.set("photo", new Blob([bytes], { type: "image/jpeg" }), "model.jpg");
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, {
    method: "POST",
    body: form
  });
  return response.json();
}

var menu = () => ({
  reply_markup: {
    inline_keyboard: [
      [{ text: "🤖 " + AI_NAME, callback_data: "ai" }],
      ...CONFIG.faq.map((f, i) => [{ text: f.q, callback_data: "faq:" + i }]),
      [{ text: "🧑‍🎨 Вступити до команди", url: JOIN_URL }],
      [{ text: "✍️ Написати команді", callback_data: "write" }]
    ]
  }
});

var AI_KEY = "🤖 " + AI_NAME;
var AI_INTRO = "🤖 " + AI_NAME + " на зв'язку!\n\nЗапитай що завгодно про гру: сюжет, героїв, розробку, як долучитися. Просто напиши питання.\n\n/new — почати розмову спочатку.";

var keyboard = () => ({
  reply_markup: {
    keyboard: [
      [{ text: AI_KEY }],
      [{ text: "💡 Запропонувати ідею" }, { text: "👥 Зв'язатися з командою" }],
      [{ text: "🧑‍🎨 Вступити до команди" }],
      [{ text: "✍️ Написати команді" }]
    ],
    resize_keyboard: true,
    is_persistent: true
  }
});

async function handle(update, env, ctx) {
  if (update.callback_query) return onCallback(update.callback_query, env);
  const m = update.message;
  if (!m || !m.chat) return;

  if (m.chat.type === "group" || m.chat.type === "supergroup") {
    if (await maybeHandleGroupSetup(m, env)) return;
    // Групу з рендером 3D обробляємо окремо; в інших групах бот мовчить
    if (String(m.chat.id) === (await getModelGroupId(env))) {
      const thread = await getModelThreadId(env);
      if (thread && threadOf(m) !== thread) return; // інші гілки форуму ігноруємо
      return handleModelGroup(m, env, ctx);
    }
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
async function getModelGroupId(env) {
  return (await env.SUPPORT_KV.get("model:group")) || MODEL_GROUP_ID;
}

function isOwner(m) {
  return String(m?.from?.id) === ADMIN_CHAT_ID;
}

function replyTo(m) {
  const extra = { reply_to_message_id: m.message_id, allow_sending_without_reply: true };
  if (m.is_topic_message && m.message_thread_id) extra.message_thread_id = m.message_thread_id;
  return extra;
}

// Гілка (topic) форуму, у якій працює рендер. Порожньо = уся група.
async function getModelThreadId(env) {
  return (await env.SUPPORT_KV.get("model:thread")) || "";
}

function threadOf(m) {
  return m.is_topic_message && m.message_thread_id ? String(m.message_thread_id) : "";
}

// Команди, які працюють у будь-якій групі (лише від власника) — щоб налаштувати рендер-групу
async function maybeHandleGroupSetup(m, env) {
  const text = (m.text || "").trim();
  if (!isOwner(m) || !/^\/(setmodelgroup|chatid|modelstatus)(@\w+)?(\s|$)/i.test(text)) return false;
  if (/^\/chatid/i.test(text)) {
    await say(env, m.chat.id, `ID цього чату: ${m.chat.id}`, replyTo(m));
    return true;
  }
  if (/^\/setmodelgroup/i.test(text)) {
    await env.SUPPORT_KV.put("model:group", String(m.chat.id));
    const thread = threadOf(m);
    if (thread) await env.SUPPORT_KV.put("model:thread", thread);
    else await env.SUPPORT_KV.delete("model:thread");
    await say(env, m.chat.id,
      (thread
        ? `✅ Рендер 3D-моделей увімкнено лише в цій гілці (група ${m.chat.id}, гілка ${thread}). В інших гілках бот мовчить.`
        : `✅ Ця група тепер — група рендеру 3D-моделей (ID ${m.chat.id}).`) +
      "\nНадсилай сюди .glb / .gltf / .obj / .stl або .zip з ними (до 20 МБ).", replyTo(m));
    return true;
  }
  return false;
}

async function modelStatusText(env, chat) {
  const group = await getModelGroupId(env);
  const thread = await getModelThreadId(env);
  const me = await api(env, "getMe", {});
  let member = null;
  if (me?.ok) member = await api(env, "getChatMember", { chat_id: group, user_id: me.result.id });
  const privacy = me?.ok ? (me.result.can_read_all_group_messages ? "вимкнено ✅" : "увімкнено ⚠️") : "?";
  const status = member?.ok ? member.result.status : `недоступна (${member?.description || "бот не в групі?"})`;
  return "⚙️ 3D-рендер\n\n" +
    `Група рендеру: ${group}${chat && String(chat) === group ? " (це ця група)" : ""}\n` +
    `Гілка: ${thread || "уся група"}\n` +
    `Бот у групі: ${status}\n` +
    `Privacy mode бота: ${privacy}\n` +
    `Browser Rendering: ${env.BROWSER ? "підключено ✅" : "НЕ підключено ❌"}\n\n` +
    "Щоб бот бачив файли в групі, зроби його адміністратором групи або вимкни privacy mode у @BotFather (/setprivacy → Disable).";
}

// ===== Статус рендеру (/status) =====
var RENDER_STALE_MS = 3 * 60 * 1000;
var RENDER_RECENT_MAX = 10;

async function kvJson(env, key, fallback) {
  try { const raw = await env.SUPPORT_KV.get(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
}

async function trackRender(env, id, patch) {
  const active = await kvJson(env, "render:active", {});
  active[id] = Object.assign(active[id] || {}, patch, { updated: Date.now() });
  // прибираємо дуже старі записи, щоб об'єкт не ріс
  for (const [k, v] of Object.entries(active)) if (Date.now() - (v.updated || 0) > 24 * 3600 * 1000) delete active[k];
  await env.SUPPORT_KV.put("render:active", JSON.stringify(active));
}

async function finishRender(env, id, summary) {
  const active = await kvJson(env, "render:active", {});
  const job = Object.assign({}, active[id] || {}, summary, { finished: Date.now() });
  delete active[id];
  await env.SUPPORT_KV.put("render:active", JSON.stringify(active));
  const recent = await kvJson(env, "render:recent", []);
  recent.unshift(job);
  await env.SUPPORT_KV.put("render:recent", JSON.stringify(recent.slice(0, RENDER_RECENT_MAX)));
}

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + " с";
  if (s < 3600) return Math.floor(s / 60) + " хв " + (s % 60) + " с";
  return Math.floor(s / 3600) + " год " + Math.floor((s % 3600) / 60) + " хв";
}

async function renderStatusText(env) {
  const [active, recent, bs] = await Promise.all([
    kvJson(env, "render:active", {}),
    kvJson(env, "render:recent", []),
    env.BROWSER ? browserStats(env) : Promise.resolve(null)
  ]);
  const now = Date.now();
  const lines = ["📊 Статус рендеру 3D", ""];

  // зависли довше 3 хв — Cloudflare обірвав воркер; переносимо в історію з поміткою
  const staleIds = Object.keys(active).filter((k) => now - (active[k].updated || 0) >= RENDER_STALE_MS);
  if (staleIds.length) {
    for (const k of staleIds) {
      const j = active[k];
      recent.unshift(Object.assign({}, j, { ok: false, finished: j.updated, error: `обірвано на етапі «${j.stage || "?"}» (воркер зупинився без відповіді)` }));
      delete active[k];
    }
    recent.sort((a, b) => (b.finished || 0) - (a.finished || 0));
    recent.length = Math.min(recent.length, RENDER_RECENT_MAX);
    await env.SUPPORT_KV.put("render:active", JSON.stringify(active));
    await env.SUPPORT_KV.put("render:recent", JSON.stringify(recent));
  }

  const act = Object.values(active).sort((a, b) => a.started - b.started);
  lines.push(`▶️ Зараз рендериться: ${act.length}`);
  for (const j of act) {
    lines.push(`• ${j.file} — ${j.user || "?"} — етап «${j.stage || "?"}», ${ago(now - j.started)}`);
  }

  lines.push("", "🕘 Останні рендери:");
  if (!recent.length) lines.push("• ще не було");
  for (const j of recent) {
    const icon = j.ok ? "✅" : "❌";
    const dur = j.finished && j.started ? ago(j.finished - j.started) : "?";
    lines.push(`${icon} ${j.file} — ${j.user || "?"} — ${dur}, ${ago(now - j.finished)} тому` +
      (j.models ? ` — моделей ${j.rendered || 0}/${j.models}` : "") +
      (j.how ? ` (${j.how})` : "") +
      (j.error ? `\n   ↳ ${String(j.error).slice(0, 200)}` : ""));
  }

  lines.push("", "🌐 Браузер Cloudflare (лише запасний варіант — основний рендер іде у воркері):");
  if (!bs) lines.push("• Browser Rendering не підключено ❌");
  else {
    if (bs.usedTodayMs != null) {
      const usedMin = bs.usedTodayMs / 60000;
      lines.push(`• Браузер використано сьогодні (UTC): ${usedMin.toFixed(1)} хв, сесій: ${bs.sessionsToday} (Workers Paid: 10 год/міс включено)`);
    }
    if (bs.active) lines.push(`• Відкритих сесій: ${bs.active.length}` + (bs.active.length ? ` (зайнятих: ${bs.active.filter((x) => x.connectionId).length})` : ""));
    if (bs.limits) {
      lines.push(`• Макс. одночасно: ${bs.limits.maxConcurrentSessions}, можна запустити ще: ${bs.limits.allowedBrowserAcquisitions}` +
        (bs.limits.timeUntilNextAllowedBrowserAcquisition > 0 ? `, наступний запуск через ${ago(bs.limits.timeUntilNextAllowedBrowserAcquisition)}` : ""));
    }
    if (bs.error) lines.push(`• Не вдалося отримати частину даних: ${bs.error.slice(0, 200)}`);
  }
  return lines.join("\n");
}

function isStatusCommand(text) {
  return /^\/(status|renderstatus)(@\w+)?(\s|$)/i.test(text);
}

async function handleModelGroup(m, env, ctx) {
  const text = (m.text || "").trim();
  if (/^\/modelstatus(@\w+)?(\s|$)/i.test(text)) return say(env, m.chat.id, await modelStatusText(env, m.chat.id), replyTo(m));
  if (isStatusCommand(text)) return say(env, m.chat.id, await renderStatusText(env), replyTo(m));
  if (/^\/(help|start)(@\w+)?(\s|$)/i.test(text))
    return say(env, m.chat.id, "🧊 Надішли файл .glb / .gltf / .obj / .stl або .zip з моделями (до 20 МБ) — я відрендерю його з 4 ракурсів.\n\nУ .zip можна класти текстури, .bin і .mtl — вони підхопляться.\n\n/status — статус рендеру.", replyTo(m));

  const doc = m.document;
  if (!doc || !isRenderableUpload(doc.file_name || "")) return; // решту повідомлень у групі ігноруємо

  if ((doc.file_size || 0) > MAX_TELEGRAM_FILE_BYTES)
    return say(env, m.chat.id, "⚠️ Файл більший за 20 МБ — Telegram не дає ботам завантажувати такі файли. Стисни модель або розбий архів.", replyTo(m));

  // Рендер триває довше, ніж Telegram чекає відповіді, тож виконуємо його у фоні
  const id = `${m.chat.id}:${m.message_id}`;
  const report = { ok: false, error: null, models: 0, rendered: 0, how: "" };
  const user = m.from?.username ? "@" + m.from.username : [m.from?.first_name, m.from?.last_name].filter(Boolean).join(" ") || String(m.from?.id || "?");
  // записи в KV робимо по черзі, щоб пізній запис етапу не «воскресив» завершений рендер
  let kvChain = trackRender(env, id, { file: m.document.file_name || "model", user, started: Date.now(), stage: "підготовка" }).catch(() => {});
  const onStage = (name) => { kvChain = kvChain.then(() => trackRender(env, id, { stage: name })).catch(() => {}); };
  const job = kvChain
    .then(() => renderDocument(m, env, onStage, report))
    .catch((e) => {
      console.error("render error", e);
      report.error = String(e?.message || e);
      return say(env, m.chat.id, "⚠️ Помилка рендеру: " + report.error.slice(0, 500), replyTo(m));
    })
    .finally(() => kvChain.then(() => finishRender(env, id, report)).catch(() => {}));
  // waitUntil дає запас, якщо Telegram перестане чекати; але чекаємо й самі —
  // так у рендеру більше часу, ніж 30 с фонового режиму. Повтори Telegram відсікає update_id.
  if (ctx?.waitUntil) ctx.waitUntil(job);
  await job;
}

async function renderDocument(m, env, onStage = () => {}, report = {}) {
  const doc = m.document;
  const fileName = doc.file_name || "model";
  const started = Date.now();
  const progress = await say(env, m.chat.id, `⏳ Рендерю ${fileName}…\nЕтап: підготовка`, replyTo(m));
  const progressId = progress?.ok ? progress.result.message_id : null;
  // Показуємо етап у повідомленні — якщо щось зависне, буде видно, де саме
  const stage = (name) => {
    onStage(name);
    return progressId && api(env, "editMessageText", {
      chat_id: m.chat.id, message_id: progressId,
      text: `⏳ Рендерю ${fileName}…\nЕтап: ${name} (${Math.round((Date.now() - started) / 1000)} с)`
    });
  };
  const dropProgress = () => progressId && api(env, "deleteMessage", { chat_id: m.chat.id, message_id: progressId });
  const fail = async (text) => {
    report.error = text.replace(/^⚠️\s*/, "");
    await dropProgress();
    return say(env, m.chat.id, text, replyTo(m));
  };

  stage("завантаження файлу з Telegram");
  const fileInfo = await withTimeout(api(env, "getFile", { file_id: doc.file_id }), 10000, "getFile").catch((e) => ({ ok: false, description: e.message }));
  if (!fileInfo.ok || !fileInfo.result?.file_path)
    return fail("⚠️ Не вдалося отримати файл із Telegram: " + (fileInfo.description || "невідома помилка"));
  let bytes;
  try {
    const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${fileInfo.result.file_path}`, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error("HTTP " + r.status);
    bytes = new Uint8Array(await r.arrayBuffer());
  } catch (e) {
    return fail("⚠️ Не вдалося завантажити файл: " + String(e?.message || e));
  }

  let collected;
  try {
    collected = collectFiles(fileName, bytes);
  } catch (e) {
    return fail("⚠️ Не вдалося розпакувати архів: " + String(e?.message || e));
  }
  if (!collected.models.length) return fail("У файлі не знайдено 3D-моделей (.glb, .gltf, .obj, .stl).");
  report.models = collected.models.length;

  api(env, "sendChatAction", Object.assign({ chat_id: m.chat.id, action: "upload_photo" }, threadOf(m) ? { message_thread_id: threadOf(m) } : {}));

  let rendered = 0;
  const errors = [];
  const sendResult = async (path, jpeg, info, how, warnings = []) => {
    let caption = captionFor(path, info) + "\n↖ перспектива · ↗ спереду · ↙ збоку · ↘ згори";
    if (warnings.length) caption += "\n\n" + warnings.slice(0, 4).map((w) => (w.startsWith("приховано") ? "ℹ️ " : "⚠️ ") + w).join("\n");
    const sent = await sendPhotoBuffer(env, m.chat.id, m.message_id, jpeg, caption.slice(0, 1020), threadOf(m));
    if (sent?.ok) rendered++;
    else errors.push(`${path}: Telegram не прийняв фото (${sent?.description || "?"})`);
    report.how = how;
  };

  // 1) Рендер прямо у воркері — швидко і без витрат браузерних хвилин
  const needBrowser = [];
  for (const path of collected.models) {
    await stage(collected.models.length > 1 ? `рендер ${path}` : "рендер моделі");
    let res;
    try {
      res = softRender(path, collected.files);
    } catch (e) {
      if (e instanceof NeedBrowserError) { needBrowser.push({ path, why: e.message }); continue; }
      errors.push(`${path}: ${String(e?.message || e)}`);
      continue;
    }
    await stage("відправка фото");
    await sendResult(path, res.jpeg, res.info, "у воркері", res.warnings);
    const real = (res.warnings || []).filter((w) => !w.startsWith("приховано"));
    if (real.length) report.error = (report.error ? report.error + "; " : "") + real.join("; ");
  }

  // 2) Запасний шлях — браузер, лише для моделей, які воркер не потягнув
  let skipped = [];
  if (needBrowser.length) {
    if (!env.BROWSER) {
      for (const n of needBrowser) errors.push(`${n.path}: потрібен браузерний рендер (${n.why}), але Browser Rendering не підключено`);
    } else {
      await stage("браузерний рендер (" + needBrowser.map((n) => n.why).join(", ") + ")");
      try {
        const result = await renderUpload(acquireBrowser(env), collected.files, needBrowser.map((n) => n.path), async (path, res) => {
          if (res.error) { errors.push(`${path}: ${res.error}`); return; }
          if (res.sent) { rendered++; report.how = "браузер"; return; }
          await sendResult(path, res.png, res.info, "браузер");
        });
        skipped = result.skipped;
      } catch (e) {
        errors.push("не вдалося запустити браузер: " + String(e?.message || e).slice(0, 300));
      }
    }
  }

  report.rendered = rendered;
  report.ok = rendered === collected.models.length;
  if (errors.length) report.error = errors.join("; ").slice(0, 600);
  else if (skipped.length) report.error = "не встиг: " + skipped.join(", ");
  await dropProgress();
  if (errors.length)
    await say(env, m.chat.id, "⚠️ Не вдалося відрендерити:\n" + errors.map((e) => "• " + e.slice(0, 300)).join("\n"), replyTo(m));
  if (skipped.length)
    await say(env, m.chat.id, `ℹ️ Не встиг відрендерити (${skipped.length}): ${skipped.join(", ")}.\nНадішли їх окремими файлами.`, replyTo(m));
  return rendered;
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
  if (q.data === "ai") {
    await env.SUPPORT_KV.put("mode:" + chat, "ai", { expirationTtl: TTL });
    return say(env, chat, AI_INTRO, keyboard());
  }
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

  // No Longer Watching AI
  const aiCmd = /^\/ai(@\w+)?(\s+([\s\S]*))?$/i.exec(text);
  if (text === AI_KEY || aiCmd) {
    await env.SUPPORT_KV.put("mode:" + uid, "ai", { expirationTtl: TTL });
    if (aiCmd && aiCmd[3]) return replyAi(m, env, aiCmd[3]);
    return say(env, m.chat.id, AI_INTRO, keyboard());
  }
  if (/^\/new(@\w+)?$/i.test(text)) {
    await resetAiHistory(env, uid);
    await env.SUPPORT_KV.put("mode:" + uid, "ai", { expirationTtl: TTL });
    return say(env, m.chat.id, "🔄 Почнемо спочатку. Яке в тебе питання про No Longer Watching?", keyboard());
  }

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

  if (mode === "ai") {
    if (!m.text) return say(env, m.chat.id, "🤖 AI розуміє лише текст. Напиши питання словами 🙂", keyboard());
    return replyAi(m, env, text);
  }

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

async function replyAi(m, env, question, { owner = false } = {}) {
  if (!owner && !(await isAiEnabled(env)))
    return say(env, m.chat.id, "🤖 AI тимчасово вимкнено. Натисни «✍️ Написати команді» — команда відповість.", keyboard());
  await api(env, "sendChatAction", { chat_id: m.chat.id, action: "typing" });
  const res = await askAi(env, m.from.id, question, { isOwner: owner });
  return say(env, m.chat.id, res.text, owner ? { reply_to_message_id: m.message_id } : keyboard());
}

async function onAdminAi(m, env, text) {
  const cmd = /^\/(ai|aistatus|aiknow|aiknowadd|aiknowshow|aiknowreset|aimodel|aioff|aion|new)(@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (!cmd) return false;
  const name = cmd[1].toLowerCase();
  const arg = (cmd[3] || "").trim();
  const chat = m.chat.id;
  if (name === "ai") {
    if (!arg) { await say(env, chat, "Напиши так: /ai питання"); return true; }
    await replyAi(m, env, arg, { owner: true });
    return true;
  }
  if (name === "new") { await resetAiHistory(env, m.from.id); await say(env, chat, "🔄 Історію розмови з AI очищено."); return true; }
  if (name === "aistatus") { await say(env, chat, await aiStatusText(env)); return true; }
  if (name === "aioff") { await env.SUPPORT_KV.put("ai:off", "1"); await say(env, chat, "⏸ AI вимкнено для користувачів. /aion — увімкнути."); return true; }
  if (name === "aion") { await env.SUPPORT_KV.delete("ai:off"); await say(env, chat, "✅ AI увімкнено."); return true; }
  if (name === "aiknowshow") {
    const k = await getKnowledge(env);
    const custom = await env.SUPPORT_KV.get("ai:knowledge");
    await say(env, chat, `📚 База знань AI (${custom ? "власна" : "стандартна"}, ${k.length} симв.):`);
    for (let i = 0; i < k.length; i += 3800) await say(env, chat, k.slice(i, i + 3800));
    return true;
  }
  if (name === "aiknowreset") { await env.SUPPORT_KV.delete("ai:knowledge"); await say(env, chat, "↩️ Повернув стандартну базу знань."); return true; }
  if (name === "aiknow" || name === "aiknowadd") {
    if (!arg) { await say(env, chat, `Напиши так: /${name} текст\n\nТільки публічна інформація — AI бачать усі користувачі. Без спойлерів, бюджету, внутрішніх планів.`); return true; }
    const base = name === "aiknowadd" ? (await getKnowledge(env)) + "\n\n" + arg : arg;
    if (base.length > 20000) { await say(env, chat, `❌ Задовга база знань (${base.length} симв., максимум 20000).`); return true; }
    await env.SUPPORT_KV.put("ai:knowledge", base);
    await say(env, chat, `✅ Базу знань ${name === "aiknowadd" ? "доповнено" : "замінено"} (${base.length} симв.). Перевір: /ai питання`);
    return true;
  }
  if (name === "aimodel") {
    if (!arg) { await env.SUPPORT_KV.delete("ai:model"); await say(env, chat, `Модель: стандартна (${AI_DEFAULT_MODEL}).`); return true; }
    if (!/^@(cf|hf)\/[\w.\-]+\/[\w.\-]+$/.test(arg)) { await say(env, chat, "❌ Формат: /aimodel @cf/автор/модель"); return true; }
    await env.SUPPORT_KV.put("ai:model", arg);
    await say(env, chat, `✅ Модель змінено на ${arg}. Якщо вона не відповідатиме, бот автоматично візьме резервну.`);
    return true;
  }
  return false;
}

async function onAdminTop(m, env) {
  const text = (m.text || "").trim();

  if (await onAdminAi(m, env, text)) return;

  if (/^\/(start|help)(@\w+)?(\s|$)/i.test(text))
    return say(env, m.chat.id, CONFIG.adminHelp);

  if (/^\/modelstatus(@\w+)?(\s|$)/i.test(text))
    return say(env, m.chat.id, await modelStatusText(env));

  if (isStatusCommand(text))
    return say(env, m.chat.id, await renderStatusText(env));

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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET")
      return new Response("No Longer Watching Support Bot: OK");
    if (request.method !== "POST" || url.pathname !== "/webhook")
      return new Response("not found", { status: 404 });
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
      return new Response("forbidden", { status: 403 });
    let update;
    try { update = await request.json(); } catch { return new Response("bad request", { status: 400 }); }
    // Telegram повторює доставку, якщо не дочекався відповіді — не обробляємо одне оновлення двічі
    if (update.update_id != null) {
      const key = "upd:" + update.update_id;
      if (await env.SUPPORT_KV.get(key)) return new Response("ok");
      await env.SUPPORT_KV.put(key, "1", { expirationTtl: 600 });
    }
    try { await handle(update, env, ctx); } catch (e) { console.error("handler error", e); }
    return new Response("ok");
  }
};