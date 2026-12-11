// Карта гілок (topics) форуму групи команди: бот сам запам'ятовує назви гілок
// з повідомлень і знає, що в кожній лежить, — щоб Нолик міг підказати, куди дивитися.

const KEY = "topics:map";
const GROUP_INTERNAL = "5618086920"; // -1005618086920 без «-100» → для посилань t.me/c/…

export function topicLink(id) {
  return `https://t.me/c/${GROUP_INTERNAL}/${id || 1}`;
}

// Стандартні описи за назвою гілки (перше збігання виграє). Власник може перезаписати: /topic опис …
const TZ_RE = /тех|тз\b|т\.з|завдан|задан/i;
const M3D_RE = /3d|3д|модел/i;
const DEFAULTS = [
  [(n) => /озвуч|voice/i.test(n), "ТЗ з озвучки — поки не використовується (акторів озвучки ще немає)"],
  [(n) => /поточн|текущ|актуальн/i.test(n) || (TZ_RE.test(n) && M3D_RE.test(n)), "поточне тех. завдання для 3D-моделерів"],
  [(n) => TZ_RE.test(n), "старе ТЗ — неактуальна гілка (буде видалена)"],
  [(n) => M3D_RE.test(n), "кидати сюди 3D-моделі .glb/.zip, бот рендерить і перевіряє"],
  [(n) => /текстур/i.test(n), "текстури; зараз використовуються лише частково"],
  [(n) => /аватар/i.test(n), "неактуально, нікому не потрібні"],
  [(n) => /особист|личност|персонаж|характер/i.test(n), "тут дивитися, які персонажі і їхні характери"],
  [(n) => /спойлер|кадр/i.test(n), "спойлери, кадри зі сцен і т.д."],
  [(n) => /пропозиц|предлож|іде[яї]|иде[яи]/i.test(n), "запропонувати свою ідею"],
  [(n) => /важл|важн|оголош|объяв|правил/i.test(n), "оголошення, правила розробників"],
  [(n) => /оф-?топ|офф|offtop|флуд/i.test(n), "спілкування не по грі, внутрішнє між розробниками"],
  [(n) => /general|загальн|основн|общ/i.test(n), "спілкування по грі"]
];

function defaultDesc(name) {
  for (const [ok, d] of DEFAULTS) if (ok(name)) return d;
  return "";
}

export async function getTopics(env) {
  try { return JSON.parse((await env.SUPPORT_KV.get(KEY)) || "{}"); } catch { return {}; }
}

async function saveTopics(env, map) {
  await env.SUPPORT_KV.put(KEY, JSON.stringify(map));
}

// Витягнути назву гілки з будь-якого повідомлення групи
export function topicFromMessage(m) {
  if (m.forum_topic_created && m.message_thread_id) return { id: String(m.message_thread_id), name: m.forum_topic_created.name };
  if (m.forum_topic_edited?.name && m.message_thread_id) return { id: String(m.message_thread_id), name: m.forum_topic_edited.name };
  const root = m.reply_to_message;
  if (m.is_topic_message && m.message_thread_id && root?.forum_topic_created && String(root.message_id) === String(m.message_thread_id))
    return { id: String(m.message_thread_id), name: root.forum_topic_created.name };
  return null;
}

// Викликається на кожне повідомлення групи команди; KV пишемо лише коли щось змінилось
export async function learnTopic(env, m) {
  const t = topicFromMessage(m);
  if (!t || !t.name) return;
  const map = await getTopics(env);
  const cur = map[t.id];
  if (cur && cur.name === t.name) return;
  map[t.id] = Object.assign({}, cur, { name: t.name, at: Date.now() });
  await saveTopics(env, map);
}

export async function setTopicDesc(env, id, name, desc) {
  const map = await getTopics(env);
  map[id] = Object.assign({}, map[id], { name: name || map[id]?.name || (id === "1" ? "General" : "Гілка " + id), desc, at: Date.now() });
  await saveTopics(env, map);
}

export async function dropTopic(env, id) {
  const map = await getTopics(env);
  delete map[id];
  await saveTopics(env, map);
}

// Усі відомі гілки з описами (General є завжди)
export async function topicList(env, extra = {}) {
  const map = await getTopics(env);
  if (!map["1"]) map["1"] = { name: "General" };
  const out = [];
  for (const [id, t] of Object.entries(map)) {
    let desc = t.desc || "";
    if (!desc && extra.tzThread === id) desc = "поточне тех. завдання для 3D-моделерів (бот публікує тут актуальне ТЗ)";
    if (!desc && extra.modelThread === id) desc = "кидати сюди 3D-моделі .glb/.zip, бот рендерить і перевіряє";
    if (!desc) desc = defaultDesc(t.name);
    out.push({ id, name: t.name, desc, link: topicLink(id) });
  }
  return out.sort((a, b) => Number(a.id) - Number(b.id));
}

export async function topicExtra(env) {
  const [tz, mt] = await Promise.all([env.SUPPORT_KV.get("tz:thread"), env.SUPPORT_KV.get("model:thread")]);
  let tzThread = "";
  try { tzThread = String(JSON.parse(tz || "{}").thread || ""); } catch {}
  return { tzThread, modelThread: mt || "" };
}

export async function topicsForAi(env) {
  const list = await topicList(env, await topicExtra(env));
  if (!list.length) return "";
  return "\n\nГИЛКИ (ТЕМЫ) РАБОЧЕЙ ГРУППЫ — что где лежит (бот обновляет сам). Если спрашивают, где что посмотреть или куда что скинуть, " +
    "назови гилку и дай её ссылку как есть:\n" +
    list.map((t) => `- «${t.name}»: ${t.desc || "назначение не указано"} — ${t.link}`).join("\n");
}

// Слова з назв гілок — щоб фільтр тем пропускав питання про них
export async function topicWords(env) {
  const map = await getTopics(env);
  return Object.values(map).flatMap((t) => String(t.name || "").toLowerCase().split(/[^\p{L}\p{N}]+/u)).filter((w) => w.length >= 4).map((w) => w.slice(0, Math.max(4, w.length - 2)));
}
