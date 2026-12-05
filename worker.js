// No Longer Watching — бот поддержки и связи с игроками.
// Cloudflare Workers + KV + Telegram.
// Игрок пишет боту → обращение приходит в чат команды.
// Команда отвечает через Reply → ответ возвращается игроку.

const CONFIG = {
  welcome:
    'Привіт! 👋 Це офіційна підтримка No Longer Watching.\n\n' +
    'Тут можна поставити питання про гру, повідомити про баг, запропонувати ідею або просто зв’язатися з командою.\n\n' +
    'Обери розділ нижче або просто напиши повідомлення.',
  write:
    '✍️ Напиши повідомлення одним або кількома повідомленнями.\n\n' +
    'Якщо це баг — напиши, що сталося, що ти робив і, за можливості, додай скріншот або відео.',
  banned: 'Вибач, підтримка недоступна для цього акаунта.',
  faq: [
    {
      q: '🎮 Про гру',
      a: 'No Longer Watching — сюжетна українська інді-гра від першої особи про війну в Україні. Події історії починаються у Харкові.\n\nЯкщо хочеш дізнатися щось конкретне — напиши питання, і команда відповість.'
    },
    {
      q: '🐛 Повідомити про баг',
      a: 'Опиши проблему якомога зрозуміліше. Додай версію гри, що саме робив перед помилкою, а також скріншот або відео, якщо можеш.'
    },
    {
      q: '💡 Запропонувати ідею',
      a: 'Маєш ідею для механіки, сюжету, інтерфейсу чи іншої частини гри? Надсилай її — команда перегляне пропозицію.'
    },
    {
      q: '👥 Хочу зв’язатися з командою',
      a: 'Просто напиши своє повідомлення. Воно буде передане команді No Longer Watching.'
    },
    {
      q: '🧑‍🎨 Хочу долучитися до команди',
      a: 'Напиши, чим ти займаєшся та чим можеш допомогти проєкту. Команда перегляне звернення.'
    }
  ],
  adminHelp:
    '🎮 No Longer Watching — чат підтримки.\n\n' +
    '• Відповідай через Reply на повідомлення гравця — відповідь піде йому.\n' +
    '• /ban у Reply — заблокувати гравця.\n' +
    '• /unban у Reply — розблокувати.\n' +
    '• /test текст — перевірити пересилання без другого акаунта.\n' +
    '• Звернення зберігаються для відповіді 30 днів.'
};

const TTL = 60 * 60 * 24 * 30;

const api = (env, method, body) =>
  fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(body)
  }).then(r => r.json()).catch(e => ({ok:false,description:String(e)}));

const say = (env, chat_id, text, extra) =>
  api(env, 'sendMessage', Object.assign({chat_id, text}, extra || {}));

const menu = () => ({
  reply_markup: {
    inline_keyboard: [
      ...CONFIG.faq.map((f,i) => [{text:f.q, callback_data:'faq:'+i}]),
      [{text:'✍️ Написати команді', callback_data:'write'}]
    ]
  }
});

async function handle(update, env) {
  if (update.callback_query) return onCallback(update.callback_query, env);

  const m = update.message;
  if (!m || !m.chat) return;

  if (String(m.chat.id) === String(env.ADMIN_CHAT_ID)) {
    const test = m.chat.type === 'private' &&
      /^\/test(@\w+)?\s+([\s\S]+)/i.exec(m.text || '');
    if (test) return onUser({...m, text:test[2]}, env);
    return onAdmin(m, env);
  }

  // Бот працює з гравцями тільки в особистих повідомленнях.
  if (m.chat.type !== 'private') return;
  return onUser(m, env);
}

async function onCallback(q, env) {
  await api(env, 'answerCallbackQuery', {callback_query_id:q.id});
  const chat = q.message?.chat?.id;
  if (!chat) return;

  if (q.data === 'write') return say(env, chat, CONFIG.write);

  const match = /^faq:(\d+)$/.exec(q.data || '');
  const item = match && CONFIG.faq[Number(match[1])];
  if (!item) return;

  return say(env, chat, item.a + '\n\nНе знайшов відповіді? Просто напиши сюди.');
}

