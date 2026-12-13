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
  getRegistry, saveRegistry, getTz, saveTz, parseTz, formatTz, tzProgress, chunks, srcOf, findModels,
  registerRendered, saveAsk, getAsk, dropAsk, matchTz, modelKey, withStrike, baseName
} from "./models.js";
import { checkModel, formatCheck, aiAdvice, scanTextureText, finalizeCheck } from "./modelcheck.js";
import { buildDigest, digestThread, bumpRenderStat } from "./digest.js";
import { learnTopic, logTopicMessage, importHistory, topicFromMessage, topicList, topicExtra, setTopicDesc, dropTopic } from "./topics.js";
import {
  AI_DEFAULT_MODEL, AI_BASE_KNOWLEDGE, AI_MAX_KNOWLEDGE,
  askAi, resetAiHistory, aiStatusText, getKnowledge, setKnowledge, isAiEnabled,
  isOnTopic, getExtraWords, setExtraWords,
  AI_MAX_WARNS, AI_DAILY_LIMIT, BYE, pingModels, isActivated, activate, getBan, banUser, unbanUser, addWarn, listBans
} from "./ai.js";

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
    "🤖 Нолик (AI команди) — працює ТІЛЬКИ в групі команди, в інших групах мовчить:\n" +
    "• У групі: «Нолик, питання…» або відповідь (Reply) на його повідомлення.\n" +
    "• Тут, в особистому: «нолик питання» або /ai питання.\n" +
    "• /ai give info текст — дописати інформацію про проєкт у базу знань.\n" +
    "   Довгий текст: /ai give info без тексту → надсилай повідомлення → /ai done.\n" +
    "   Або надішли файл .txt/.md з підписом /ai give info.\n" +
    "• /ai set info текст — ЗАМІНИТИ всю базу знань.\n" +
    "• /ai info — показати базу знань. /ai reset info — стерти до базової.\n" +
    "• /ai status — стан, модель, статистика, остання помилка. /ai ping — перевірити моделі.\n" +
    "• /ai off, /ai on — вимкнути/увімкнути.\n" +
    "• Питання не про No Longer Watching Нолик ігнорує ще ДО AI (ліміти не витрачаються).\n" +
    "• Щоб Нолик відповідав учаснику, той має спершу запустити бота в особистих.\n" +
    "• Безглуздий / не по темі / jailbreak-запит → «Пока.» + попередження; після 3 з 3 — бан.\n" +
    "   /ai bans — бан-лист, /ai unban ID або @username, /ai ban ID. Ліміт: " + AI_DAILY_LIMIT + " запитів/добу.\n" +
    "   /ai words add слово — додати своє слово теми, /ai words — список.\n" +
    "• /ai model @cf/... — змінити модель (без аргументу — стандартна). /ai new — нова розмова.\n" +
    "• /history — як завантажити Нолику старі повідомлення групи (файл result.json з Telegram Desktop).\n\n" +
    "👥 Ролі (по одній людині на роль):\n" +
    "• 🛠 Керівник розробки: /setlead — Reply-єм на повідомлення людини в групі (або /setlead ID тут) · /unsetlead — зняти.\n" +
    "   Може: Нолик без лімітів, /ai give info, ТЗ і реєстр, «дай модельки…», гілки, модерація Нолика.\n" +
    "• 🤝 Зам власника: /setdeputy (Reply або ID) · /unsetdeputy — зняти.\n" +
    "   Може все, що керівник, + налаштування груп і гілок, заміна/скидання бази, модель і вимкнення Нолика, /tz clear, /digest on|off|now, призначати/знімати керівника.\n" +
    "   Не може: промо, розсилки, звернення користувачів, призначати зама.\n" +
    "• /roles — хто зараз на ролях. Старі /setmanager, /unsetmanager теж працюють (= керівник).\n\n" +
    "☀️ Ранкове зведення (щодня ≈08:00 за Києвом):\n" +
    "• /setdigest — надіслати В ГІЛЦІ, куди слати зведення (інакше — у гілку ТЗ).\n" +
    "• /digest — подивитися зараз · /digest today — за сьогодні · /digest now — надіслати в групу · /digest off|on.\n" +
    "• Після кожного рендеру бот перевіряє модель для гри (формат, назва, масштаб, pivot, трансформи, текстури) і дає пораду.\n\n" +
    "📋 Реєстр моделей і ТЗ:\n" +
    "• Кожна модель після рендеру в гілці 3D потрапляє в реєстр; бот питає автора, що це, і зіставляє з ТЗ.\n" +
    "• /tz set — завантажити ТЗ (текстом, файлом .txt/.md або кількома повідомленнями → /tz done).\n" +
    "• /settz — надіслати В ГІЛЦІ, куди публікувати оновлене ТЗ.\n" +
    "• /tz — показати ТЗ · /tz post — опублікувати · /tz done N, /tz undo N, /tz add …, /tz del N.\n" +
    "• /models — скільки моделей і які · /models add Назва1, Назва2 — додати вже наявні вручну.\n" +
    "• Старі моделі: перешли боту сюди повідомлення з файлами з гілки 3D — додам у реєстр і запам'ятаю файл.\n" +
    "• «Дай модельки каски і стола» — просто текстом тут: знайду (AI розуміє опис) і надішлю файли, як їх кидали (zip/glb).\n" +
    "• У ТЗ готові пункти позначай хрестиком ❌/✖/[x] або закресленням — я їх зарахую.\n\n" +
    "🗂 Гілки групи (Нолик знає, що де лежить, і дає посилання):\n" +
    "• Бот сам запам'ятовує назви гілок, коли в них пишуть. /topic у гілці — додати її одразу.\n" +
    "• /topics — усі гілки з посиланнями й описами.\n" +
    "• /topic опис текст — В ГІЛЦІ: змінити опис · /topic del — прибрати гілку зі списку.\n\n" +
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
// ЄДИНА дозволена група команди. Зашита в код і НЕ змінюється командами:
// і Нолик, і 3D-рендер працюють тільки тут, в усіх інших групах бот мовчить.
var TEAM_GROUP_ID = "-1005618086920";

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

async function handle(update, env, ctx) {
  if (update.callback_query) return onCallback(update.callback_query, env);
  const m = update.message;
  if (!m || !m.chat) return;

  if (m.chat.type === "group" || m.chat.type === "supergroup") {
    // бот сам запам'ятовує назви гілок групи команди (для Нолика і /topics)
    if (String(m.chat.id) === TEAM_GROUP_ID) {
      await learnTopic(env, m).catch(() => {});
      // що пишуть у гілках — щоб Нолик міг розповісти й проаналізувати
      const log = logTopicMessage(env, m).catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(log); else await log;
    }
    if (await maybeHandleGroupSetup(m, env)) return;
    if (String(m.chat.id) === TEAM_GROUP_ID && (await handleManagerCommands(m, env))) return;
    // Групу команди обробляємо окремо; в інших групах бот (і Нолик) мовчить
    if (String(m.chat.id) === TEAM_GROUP_ID) {
      // відповідь автора на «що це за модель?» → реєстр + ТЗ
      if (m.reply_to_message && m.text && !m.text.startsWith("/")) {
        const ask = await getAsk(env, m.chat.id, m.reply_to_message.message_id);
        if (ask) return handleAskReply(m, env, ask);
      }
      if (await handleTzCommands(m, env)) return;
      if (await handleDigestCommands(m, env)) return;
      if (await handleTopicCommands(m, env)) return;
      // команди власника /ai … (ping, status, give info…) працюють і тут
      if (/^\/(ai|nolik|aigiveinfo)(@\w+)?(\s|$)/i.test((m.text || m.caption || "").trim()) && (await isStaff(m, env)) && (await onOwnerAi(m, env))) return;
      // Нолик відповідає в будь-якій гілці групи команди
      const q = await nolikQuestion(m, env);
      if (q !== null) return replyNolik(m, env, q);
      const thread = await getModelThreadId(env);
      if (thread && threadOf(m) !== thread) return; // інші гілки форуму ігноруємо
      return handleModelGroup(m, env, ctx);
    }
    return;
  }

  // Хто написав боту в особисті — активував Нолика (без цього в групі він не відповідає)
  if (m.chat.type === "private" && m.from?.id && !(await isActivated(env, m.from.id))) await activate(env, m.from.id);

  // Промо-посилання перевіряємо ДО маршрутизації в адмінку —
  // так власник теж може отримати свій промокод по ?start=promo
  if (isPromoStart(m.text)) {
    return handlePromoStart(m, env);
  }

  if (String(m.chat.id) === ADMIN_CHAT_ID) {
    if (await handleHistoryImport(m, env)) return;
    if (await handleManagerCommands(m, env)) return;
    if (await handleForwardedModel(m, env)) return;
    if (await handleTzCommands(m, env)) return;
    if (await handleDigestCommands(m, env)) return;
    if (await handleTopicCommands(m, env)) return;
    if (await handleModelRequest(m, env)) return;
    if (await onOwnerAi(m, env)) return;
    if (m.reply_to_message) return onAdmin(m, env);
    return onAdminTop(m, env);
  }
  if (m.chat.type !== "private") return;
  // зам / керівник розробки в особистих: робочі команди, решта — як у звичайного користувача
  if (await isStaff(m, env)) {
    if (/^\/(help|start|manager|lead|deputy|roles)(@\w+)?$/i.test((m.text || "").trim()))
      return say(env, m.chat.id, (await isDeputy(m, env)) ? DEPUTY_HELP : MANAGER_HELP);
    if (await handleHistoryImport(m, env)) return;
    if (await handleManagerCommands(m, env)) return;
    if (await handleForwardedModel(m, env)) return;
    if (await handleTzCommands(m, env)) return;
    if (await handleDigestCommands(m, env)) return;
    if (await handleTopicCommands(m, env)) return;
    if (await handleModelRequest(m, env)) return;
    if (await onOwnerAi(m, env)) return;
  }
  return onUser(m, env);
}

