// Ранкове зведення для групи команди: що з'явилося вчора, прогрес ТЗ, що лишилося.
// Запускається щодня за розкладом (wrangler.toml → [triggers]), а також командою /digest.

import { getRegistry, getTz, tzProgress } from "./models.js";

const TZ_NAME = "Europe/Kyiv";

// Дата YYYY-MM-DD за київським часом
export function kyivDate(ts) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: TZ_NAME, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
  } catch {
    return new Date(ts + 2 * 3600 * 1000).toISOString().slice(0, 10);
  }
}

function humanDate(ymd) {
  const [y, m, d] = ymd.split("-");
  return `${d}.${m}.${y}`;
}

export async function bumpRenderStat(env, ok) {
  const key = "stat:render:" + kyivDate(Date.now());
  let s;
  try { s = JSON.parse(await env.SUPPORT_KV.get(key)) || {}; } catch { s = {}; }
  s[ok ? "ok" : "fail"] = (s[ok ? "ok" : "fail"] || 0) + 1;
  await env.SUPPORT_KV.put(key, JSON.stringify(s), { expirationTtl: 60 * 60 * 24 * 10 });
}

// day — YYYY-MM-DD (за замовчуванням учора за Києвом)
export async function buildDigest(env, day) {
  day = day || kyivDate(Date.now() - 24 * 3600 * 1000);
  const [reg, tz] = await Promise.all([getRegistry(env), getTz(env)]);
  let rs;
  try { rs = JSON.parse(await env.SUPPORT_KV.get("stat:render:" + day)) || {}; } catch { rs = {}; }

  const fresh = reg.filter((e) => e.at && kyivDate(e.at) === day && !e.manual && !e.forwarded);
  const updated = reg.filter((e) => e.lastAt && kyivDate(e.lastAt) === day && !(e.at && kyivDate(e.at) === day));
  const needFix = [...fresh, ...updated].filter((e) => e.check === "bad" || e.check === "warn");
  const closed = tz.items.filter((i) => i.done && i.at && kyivDate(i.at) === day);
  const { total, done } = tzProgress(tz);

  const L = [`☀️ Доброго ранку, командо! Підсумок за ${humanDate(day)}`, ""];
  if (fresh.length) {
    L.push(`🧊 Нових моделей: ${fresh.length}`);
    for (const e of fresh.slice(0, 15)) L.push(`• ${e.file}${e.desc ? " — " + e.desc : ""}${e.author ? " (" + e.author + ")" : ""}${e.check === "ok" ? " ✅" : e.check === "warn" ? " ⚠️" : e.check === "bad" ? " ❌" : ""}`);
    if (fresh.length > 15) L.push(`… і ще ${fresh.length - 15}`);
  } else {
    L.push("🧊 Нових моделей учора не було.");
  }
  if (updated.length) L.push(`🔁 Оновлено: ${updated.map((e) => e.file).slice(0, 10).join(", ")}${updated.length > 10 ? "…" : ""}`);
  if (needFix.length) L.push(`🔧 Потребують правок: ${needFix.map((e) => e.file + (e.check === "bad" ? " ❌" : " ⚠️")).slice(0, 10).join(", ")}`);
  if (rs.ok || rs.fail) L.push(`🖼 Рендерів: ${rs.ok || 0} вдалих${rs.fail ? `, ${rs.fail} з помилкою` : ""}`);
  L.push(`📦 Усього моделей у реєстрі: ${reg.length}`);

  if (total) {
    L.push("", `📋 ТЗ: готово ${done} з ${total}${closed.length ? ` (+${closed.length} за вчора)` : ""}`);
    for (const i of closed.slice(0, 10)) L.push(`✅ №${i.n} ${i.text}${i.model ? " — " + i.model : ""}`);
    const left = tz.items.filter((i) => !i.done);
    if (left.length) {
      L.push(`⬜ Залишилось ${left.length}:`);
      for (const i of left.slice(0, 12)) L.push(`• №${i.n} ${i.text}`);
      if (left.length > 12) L.push(`… і ще ${left.length - 12} — повний список: /tz`);
    } else {
      L.push("🎉 Усе ТЗ виконано!");
    }
  }
  return L.join("\n");
}

// Куди слати: гілка /setdigest → гілка ТЗ (/settz) → загальна
export async function digestThread(env) {
  for (const key of ["digest:thread", "tz:thread"]) {
    const raw = await env.SUPPORT_KV.get(key);
    if (raw) { try { return JSON.parse(raw).thread || ""; } catch { return ""; } }
  }
  return "";
}