async function onUser(m, env) {
  const uid = m.from.id;

  if (await env.SUPPORT_KV.get('ban:' + uid))
    return say(env, m.chat.id, CONFIG.banned);

  if (m.text && /^\/(start|help|faq)(@\w+)?(\s|$)/i.test(m.text))
    return say(env, m.chat.id, CONFIG.welcome, menu());

  const name = [m.from.first_name,m.from.last_name].filter(Boolean).join(' ') || 'Без імені';
  const who = `🎮 Гравець: ${name}${m.from.username ? ' @'+m.from.username : ''} · ID ${uid}`;
  const admin = env.ADMIN_CHAT_ID;

  const remember = res => res?.ok
    ? env.SUPPORT_KV.put('m:'+res.result.message_id,String(uid),{expirationTtl:TTL})
    : null;

  let sent;

  if (m.text) {
    sent = await say(env, admin, `${who}\n\n${m.text}`.slice(0,4000));
  } else {
    const media = m.photo || m.video || m.document || m.audio || m.voice || m.animation;
    if (!media) await remember(await say(env, admin, who));

    const extra = media
      ? {caption:(who + (m.caption ? '\n\n'+m.caption : '')).slice(0,1000)}
      : {};

    sent = await api(env,'copyMessage',{
      chat_id:admin,
      from_chat_id:m.chat.id,
      message_id:m.message_id,
      ...extra
    });
  }

  if (!sent?.ok)
    return say(env,m.chat.id,'Не вдалося передати повідомлення команді. Спробуй ще раз трохи пізніше.');

  await remember(sent);

  await say(env,m.chat.id,
    '✅ Повідомлення отримано! Команда No Longer Watching його побачить.\n\n' +
    'Якщо потрібна відповідь, ми напишемо сюди.');
}

async function onAdmin(m, env) {
  const text = (m.text || '').trim();
  const r = m.reply_to_message;

  if (!r) {
    if (/^\/(start|help)(@\w+)?(\s|$)/i.test(text))
      return say(env,m.chat.id,CONFIG.adminHelp);
    return;
  }

  const uid = await env.SUPPORT_KV.get('m:'+r.message_id);

  if (!uid)
    return say(env,m.chat.id,
      'Не знаю, кому це повідомлення. Відповідай через Reply саме на звернення гравця.');

  if (/^\/ban(@\w+)?(\s|$)/i.test(text)) {
    await env.SUPPORT_KV.put('ban:'+uid,'1');
    return say(env,m.chat.id,'🚫 Гравця заблоковано.',{reply_to_message_id:m.message_id});
  }

  if (/^\/unban(@\w+)?(\s|$)/i.test(text)) {
    await env.SUPPORT_KV.delete('ban:'+uid);
    return say(env,m.chat.id,'✅ Гравця розблоковано.',{reply_to_message_id:m.message_id});
  }

  const res = await api(env,'copyMessage',{
    chat_id:uid,
    from_chat_id:m.chat.id,
    message_id:m.message_id
  });

  if (res?.ok) return;

  return say(env,m.chat.id,
    '❌ Не вдалося надіслати відповідь. Можливо, гравець заблокував бота.',
    {reply_to_message_id:m.message_id});
}

export default {
  async fetch(request,env) {
    const url = new URL(request.url);

    if (request.method === 'GET')
      return new Response('No Longer Watching Support Bot: OK');

    if (request.method !== 'POST' || url.pathname !== '/webhook')
      return new Response('not found',{status:404});

    if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET)
      return new Response('forbidden',{status:403});

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response('bad request',{status:400});
    }

    try {
      await handle(update,env);
    } catch(e) {
      console.error('handler error',e);
    }

    return new Response('ok');
  }
};