// ===== Імпорт старих повідомлень групи (експорт Telegram Desktop → result.json) =====
var HISTORY_HELP = "📥 Как загрузить Нолику старые сообщения группы:\n\n" +
  "Telegram не даёт ботам читать историю, поэтому нужна выгрузка:\n" +
  "1. Открой группу в Telegram Desktop (на компьютере).\n" +
  "2. ⋮ (три точки) → «Экспорт истории чата».\n" +
  "3. Сними галочки с фото, видео, файлов и т.д. — нужен только текст.\n" +
  "4. Формат: «Машиночитаемый JSON». Период — весь.\n" +
  "5. Пришли мне сюда, в личку, получившийся файл result.json.\n\n" +
  "Я разложу сообщения по гилкам, запомню названия гилок и буду использовать всё это в ответах. " +
  "Повторная загрузка не создаёт дублей. Лимит Telegram на файл для бота — 20 МБ (если больше — экспортируй по частям, по датам).";

async function handleHistoryImport(m, env) {
  const text = (m.text || "").trim();
  if (/^\/(history|import)(@\w+)?$/i.test(text)) { await say(env, m.chat.id, HISTORY_HELP); return true; }
  const doc = m.document;
  if (!doc || !/\.json$/i.test(doc.file_name || "")) return false;
  if (!(await isStaff(m, env))) return false;
  if ((doc.file_size || 0) > 20 * 1024 * 1024) {
    await say(env, m.chat.id, "❌ Файл больше 20 МБ — Telegram не отдаёт боту такие файлы. Экспортируй без медиа или по частям (по датам).");
    return true;
  }
  await say(env, m.chat.id, "⏳ Читаю историю группы…");
  try {
    const f = await api(env, "getFile", { file_id: doc.file_id });
    if (!f?.ok) throw new Error("не удалось получить файл: " + (f?.description || "?"));
    const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
    if (!r.ok) throw new Error("не удалось скачать файл");
    let data;
    try { data = JSON.parse((await r.text()).replace(/^\uFEFF/, "")); } catch { throw new Error("это не JSON. Нужен экспорт в формате «Машиночитаемый JSON»."); }
    const groupNum = TEAM_GROUP_ID.replace(/^-100/, "");
    if (data?.id != null && !String(data.id).replace(/^-100/, "").endsWith(groupNum) && !/force|принудительно/i.test(m.caption || "")) {
      await say(env, m.chat.id, `⚠️ Это экспорт другого чата («${data.name || data.id}»), а не рабочей группы. Если всё равно загрузить — пришли файл ещё раз с подписью force.`);
      return true;
    }
    const res = await importHistory(env, data);
    if (!res.total) { await say(env, m.chat.id, "🤷 В файле не нашлось текстовых сообщений."); return true; }
    const lines = res.topics.slice(0, 30).map((t) => `• ${t.name}: +${t.imported} (хранится ${t.kept})`);
    await say(env, m.chat.id, `✅ Загружено сообщений: ${res.total}\n\nПо гилкам:\n${lines.join("\n")}\n\n` +
      "Теперь Нолик видит эти сообщения. Проверь: «нолик, где правила?» или «нолик, что обсуждали в 3D?»");
  } catch (e) {
    await say(env, m.chat.id, "❌ Не получилось загрузить историю: " + String(e?.message || e).slice(0, 300));
  }
  return true;
}

// ===== Нолик — AI команди (src/ai.js) =====

var NOLIK_RE = /^\s*[\/@]?(?:нолик|нолік|nolik)(?:@\w+)?(?=$|[\s,.:!?;—–-])[\s,.:!?;—–-]*([\s\S]*)$/i;
// «нолик» десь у середині чи в кінці фрази: «слухай, нолик, …», «… , нолик?»
var NOLIK_ANY_RE = /(?<![\p{L}\p{N}_])[\/@]?(?:нолик|нолік|nolik)(?![\p{L}\p{N}_])/iu;
var AI_CMD_RE = /^\/(?:ai|nolik)(?:@\w+)?(?:\s+([\s\S]*))?$/i;

// Повертає текст питання, якщо повідомлення адресоване Нолику, інакше null
async function nolikQuestion(m, env) {
  const text = (m.text || m.caption || "").trim();
  let r = NOLIK_RE.exec(text);
  if (r) return r[1].trim();
  if (!text.startsWith("/") && NOLIK_ANY_RE.test(text))
    return text.replace(NOLIK_ANY_RE, " ").replace(/\s+([,.:!?;])/g, "$1").replace(/^[\s,.:!?;—–-]+|[\s,;—–-]+$/g, "").replace(/\s{2,}/g, " ").trim();
  r = AI_CMD_RE.exec(text);
  if (r) return (r[1] || "").trim();
  const re = m.reply_to_message;
  if (re && re.from?.is_bot && text && !text.startsWith("/") &&
      (await env.SUPPORT_KV.get(`ai:msg:${m.chat.id}:${re.message_id}`))) return text;
  return null;
}

// Текст повідомлення, на яке відповіли (для «Нолик, розбери це»)
function quoteOf(r) {
  const who = r.from?.username ? "@" + r.from.username : [r.from?.first_name, r.from?.last_name].filter(Boolean).join(" ") || "?";
  const att = r.document ? ` [файл ${r.document.file_name || ""}]` : r.photo ? " [фото]" : r.video ? " [видео]" : "";
  const t = String(r.text || r.caption || "").trim();
  return t || att ? `${who}${att}: ${t}` : "";
}

// Де поставили питання: гілка групи чи особисті
async function whereOf(m, env) {
  if (m.chat.type === "private") return "личные сообщения с ботом";
  const id = threadOf(m) || "1";
  const t = (await topicList(env, await topicExtra(env)).catch(() => [])).find((x) => x.id === id);
  return `рабочая группа, гилка «${t?.name || (id === "1" ? "General" : "Гілка " + id)}»${t?.desc ? ` (${t.desc})` : ""}`;
}

// Відповідь Нолика з форматуванням Telegram (HTML): код-блоки, `код`, **жирний**.
// Якщо Telegram не прийме розмітку — шлемо простим текстом.
function aiHtml(t) {
  const esc = (x) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const parts = String(t).split(/```/);
  if (parts.length % 2 === 0) return esc(t); // незакритий блок коду — без розмітки
  return parts.map((p, i) => {
    if (i % 2) {
      const mm = /^([\w#+.-]*)\n([\s\S]*)$/.exec(p);
      const lang = mm && mm[1] ? mm[1] : "";
      const code = esc((mm ? mm[2] : p).replace(/\n$/, ""));
      return lang ? `<pre><code class="language-${esc(lang)}">${code}</code></pre>` : `<pre>${code}</pre>`;
    }
    return esc(p).replace(/`([^`\n]+)`/g, "<code>$1</code>").replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  }).join("");
}

function splitAnswer(text, max = 3500) {
  const out = [];
  let rest = String(text);
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) out.push(rest);
  return out;
}

async function sayAi(env, chat, text, extra) {
  let last;
  for (const chunk of splitAnswer(text)) {
    last = await say(env, chat, aiHtml(chunk), Object.assign({ parse_mode: "HTML", link_preview_options: { is_disabled: true } }, extra));
    if (!last?.ok) last = await say(env, chat, chunk, Object.assign({ link_preview_options: { is_disabled: true } }, extra));
  }
  return last;
}

function whoOf(m) {
  return m.from?.username ? "@" + m.from.username : [m.from?.first_name, m.from?.last_name].filter(Boolean).join(" ");
}

async function replyNolik(m, env, question) {
  const owner = await isStaff(m, env); // власник або менеджер
  // Жорсткий захист: тільки група команди або особисті власника/менеджера
  const allowed = String(m.chat.id) === TEAM_GROUP_ID || (m.chat.type === "private" && owner);
  if (!allowed) return;
  if (!owner && !(await isAiEnabled(env))) return; // вимкнено — мовчимо
  if (!owner) {
    if (await getBan(env, m.from.id)) return; // у бан-листі Нолика — повна тиша
    if (!(await isActivated(env, m.from.id))) {
      // підказка не частіше разу на годину для однієї людини
      const hk = "ai:acthint:" + m.from.id;
      if (await env.SUPPORT_KV.get(hk)) return;
      await env.SUPPORT_KV.put(hk, "1", { expirationTtl: 3600 });
      const bot = await getBotUsername(env);
      return say(env, m.chat.id, "🔒 Спочатку активуй Нолика в особистих повідомленнях бота — натисни кнопку нижче і «Start». Без цього я не відповідаю.",
        Object.assign(replyTo(m), bot ? { reply_markup: { inline_keyboard: [[{ text: "🤖 Активувати Нолика", url: `https://t.me/${bot}?start=nolik` }]] } } : {}));
    }
  }
  const rq = m.reply_to_message;
  const hasQuote = rq && !rq.forum_topic_created && !(m.message_thread_id && String(rq.message_id) === String(m.message_thread_id)) && !rq.from?.is_bot && (rq.text || rq.caption);
  if (!question && !hasQuote) {
    const hi = await say(env, m.chat.id, "Я тут 👋 Спрашивай: «Нолик, …» или отвечай на моё сообщение.", replyTo(m));
    if (hi?.ok) await env.SUPPORT_KV.put(`ai:msg:${m.chat.id}:${hi.result.message_id}`, "1", { expirationTtl: 60 * 60 * 24 * 3 });
    return;
  }
  // Фільтра слів перед AI більше немає: що по темі, вирішує сама модель.
  // Реплай на чуже повідомлення («Нолик, розбери це») — передаємо те повідомлення як цитату.
  const re = m.reply_to_message;
  const isTopicRoot = re && (re.forum_topic_created || (m.message_thread_id && String(re.message_id) === String(m.message_thread_id)));
  const isOwnAnswer = re?.from?.is_bot && (await env.SUPPORT_KV.get(`ai:msg:${m.chat.id}:${re.message_id}`));
  const quote = re && !isTopicRoot && !isOwnAnswer ? quoteOf(re) : "";
  const where = await whereOf(m, env);
  const action = { chat_id: m.chat.id, action: "typing" };
  if (m.is_topic_message && m.message_thread_id) action.message_thread_id = m.message_thread_id;
  await api(env, "sendChatAction", action);
  const res = await askAi(env, `${m.chat.id}:${m.from.id}`, m.from.id, question, { isOwner: owner, who: whoOf(m), thread: threadOf(m) || "1", where, quote });
  // посторонняя тема — вежливо, без предупреждений; предупреждение — только за попытки сломать правила / троллинг
  if (res.offtopic && !res.abuse) return say(env, m.chat.id, res.text, replyTo(m));
  if (res.abuse) {
    if (owner) return say(env, m.chat.id, BYE + " (модель сочла это попыткой сломать правила; тебе предупреждение не даётся)", replyTo(m));
    const n = await addWarn(env, m.from.id);
    if (n >= AI_MAX_WARNS) {
      await banUser(env, m.from.id, { name: [m.from.first_name, m.from.last_name].filter(Boolean).join(" ") || "—", username: m.from.username || null });
      return say(env, m.chat.id, `⛔ ${AI_MAX_WARNS} з ${AI_MAX_WARNS} попереджень. Я більше на вас не реагую.`, replyTo(m));
    }
    return say(env, m.chat.id, `${BYE}\n⚠️ Попередження ${n} з ${AI_MAX_WARNS}.`, replyTo(m));
  }
  const last = await sayAi(env, m.chat.id, res.text, replyTo(m));
  if (last?.ok) await env.SUPPORT_KV.put(`ai:msg:${m.chat.id}:${last.result.message_id}`, "1", { expirationTtl: 60 * 60 * 24 * 3 });
}

async function readTextDocument(env, doc) {
  if (!/\.(txt|md|markdown|text)$/i.test(doc.file_name || "") && !/^text\//.test(doc.mime_type || ""))
    throw new Error("потрібен текстовий файл .txt або .md");
  if ((doc.file_size || 0) > 200000) throw new Error("файл завеликий (макс. 200 КБ)");
  const f = await api(env, "getFile", { file_id: doc.file_id });
  if (!f?.ok) throw new Error("не вдалося отримати файл: " + (f?.description || "?"));
  const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
  if (!r.ok) throw new Error("не вдалося завантажити файл");
  return (await r.text()).replace(/^\uFEFF/, "").trim();
}

async function addKnowledge(env, chat, piece, replace = false, ex = {}) {
  piece = String(piece || "").trim();
  if (!piece) return say(env, chat, "Пусто — нечего добавлять.", ex);
  const cur = await env.SUPPORT_KV.get("ai:knowledge");
  const base = replace ? piece : (cur || AI_BASE_KNOWLEDGE) + "\n\n" + piece;
  if (base.length > AI_MAX_KNOWLEDGE)
    return say(env, chat, `❌ База знаний получится слишком большой (${base.length} симв., максимум ${AI_MAX_KNOWLEDGE}). Сократи текст или замени базу: /ai set info …`, ex);
  await setKnowledge(env, base);
  return say(env, chat, `✅ ${replace ? "База знаний заменена" : "Добавлено в базу знаний"} (+${piece.length} симв., всего ${base.length}).\nПроверить: «нолик что ты знаешь о проекте?»`, ex);
}

// Команди власника в особистому чаті. true — повідомлення оброблено.
async function onOwnerAi(m, env) {
  const chat = m.chat.id;
  const text = (m.text || m.caption || "").trim();
  // у групі команди власник теж може керувати Ноликом: відповіді йдуть у ту саму гілку
  const inGroup = m.chat.type !== "private";
  const ex = inGroup ? replyTo(m) : {};
  const sayX = (t, e) => say(env, chat, t, e || ex);
  const collecting = inGroup ? null : await env.SUPPORT_KV.get("ai:collect:" + m.from.id);

  const cmd = AI_CMD_RE.exec(text);
  const legacy = /^\/aigiveinfo(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (!cmd && !legacy) {
    if (inGroup) return false;
    // режим збору довгого тексту: усе, що не команда, дописуємо в буфер
    if (collecting && m.text && !m.reply_to_message && !text.startsWith("/") && !NOLIK_RE.test(text)) {
      const buf = (collecting === "1" ? "" : collecting) + (collecting === "1" ? "" : "\n") + withStrike(m.text, m.entities);
      await env.SUPPORT_KV.put("ai:collect:" + m.from.id, buf, { expirationTtl: 1800 });
      await sayX(`📥 Принял (${buf.length} симв.). Ещё текст — или /ai done (для ТЗ — /tz done), чтобы сохранить.`, ex);
      return true;
    }
    if (collecting && m.document) {
      try {
        const t = await readTextDocument(env, m.document);
        const buf = (collecting === "1" ? "" : collecting + "\n") + t;
        await env.SUPPORT_KV.put("ai:collect:" + m.from.id, buf, { expirationTtl: 1800 });
        await sayX(`📥 Файл принят (${buf.length} симв.). /ai done (для ТЗ — /tz done) — сохранить.`, ex);
      } catch (e) { await sayX("❌ " + e.message, ex); }
      return true;
    }
    const q = NOLIK_RE.exec(text);
    if (q && m.text) { await replyNolik(m, env, q[1].trim()); return true; }
    return false;
  }

  const arg = ((cmd ? cmd[1] : "give info " + (legacy[1] || "")) || "").trim();
  let r;
  if (!(await isBoss(m, env)) && /^(set\s*info|(reset|clear)\s*info|model\b|on$|off$)/i.test(arg)) {
    await sayX("⛔ Це може тільки власник або зам.");
    return true;
  }
  if ((r = /^(?:give\s*info|add\s*info|info\s*add|дай\s*инфо|додай)(?:\s+([\s\S]*))?$/i.exec(arg))) {
    if (m.document) {
      try { await addKnowledge(env, chat, await readTextDocument(env, m.document), false, ex); }
      catch (e) { await sayX("❌ " + e.message, ex); }
      return true;
    }
    const replied = m.reply_to_message;
    const piece = (r[1] || "").trim() || (replied ? (replied.text || replied.caption || "") : "");
    if (!piece && replied?.document) {
      try { await addKnowledge(env, chat, await readTextDocument(env, replied.document), false, ex); }
      catch (e) { await sayX("❌ " + e.message, ex); }
      return true;
    }
    if (!piece && inGroup) {
      await sayX("Довгий текст або файл завантажуй в особистих повідомленнях бота: /ai give info", ex);
      return true;
    }
    if (!piece) {
      await env.SUPPORT_KV.put("ai:collect:" + m.from.id, "1", { expirationTtl: 1800 });
      await sayX("📝 Жду текст для Нолика. Отправляй сообщения или файл .txt/.md — длинный текст Telegram сам разобьёт на части, это ок.\n\nКогда всё — /ai done. Отмена — /ai cancel.", ex);
      return true;
    }
    await addKnowledge(env, chat, piece, false, ex);
    return true;
  }
  if (/^done$/i.test(arg)) {
    const target = await env.SUPPORT_KV.get("collect:target:" + m.from.id);
    await Promise.all([env.SUPPORT_KV.delete("ai:collect:" + m.from.id), env.SUPPORT_KV.delete("collect:target:" + m.from.id)]);
    if (!collecting || collecting === "1") { await sayX("Нечего сохранять — текст не получен."); return true; }
    if (target === "tz") { await setTzFromText(env, chat, collecting); return true; }
    await addKnowledge(env, chat, collecting, false, ex);
    return true;
  }
  if (/^cancel$/i.test(arg)) { await env.SUPPORT_KV.delete("ai:collect:" + m.from.id); await sayX("Отменено.", ex); return true; }
  if ((r = /^set\s*info(?:\s+([\s\S]*))?$/i.exec(arg))) {
    if (m.document) {
      try { await addKnowledge(env, chat, await readTextDocument(env, m.document), true, ex); }
      catch (e) { await sayX("❌ " + e.message, ex); }
      return true;
    }
    if (!r[1]) { await sayX("Так: /ai set info текст (или файл .txt с этой подписью)", ex); return true; }
    await addKnowledge(env, chat, r[1], true, ex);
    return true;
  }
  if (/^(?:show\s*)?info$/i.test(arg)) {
    const k = await getKnowledge(env);
    await sayX(`📚 База знаний Нолика (${k.length} симв.):`, ex);
    for (let i = 0; i < k.length; i += 3800) await sayX(k.slice(i, i + 3800), ex);
    return true;
  }
  if (/^(?:reset|clear)\s*info$/i.test(arg)) {
    await env.SUPPORT_KV.delete("ai:knowledge");
    await sayX("🗑 База знаний сброшена до базовой. Загрузить заново: /ai give info", ex);
    return true;
  }
  if (/^ping$/i.test(arg)) {
    await api(env, "sendChatAction", Object.assign({ chat_id: chat, action: "typing" }, ex.message_thread_id ? { message_thread_id: ex.message_thread_id } : {}));
    await sayX(await pingModels(env), ex);
    return true;
  }
  if (/^bans?$/i.test(arg)) {
    const bans = await listBans(env);
    await sayX(bans.length
      ? "🚫 Бан-лист Нолика:\n" + bans.map((b) => `• ${b.name || "?"}${b.username ? " @" + b.username : ""} — ID ${b.id}`).join("\n") + "\n\nРозбанити: /ai unban ID або @username"
      : "Бан-лист Нолика порожній.");
    return true;
  }
  if ((r = /^(unban|ban)\s+(@?[\w\d-]+)$/i.exec(arg))) {
    let id = r[2];
    if (id.startsWith("@") || !/^-?\d+$/.test(id)) {
      const uname = id.replace(/^@/, "").toLowerCase();
      const hit = (await listBans(env)).find((b) => (b.username || "").toLowerCase() === uname);
      if (!hit) { await sayX("Не знайшов такого username у бан-листі. Вкажи числовий ID."); return true; }
      id = hit.id;
    }
    if (r[1].toLowerCase() === "unban") { await unbanUser(env, id); await sayX(`✅ ID ${id} розбанено, попередження обнулено.`); }
    else { await banUser(env, id, { name: "вручну" }); await sayX(`🚫 ID ${id} у бан-листі Нолика.`); }
    return true;
  }
  if ((r = /^words?(?:\s+(add|del|remove|clear)\s*([\s\S]*))?$/i.exec(arg))) {
    let words = await getExtraWords(env);
    const list = (r[2] || "").split(/[,\n]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    const op = (r[1] || "").toLowerCase();
    if (op === "add") words = await setExtraWords(env, [...words, ...list]);
    else if (op === "del" || op === "remove") words = await setExtraWords(env, words.filter((w) => !list.includes(w)));
    else if (op === "clear") words = await setExtraWords(env, []);
    await sayX("🔑 Додаткові слова теми (крім вбудованих):\n" + (words.join(", ") || "немає") +
      "\n\nСлово ловиться як початок: «котик» спрацює і на «котики», «котиків».\n/ai words add слово1, слово2 — додати\n/ai words del слово — прибрати\n/ai words clear — очистити");
    return true;
  }
  if (/^status$/i.test(arg)) {
    const me = await api(env, "getMe", {});
    const priv = me?.result?.can_read_all_group_messages;
    const note = priv === false
      ? "\n\n⚠️ Telegram: у бота ввімкнено Privacy mode — у групі він бачить лише команди (/ai), а звичайні повідомлення «Нолик, …» до нього НЕ доходять.\nВиправлення: @BotFather → /mybots → бот → Bot Settings → Group Privacy → Turn off, потім прибрати бота з групи й додати знову (або зробити його адміном групи)."
      : priv === true ? "\n\n👁 Бачить усі повідомлення групи: так" : "";
    await sayX((await aiStatusText(env, await getModelGroupId(env))) + note);
    return true;
  }
  if (/^off$/i.test(arg)) { await env.SUPPORT_KV.put("ai:off", "1"); await sayX("⏸ Нолик выключен для группы. /ai on — включить."); return true; }
  if (/^on$/i.test(arg)) { await env.SUPPORT_KV.delete("ai:off"); await sayX("✅ Нолик включён."); return true; }
  if (/^new$/i.test(arg)) { await resetAiHistory(env, `${chat}:${m.from.id}`); await sayX("🔄 Новая беседа."); return true; }
  if ((r = /^model(?:\s+(\S+))?$/i.exec(arg))) {
    if (!r[1]) { await env.SUPPORT_KV.delete("ai:model"); await sayX(`Модель: стандартная (${AI_DEFAULT_MODEL}).`); return true; }
    if (!/^@(cf|hf)\/[\w.\-]+\/[\w.\-]+$/.test(r[1])) { await sayX("❌ Формат: /ai model @cf/автор/модель"); return true; }
    await env.SUPPORT_KV.put("ai:model", r[1], ex);
    await sayX(`✅ Модель: ${r[1]}. Если не ответит — возьмётся резервная.`, ex);
    return true;
  }
  // усе інше після /ai — питання Нолику
  await replyNolik(m, env, arg);
  return true;
}

// ===== Реєстр моделей і ТЗ (src/models.js) =====

function authorOf(m) {
  return m.from?.username ? "@" + m.from.username : [m.from?.first_name, m.from?.last_name].filter(Boolean).join(" ") || "?";
}

// Після рендеру: записати в реєстр і спитати автора, що це за модель
async function askAboutModels(m, env, done) {
  const toAsk = await registerRendered(env, m, done);
  for (const e of toAsk.slice(0, 6)) {
    const sent = await say(env, m.chat.id,
      `🧾 ${authorOf(m)}, що це за модель — ${e.file}?\nВідповідай (Reply) на це повідомлення кількома словами, наприклад «каска для М4». Я зіставлю її з ТЗ.`,
      replyTo(m));
    if (sent?.ok) await saveAsk(env, m.chat.id, sent.result.message_id, { key: e.key, file: e.file, authorId: m.from?.id || null });
  }
}

async function postTzUpdate(env, headline) {
  const raw = await env.SUPPORT_KV.get("tz:thread");
  if (!raw) return false;
  let thread = "";
  try { thread = JSON.parse(raw).thread || ""; } catch {}
  const tz = await getTz(env);
  const text = headline + (tz.items.length ? "\n\n" + formatTz(tz, { title: "📋 Нове ТЗ" }) : "");
  // старе ТЗ, яке бот присилав раніше, видаляємо, щоб у гілці було лише актуальне
  let prev = [];
  try { prev = JSON.parse((await env.SUPPORT_KV.get("tz:posted")) || "[]"); } catch {}
  for (const id of prev) await api(env, "deleteMessage", { chat_id: TEAM_GROUP_ID, message_id: id });
  const posted = [];
  for (const part of chunks(text)) {
    const r = await say(env, TEAM_GROUP_ID, part, thread ? { message_thread_id: Number(thread) } : {});
    if (r && r.ok && r.result) posted.push(r.result.message_id);
  }
  await env.SUPPORT_KV.put("tz:posted", JSON.stringify(posted));
  return true;
}

async function handleAskReply(m, env, ask) {
  if (ask.authorId && String(m.from.id) !== String(ask.authorId) && !(await isStaff(m, env))) return; // автор, власник або менеджер
  const desc = m.text.trim().slice(0, 300);
  const reg = await getRegistry(env);
  const e = reg.find((x) => x.key === ask.key);
  if (!e) return;
  e.desc = desc;
  const tz = await getTz(env);
  let reply, headline = null;
  if (!tz.items.length) {
    reply = `✅ Записав: ${e.file} — «${desc}». Моделей у реєстрі: ${reg.length}.\n(ТЗ ще не завантажене.)`;
  } else {
    await api(env, "sendChatAction", Object.assign({ chat_id: m.chat.id, action: "typing" }, threadOf(m) ? { message_thread_id: threadOf(m) } : {}));
    const { n } = await matchTz(env, tz, e.file, desc);
    const it = n ? tz.items.find((i) => i.n === n) : null;
    if (it) {
      const wasDone = it.done;
      Object.assign(it, { done: true, model: e.file, author: e.author, at: Date.now() });
      e.tz = it.n;
      await saveTz(env, tz);
      const { total, done } = tzProgress(tz);
      reply = `✅ Записав: ${e.file} — «${desc}».\nЦе пункт ТЗ №${it.n}: «${it.text}». Готово ${done} з ${total}.\nЯкщо я помилився — власник виправить: /tz undo ${it.n}`;
      if (!wasDone) headline = `🆕 Оновлення ТЗ: ✅ №${it.n} «${it.text}» — ${e.file} (${e.author})`;
    } else {
      reply = `✅ Записав: ${e.file} — «${desc}».\nУ ТЗ такого пункту не знайшов — записав як модель поза ТЗ.`;
      headline = `➕ Нова модель поза ТЗ: ${e.file} — «${desc}» (${e.author})`;
    }
  }
  await saveRegistry(env, reg);
  await dropAsk(env, m.chat.id, m.reply_to_message.message_id);
  await say(env, m.chat.id, reply, replyTo(m));
  if (headline) await postTzUpdate(env, headline);
}

// Власник пересилає в особисті старі повідомлення з моделями з гілки 3D → вони потрапляють у реєстр
async function handleForwardedModel(m, env) {
  const doc = m.document;
  const fwd = m.forward_origin || m.forward_from || m.forward_sender_name || m.forward_date;
  if (!doc || !fwd || !isRenderableUpload(doc.file_name || "")) return false;
  const o = m.forward_origin || {};
  const u = o.sender_user || m.forward_from;
  const author = u ? (u.username ? "@" + u.username : [u.first_name, u.last_name].filter(Boolean).join(" ")) :
    (o.sender_user_name || m.forward_sender_name || o.author_signature || o.sender_chat?.title || o.chat?.title || "");
  let names = [doc.file_name];
  if (/\.zip$/i.test(doc.file_name || "")) {
    try {
      if ((doc.file_size || 0) > MAX_TELEGRAM_FILE_BYTES) throw new Error("завеликий");
      const f = await api(env, "getFile", { file_id: doc.file_id });
      const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
      names = collectFiles(doc.file_name, new Uint8Array(await r.arrayBuffer())).models.map(baseName);
    } catch (e) {
      await say(env, m.chat.id, `⚠️ Не вдалося відкрити архів ${doc.file_name}: ${String(e?.message || e)}`, { reply_to_message_id: m.message_id });
      return true;
    }
  }
  const reg = await getRegistry(env);
  const added = [], linked = [];
  const src = srcOf(doc, m);
  for (const name of names) {
    const key = modelKey(name);
    if (!key) continue;
    const e = reg.find((x) => x.key === key);
    if (e) { if (!e.src) { e.src = src; linked.push(name); } continue; }
    reg.push({ key, file: name, author, authorId: u?.id || null, at: (m.forward_date || o.date || 0) * 1000 || Date.now(), tris: null, desc: "", tz: null, forwarded: true, src });
    added.push(name);
  }
  await saveRegistry(env, reg);
  await say(env, m.chat.id, added.length
    ? `➕ У реєстр: ${added.join(", ")}${author ? " (" + author + ")" : ""}. Моделей: ${reg.length}.`
    : linked.length ? `📎 Запам'ятав файл для: ${linked.join(", ")} — тепер можу його надіслати на прохання.`
    : `Вже є в реєстрі. Моделей: ${reg.length}.`, { reply_to_message_id: m.message_id });
  return true;
}

// ===== «Дай мені модельки …» в особистих (власник / менеджер) =====
var GIVE_RE = /^\s*(?:(?:нолик|нолік|nolik)[\s,.:!—–-]*)?(?:(?:будь ласка|пожалуйста|плиз|слухай|слушай)[\s,]+)?(дай|дайте|давай|скинь|скиньте|скинути|кинь|киньте|пришли|пришлите|присылай|надішли|надішліть|надсилай|відправ|відправте|отправь|отправьте|вышли|вишли|give|send)(?![\p{L}])\s*(?:(?:мені|мне|me|будь ласка|пожалуйста|плиз|ще|еще|ещё)[\s,]+)*([\s\S]*)$/iu;
var MODEL_WORD_RE = /модел|модельк|зип|zip|glb|gltf|fbx|obj\b|архів|архив|файл|3d|3д/i;

async function handleModelRequest(m, env) {
  if (m.chat.type !== "private" || !m.text || m.reply_to_message) return false;
  if (await env.SUPPORT_KV.get("ai:collect:" + m.from.id)) return false; // іде збір тексту для бази/ТЗ
  const g = GIVE_RE.exec(m.text);
  if (!g || !(await isStaff(m, env))) return false;
  const request = g[2].trim();
  const explicit = MODEL_WORD_RE.test(m.text) || /^\s*(?:нолик|нолік|nolik)/i.test(m.text);
  if (!request) {
    if (!explicit) return false;
    await say(env, m.chat.id, "Які саме? Напиши, наприклад: «дай модельки каски і стола».", { reply_to_message_id: m.message_id });
    return true;
  }
  await api(env, "sendChatAction", { chat_id: m.chat.id, action: "upload_document" });
  const { hits, missing } = await findModels(env, request);
  if (!hits.length && !explicit) return false; // схоже, це не прохання про моделі
  if (!hits.length) {
    await say(env, m.chat.id, `🔎 Таких моделей у реєстрі немає${missing.length ? ": " + missing.join(", ") : ""}.\nСписок: /models`, { reply_to_message_id: m.message_id });
    return true;
  }
  // один файл (zip) може містити кілька моделей — надсилаємо кожен файл один раз
  const files = new Map();
  const noFile = [];
  for (const e of hits) {
    if (!e.src?.file_id) { noFile.push(e.file); continue; }
    const f = files.get(e.src.file_id) || { src: e.src, models: [] };
    f.models.push(e);
    files.set(e.src.file_id, f);
  }
  let sent = 0;
  const failed = [];
  for (const f of [...files.values()].slice(0, 20)) {
    const cap = "📦 " + f.models.map((e) => e.file + (e.desc ? " — " + e.desc : "") + (e.author ? " (" + e.author + ")" : "")).join("\n📦 ");
    const r = await api(env, "sendDocument", { chat_id: m.chat.id, document: f.src.file_id, caption: cap.slice(0, 1000) });
    if (r?.ok) sent++;
    else failed.push(f.src.name || f.models[0].file);
  }
  const notes = [];
  if (files.size > 20) notes.push(`Надіслав перші 20 файлів із ${files.size}. Уточни запит, щоб отримати решту.`);
  if (noFile.length) notes.push(`📭 Є в реєстрі, але файлу в мене немає: ${noFile.join(", ")}.\nПерешли мені ці повідомлення з гілки 3D — запам'ятаю файл.`);
  if (failed.length) notes.push(`⚠️ Telegram не дав надіслати: ${failed.join(", ")}.`);
  if (missing.length) notes.push(`🔎 Не знайшов: ${missing.join(", ")}.`);
  if (notes.length || !sent) await say(env, m.chat.id, notes.join("\n\n") || "Нічого не надіслав.");
  return true;
}

async function setTzFromText(env, chat, text) {
  const items = parseTz(text);
  if (!items.length) return say(env, chat, "❌ Не знайшов жодного пункту. Кожна модель — окремим рядком.");
  // зберегти позначки виконання, якщо пункт з таким самим текстом уже був закритий
  const old = await getTz(env);
  for (const it of items) {
    const prev = old.items.find((o) => o.done && o.text.toLowerCase() === it.text.toLowerCase());
    if (prev && !it.done) Object.assign(it, { done: true, model: prev.model, author: prev.author, at: prev.at });
  }
  await saveTz(env, { items });
  const { total, done } = tzProgress({ items });
  await say(env, chat, `✅ ТЗ збережено: пунктів ${total}, готово ${done}.\nПоказати: /tz · Опублікувати в гілку ТЗ: /tz post`);
}

// /digest — ранкове зведення: показати (власник/менеджер), увімкнути/вимкнути, надіслати в групу (власник)
async function handleDigestCommands(m, env) {
  const c = /^\/digest(?:@\w+)?(?:\s+(\S+))?\s*$/i.exec((m.text || "").trim());
  if (!c || !(await isStaff(m, env))) return false;
  const ex = m.chat.type === "private" ? {} : replyTo(m);
  const arg = (c[1] || "").toLowerCase();
  if ((arg === "on" || arg === "off" || arg === "now") && !(await isBoss(m, env))) { await say(env, m.chat.id, "⛔ Це може тільки власник або зам.", ex); return true; }
  if (arg === "off") { await env.SUPPORT_KV.put("digest:off", "1"); await say(env, m.chat.id, "⏸ Ранкове зведення вимкнено. /digest on — увімкнути.", ex); return true; }
  if (arg === "on") { await env.SUPPORT_KV.delete("digest:off"); await say(env, m.chat.id, "✅ Ранкове зведення увімкнено (щодня ≈08:00 за Києвом).", ex); return true; }
  if (arg === "now") { await sendDigest(env, true); await say(env, m.chat.id, "✅ Надіслав зведення в групу.", ex); return true; }
  const today = arg === "today";
  await say(env, m.chat.id, await buildDigest(env, today ? kyivToday() : undefined), ex);
  return true;
}

function kyivToday() {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
  catch { return new Date(Date.now() + 2 * 3600 * 1000).toISOString().slice(0, 10); }
}

// Надіслати зведення в групу команди (за розкладом або /digest now)
async function sendDigest(env, force = false) {
  if (!force && (await env.SUPPORT_KV.get("digest:off"))) return;
  const [reg, tz] = await Promise.all([getRegistry(env), getTz(env)]);
  if (!reg.length && !tz.items.length) return; // ще нічого рахувати
  const thread = await digestThread(env);
  const text = await buildDigest(env);
  for (const part of chunks(text)) await say(env, TEAM_GROUP_ID, part, thread ? { message_thread_id: Number(thread) } : {});
}

// /tz і /models. Перегляд — усім у групі команди; зміни — тільки власнику.
async function handleTzCommands(m, env) {
  const text = (m.text || m.caption || "").trim();
  const c = /^\/(tz|models)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (!c) return false;
  const chat = m.chat.id;
  const ex = m.chat.type === "private" ? {} : replyTo(m);
  const sayX = (t) => say(env, chat, t, ex);
  const owner = await isStaff(m, env); // власник або менеджер
  const cmd = c[1].toLowerCase();
  const arg = (c[2] || "").trim();
  let r;

  if (cmd === "models") {
    const reg = await getRegistry(env);
    if (owner && (r = /^add\s+([\s\S]+)$/i.exec(arg))) {
      const names = r[1].split(/[,\n]+/).map((x) => x.trim()).filter(Boolean);
      let added = 0;
      for (const name of names) {
        const key = modelKey(name);
        if (!key || reg.some((x) => x.key === key)) continue;
        reg.push({ key, file: name, author: "", authorId: null, at: Date.now(), tris: null, desc: "", tz: null, manual: true });
        added++;
      }
      await saveRegistry(env, reg);
      await sayX(`✅ Додано ${added}. Моделей у реєстрі: ${reg.length}.`);
      return true;
    }
    if (owner && (r = /^del\s+(.+)$/i.exec(arg))) {
      const key = modelKey(r[1]);
      const left = reg.filter((x) => x.key !== key);
      await saveRegistry(env, left);
      await sayX(left.length < reg.length ? `🗑 Видалено. Моделей: ${left.length}.` : "Не знайшов такої моделі.");
      return true;
    }
    const lines = reg.slice(-60).map((e) => `• ${e.file}${e.desc ? " — " + e.desc : ""}${e.author ? " (" + e.author + ")" : ""}${e.tz ? " · ТЗ №" + e.tz : ""}`);
    const body = `🧊 Моделей у реєстрі: ${reg.length}` + (reg.length > 60 ? " (показані останні 60)" : "") + "\n\n" + (lines.join("\n") || "Поки порожньо — моделі додаються автоматично після рендеру в гілці 3D.");
    for (const part of chunks(body)) await sayX(part);
    return true;
  }

  // /tz
  if (!arg || !owner) {
    for (const part of chunks(formatTz(await getTz(env)))) await sayX(part);
    return true;
  }
  const tz = await getTz(env);
  if ((r = /^set(?:\s+([\s\S]*))?$/i.exec(arg))) {
    // беремо текст разом із закресленнями (Telegram передає їх окремо, як entities)
    const full = withStrike(m.text || m.caption || "", m.entities || m.caption_entities);
    let src = (/^\/tz(?:@\w+)?\s+set(?:\s+([\s\S]*))?$/i.exec(full.trim())?.[1] || "").trim();
    try {
      if (!src && m.document) src = await readTextDocument(env, m.document);
      const rm = m.reply_to_message;
      if (!src && rm) src = rm.text ? withStrike(rm.text, rm.entities) : (rm.document ? await readTextDocument(env, rm.document) : "");
    } catch (e) { await sayX("❌ " + e.message); return true; }
    if (!src) {
      if (m.chat.type !== "private") { await sayX("Список ТЗ завантажуй в особистих повідомленнях бота: /tz set"); return true; }
      await env.SUPPORT_KV.put("ai:collect:" + m.from.id, "1", { expirationTtl: 1800 });
      await env.SUPPORT_KV.put("collect:target:" + m.from.id, "tz", { expirationTtl: 1800 });
      await sayX("📝 Чекаю список ТЗ: надсилай повідомлення або файл .txt/.md. Кожна модель — окремим рядком, розділи — рядком із «:» в кінці.\nКоли все — /tz done. Скасувати — /ai cancel.");
      return true;
    }
    await setTzFromText(env, chat, src);
    return true;
  }
  if (/^done$/i.test(arg)) { // кінець збору тексту
    const buf = await env.SUPPORT_KV.get("ai:collect:" + m.from.id);
    await Promise.all([env.SUPPORT_KV.delete("ai:collect:" + m.from.id), env.SUPPORT_KV.delete("collect:target:" + m.from.id)]);
    if (!buf || buf === "1") { await sayX("Нічого зберігати — текст не отримано."); return true; }
    await setTzFromText(env, chat, buf);
    return true;
  }
  if ((r = /^add\s+([\s\S]+)$/i.exec(arg))) {
    const extra = parseTz(r[1]);
    for (const it of extra) tz.items.push({ ...it, n: tz.items.length + 1 });
    await saveTz(env, tz);
    await sayX(`✅ Додано пунктів: ${extra.length}. Усього: ${tz.items.length}.`);
    return true;
  }
  if ((r = /^(done|undo|del)\s+(\d+)(?:\s+(.+))?$/i.exec(arg))) {
    const n = Number(r[2]);
    const it = tz.items.find((i) => i.n === n);
    if (!it) { await sayX(`Немає пункту №${n}.`); return true; }
    const op = r[1].toLowerCase();
    if (op === "done") Object.assign(it, { done: true, model: r[3] || it.model || "", at: Date.now() });
    if (op === "undo") { it.done = false; delete it.model; delete it.author; }
    if (op === "del") { tz.items = tz.items.filter((i) => i.n !== n); tz.items.forEach((i, k) => { i.n = k + 1; }); }
    await saveTz(env, tz);
    const { total, done } = tzProgress(tz);
    await sayX(`✅ Готово. ТЗ: ${done} з ${total}.`);
    if (op === "done") await postTzUpdate(env, `🆕 Оновлення ТЗ: ✅ №${n} «${it.text}»${it.model ? " — " + it.model : ""}`);
    return true;
  }
  if (/^post$/i.test(arg)) {
    const ok = await postTzUpdate(env, "📌 Актуальне ТЗ");
    await sayX(ok ? "✅ Опубліковано в гілку ТЗ." : "Гілку ТЗ не задано: надішли /settz у потрібній гілці групи.");
    return true;
  }
  if (/^clear$/i.test(arg)) {
    if (!(await isBoss(m, env))) { await sayX("⛔ Очистити ТЗ може тільки власник або зам."); return true; }
    await saveTz(env, { items: [] }); await sayX("🗑 ТЗ очищено."); return true;
  }
  await sayX("Команди ТЗ: /tz · /tz set [текст або файл] · /tz add … · /tz done N [файл] · /tz undo N · /tz del N · /tz post · /tz clear");
  return true;
}

// ===== 3D-рендер =====
async function getModelGroupId(env) {
  return TEAM_GROUP_ID;
}

function isOwner(m) {
  return String(m?.from?.id) === ADMIN_CHAT_ID;
}

// ===== Ролі: власник, зам власника, керівник розробки =====
// керівник розробки зберігається під старим ключем role:manager (сумісність)
var ROLES = {
  lead: { key: "role:manager", title: "керівник розробки", icon: "🛠" },
  deputy: { key: "role:deputy", title: "зам власника", icon: "🤝" }
};
async function getRole(env, role) {
  try { return JSON.parse(await env.SUPPORT_KV.get(ROLES[role].key)); } catch { return null; }
}
async function getManager(env) { return getRole(env, "lead"); }
async function hasRole(m, env, role) {
  m._roles = m._roles || {};
  if (m._roles[role] !== undefined) return m._roles[role];
  const r = await getRole(env, role);
  return (m._roles[role] = !!(r && m?.from?.id && String(r.id) === String(m.from.id)));
}
async function isManager(m, env) { return hasRole(m, env, "lead"); }
async function isDeputy(m, env) { return hasRole(m, env, "deputy"); }
// власник або зам — «старші» права (налаштування, вимкнення Нолика, керівник)
async function isBoss(m, env) {
  return isOwner(m) || (await isDeputy(m, env));
}
// власник, зам або керівник — без лімітів, попереджень, керують Ноликом/ТЗ/реєстром
async function isStaff(m, env) {
  return isOwner(m) || (await isDeputy(m, env)) || (await isManager(m, env));
}

var MANAGER_HELP = "🛠 Ти — керівник розробки No Longer Watching.\n\n" +
  "🤖 Нолик (у групі команди і тут, в особистих):\n" +
  "• «нолик питання» або /ai питання — без лімітів і попереджень.\n" +
  "• /ai give info текст — дописати інформацію про проєкт (довгий текст: /ai give info → повідомлення → /ai done).\n" +
  "• /ai info — база знань · /ai status · /ai ping · /ai words add слово.\n" +
  "• /ai bans · /ai ban ID · /ai unban ID — модерація Нолика.\n\n" +
  "📋 ТЗ і реєстр моделей:\n" +
  "• /tz — показати · /tz set — завантажити (текст, файл або повідомлення → /tz done).\n" +
  "• /tz add … · /tz done N [файл] · /tz undo N · /tz del N · /tz post.\n" +
  "• /models · /models add Назва1, Назва2 · /models del Назва.\n" +
  "• Перешли сюди старі повідомлення з моделями з гілки 3D — додам у реєстр.\n" +
  "• «Дай модельки каски і стола» — просто текстом: знайду й надішлю файли.\n" +
  "• На питання «що це за модель?» після рендеру можеш відповідати й ти.\n" +
  "• /digest — ранкове зведення зараз (/digest today — за сьогодні).\n" +
  "• /topics — гілки групи · /topic опис текст (у гілці) — змінити опис.\n\n" +
  "Тільки власник або зам: налаштування груп і гілок, заміна/скидання бази знань, модель AI, вимкнення Нолика, призначення ролей. Тільки власник: промо, розсилки.";

var DEPUTY_HELP = MANAGER_HELP.replace("🛠 Ти — керівник розробки No Longer Watching.", "🤝 Ти — зам власника No Longer Watching.").split("\n\nТільки власник або зам:")[0] +
  "\n\n🤝 Права зама (понад керівника):\n" +
  "• /ai set info текст — замінити всю базу · /ai reset info · /ai model … · /ai off|on.\n" +
  "• /tz clear · /digest on|off|now.\n" +
  "• У групі команди: /settz, /setdigest, /setmodelgroup (у потрібній гілці), /chatid, /modelstatus.\n" +
  "• /setlead — Reply на повідомлення людини в групі (або /setlead ID) · /unsetlead · /roles.\n\n" +
  "Тільки власник: промо, розсилки, звернення користувачів, призначення зама.";

function realReplyTarget(m) {
  const r = m.reply_to_message;
  if (!r || !r.from) return null;
  // у форумі «відповідь» на корінь гілки — це не справжній Reply
  if (m.is_topic_message && r.message_id === m.message_thread_id) return null;
  if (r.from.is_bot) return null;
  return r.from;
}

async function setRole(env, role, u) {
  const info = { id: String(u.id), name: [u.first_name, u.last_name].filter(Boolean).join(" ") || "—", username: u.username || null, at: Date.now() };
  await env.SUPPORT_KV.put(ROLES[role].key, JSON.stringify(info));
  // одна людина — одна роль
  for (const other of Object.keys(ROLES)) {
    if (other === role) continue;
    const o = await getRole(env, other);
    if (o && String(o.id) === info.id) await env.SUPPORT_KV.delete(ROLES[other].key);
  }
  return info;
}
function managerLabel(mg) {
  return mg ? `${mg.name}${mg.username ? " @" + mg.username : ""} (ID ${mg.id})` : "не призначено";
}
async function rolesText(env) {
  const [d, l] = await Promise.all([getRole(env, "deputy"), getRole(env, "lead")]);
  return `👥 Ролі No Longer Watching\n\n👑 Власник: ID ${ADMIN_CHAT_ID}\n🤝 Зам власника: ${managerLabel(d)}\n🛠 Керівник розробки: ${managerLabel(l)}`;
}

// Ролі: /setlead /unsetlead /setdeputy /unsetdeputy /roles (+ старі /setmanager, /set manager, /unset manager)
// Зама призначає тільки власник; керівника — власник або зам.
var ROLE_CMD_RE = /^\/(?:(set|unset|remove|del|зняти|снять)[\s_]?(manager|lead|dev|deputy|zam|керівник\S*|руководител\S*|зам\S*|заступник\S*)|(manager|lead|deputy|zam|roles|team))(?:@\w+)?(?:\s+(\S+))?\s*$/i;
async function handleManagerCommands(m, env) {
  const text = (m.text || "").trim();
  const c = ROLE_CMD_RE.exec(text);
  if (!c || !(await isStaff(m, env))) return false;
  const ex = m.chat.type === "private" ? {} : replyTo(m);
  const sayX = (t) => say(env, m.chat.id, t, ex);
  if (c[3]) { await sayX(await rolesText(env)); return true; }
  const role = /^(deputy|zam|зам|заступ)/i.test(c[2]) ? "deputy" : "lead";
  const R = ROLES[role];
  const can = role === "deputy" ? isOwner(m) : await isBoss(m, env);
  if (!can) { await sayX(role === "deputy" ? "⛔ Зама призначає і знімає тільки власник." : "⛔ Керівника призначає і знімає власник або зам."); return true; }
  if (!/^set$/i.test(c[1])) {
    const old = await getRole(env, role);
    await env.SUPPORT_KV.delete(R.key);
    await sayX(old ? `✅ ${managerLabel(old)} більше не ${R.title}.` : `${R.title[0].toUpperCase() + R.title.slice(1)} й так не було.`);
    if (old) await say(env, old.id, `ℹ️ Тебе знято з ролі «${R.title}» у боті No Longer Watching.`);
    return true;
  }
  // set: Reply на повідомлення людини або /setlead ID
  let u = realReplyTarget(m);
  if (!u && c[4] && /^\d+$/.test(c[4])) {
    const users = await getUsersList(env);
    const known = users[c[4]] || {};
    u = { id: c[4], first_name: known.name || "", username: known.username || null };
  }
  const cmdName = role === "deputy" ? "/setdeputy" : "/setlead";
  if (!u) { await sayX(`Відповідай (Reply) командою ${cmdName} на повідомлення людини в групі або напиши ${cmdName} ID.`); return true; }
  if (String(u.id) === ADMIN_CHAT_ID) { await sayX("Це власник 🙂"); return true; }
  const info = await setRole(env, role, u);
  await activate(env, info.id);
  await unbanUser(env, info.id);
  await sayX(`✅ ${managerLabel(info)} — тепер ${R.icon} ${R.title}.\nКоманди — в особистих повідомленнях бота: /help`);
  await say(env, info.id, role === "deputy" ? DEPUTY_HELP : MANAGER_HELP); // якщо людина ще не запускала бота — не дійде
  return true;
}

function replyTo(m) {
  const extra = { reply_to_message_id: m.message_id, allow_sending_without_reply: true };
  if (m.is_topic_message && m.message_thread_id) extra.message_thread_id = m.message_thread_id;
  return extra;
}

// ===== Гілки групи: /topics, /topic =====
async function handleTopicCommands(m, env) {
  const text = (m.text || "").trim();
  const c = /^\/(topics|topic)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (!c) return false;
  const inGroup = String(m.chat.id) === TEAM_GROUP_ID;
  const ex = inGroup ? Object.assign({ reply_to_message_id: m.message_id }, threadOf(m) ? { message_thread_id: Number(threadOf(m)) } : {}) : {};
  const sayX = (t) => say(env, m.chat.id, t, Object.assign({ disable_web_page_preview: true }, ex));
  const staff = await isStaff(m, env);
  const arg = (c[2] || "").trim();
  const showAll = async () => {
    const list = await topicList(env, await topicExtra(env));
    const lines = list.map((t) => `• ${t.name} — ${t.desc || "без опису"}\n  ${t.link}`);
    for (const part of chunks("🗂 Гілки групи команди:\n\n" + lines.join("\n") +
      (staff ? "\n\nНемає якоїсь гілки? Напиши в ній /topic. Свій опис: /topic опис текст (у гілці)." : ""))) await sayX(part);
  };
  if (c[1].toLowerCase() === "topics" || !inGroup) { await showAll(); return true; }
  if (!staff) { await showAll(); return true; }
  const id = threadOf(m) || "1";
  const t = topicFromMessage(m);
  const name = t?.name || (id === "1" ? "General" : "");
  let r;
  if ((r = /^(?:опис|desc|описание)\s+([\s\S]+)$/i.exec(arg))) {
    await setTopicDesc(env, id, name, r[1].trim().slice(0, 300));
    await sayX(`✅ Опис гілки${name ? " «" + name + "»" : ""} збережено. Нолик тепер підказуватиме по ній.`);
  } else if (/^(?:del|delete|видалити|удалить)$/i.test(arg)) {
    await dropTopic(env, id);
    await sayX("🗑 Гілку прибрано зі списку Нолика.");
  } else {
    const cur = (await topicList(env, await topicExtra(env))).find((x) => x.id === id);
    await sayX(cur ? `🗂 «${cur.name}» — ${cur.desc || "без опису"}\n${cur.link}\nЗмінити опис: /topic опис текст` : "Не бачу назви цієї гілки — напиши тут ще одне повідомлення, і я її запам'ятаю.");
  }
  return true;
}

// Гілка (topic) форуму, у якій працює рендер. Порожньо = уся група.
async function getModelThreadId(env) {
  // гілка, збережена колись в іншій групі, тут не діє
  const g = await env.SUPPORT_KV.get("model:group");
  if (g && g !== TEAM_GROUP_ID) return "";
  return (await env.SUPPORT_KV.get("model:thread")) || "";
}

function threadOf(m) {
  return m.is_topic_message && m.message_thread_id ? String(m.message_thread_id) : "";
}

// Команди, які працюють у будь-якій групі (лише від власника) — щоб налаштувати рендер-групу
async function maybeHandleGroupSetup(m, env) {
  const text = (m.text || "").trim();
  if (!/^\/(setmodelgroup|chatid|modelstatus|settz|setdigest)(@\w+)?(\s|$)/i.test(text)) return false;
  if (!isOwner(m) && !(String(m.chat.id) === TEAM_GROUP_ID && (await isDeputy(m, env)))) return false;
  // У чужих групах — повна тиша: нічого не пишемо і не показуємо жодних ID
  if (String(m.chat.id) !== TEAM_GROUP_ID) return true;
  if (/^\/chatid/i.test(text)) {
    await say(env, m.chat.id, `ID цього чату: ${m.chat.id}`, replyTo(m));
    return true;
  }
  if (/^\/setdigest/i.test(text)) {
    await env.SUPPORT_KV.put("digest:thread", JSON.stringify({ thread: threadOf(m) }));
    await say(env, m.chat.id, "✅ Сюди щоранку (≈08:00 за Києвом) приходитиме зведення: нові моделі за вчора, прогрес ТЗ, що лишилося.\n/digest — подивитися зараз.", replyTo(m));
    return true;
  }
  if (/^\/settz/i.test(text)) {
    await env.SUPPORT_KV.put("tz:thread", JSON.stringify({ thread: threadOf(m) }));
    await say(env, m.chat.id, "✅ Сюди я надсилатиму оновлене ТЗ, коли модель із реєстру закриває пункт.\n/tz — показати ТЗ зараз.", replyTo(m));
    return true;
  }
  if (/^\/setmodelgroup/i.test(text)) {
    await env.SUPPORT_KV.put("model:group", TEAM_GROUP_ID);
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
  await bumpRenderStat(env, !!summary?.ok).catch(() => {});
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
    return say(env, m.chat.id, "🧊 Надішли файл .glb / .gltf / .obj / .stl або .zip з моделями (до 20 МБ) — я відрендерю його з 4 ракурсів.\n\nУ .zip можна класти текстури, .bin і .mtl — вони підхопляться.\n\nПісля рендеру я спитаю, що це за модель: відповідай Reply-єм — запишу в реєстр і зіставлю з ТЗ.\n\n/status — статус рендеру · /models — реєстр моделей · /tz — ТЗ.", replyTo(m));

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
  const done = []; // успішно відрендерені — для реєстру моделей
  const sendResult = async (path, jpeg, info, how, warnings = [], texImages = null) => {
    let caption = captionFor(path, info) + "\n↖ перспектива · ↗ спереду · ↙ збоку · ↘ згори";
    if (warnings.length) caption += "\n\n" + warnings.slice(0, 4).map((w) => (w.startsWith("приховано") ? "ℹ️ " : "⚠️ ") + w).join("\n");
    const sent = await sendPhotoBuffer(env, m.chat.id, m.message_id, jpeg, caption.slice(0, 1020), threadOf(m));
    if (sent?.ok) {
      rendered++;
      // перевірка придатності для гри: точні перевірки + коротка порада AI
      let check = null;
      try {
        const res = checkModel(path, collected.files, info);
        if (texImages?.length) {
          await stage("перевірка написів на текстурах");
          finalizeCheck(res, await scanTextureText(env, texImages).catch(() => []));
        }
        check = res.verdict;
        await say(env, m.chat.id, formatCheck(res, await aiAdvice(env, res)), replyTo(m));
      } catch (e) { console.error("model check failed", e); }
      done.push({ path, info, check });
    }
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
    await sendResult(path, res.jpeg, res.info, "у воркері", res.warnings, res.texImages);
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
          if (res.sent) { rendered++; done.push({ path, info: res.info }); report.how = "браузер"; return; }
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
  await askAboutModels(m, env, done).catch((e) => console.error("registry error", e));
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

  if (m.text && /^\/start(@\w+)?\s+nolik(\s|$)/i.test(m.text.trim()))
    return say(env, m.chat.id, "✅ Нолик активовано! Тепер він відповідатиме тобі в групі команди.\n\nПитання — тільки про No Longer Watching. За безглузді запити — попередження, після " + AI_MAX_WARNS + " з " + AI_MAX_WARNS + " Нолик перестає тобі відповідати.");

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

  if (mode === "ai") { // старий режим публічного AI — більше не існує
    await env.SUPPORT_KV.delete("mode:" + uid);
    return say(env, m.chat.id, CONFIG.choose, menu());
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

async function onAdminTop(m, env) {
  const text = (m.text || "").trim();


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
  // щоденний запуск (wrangler.toml → [triggers] crons): ранкове зведення в групу команди
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendDigest(env).catch((e) => console.error("digest error", e)));
  },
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
    // waitUntil — щоб обробка (AI, рендер) не обірвалася, якщо Telegram перестане чекати
    const job = handle(update, env, ctx).catch((e) => console.error("handler error", e));
    ctx.waitUntil(job);
    await job;
    return new Response("ok");
  }
};