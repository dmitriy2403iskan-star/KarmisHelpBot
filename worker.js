// No Longer Watching — бот для связи с командой. Admin: 8587108876

const CONFIG = {
  welcome:
    'Привіт! 👋 Це офіційний бот No Longer Watching.\n\n' +
    'Гра ще в розробці, релізу поки не було. Обери потрібний розділ нижче.',

  choose:
    'Спочатку обери, з якого питання хочеш звернутися до команди 👇',

  write:
    '✍️ Напиши повідомлення одним або кількома повідомленнями.\n\n' +
    'Повідомлення буде передане команді No Longer Watching.',

  banned: 'Вибач, зв’язок із командою недоступний для цього акаунта.',

  faq: [
    {
      key: 'idea',
      q: '💡 Запропонувати ідею',
      a:
        'Маєш ідею для механіки, сюжету, інтерфейсу, атмосфери або іншої частини No Longer Watching?\n\n' +
        'Напиши її своїми словами — команда перегляне пропозицію.'
    },
    {
      key: 'contact',
      q: '👥 Зв’язатися з командою',
      a:
        'Напиши своє повідомлення — воно буде передане команді No Longer Watching.'
    }
  ],

  adminHelp:
    '🎮 No Longer Watching — чат команди.\n\n' +
    '• Відповідай через Reply на звернення — відповідь піде користувачу.\n' +
    '• /ban у Reply — заблокувати користувача.\n' +
    '• /unban у Reply — розблокувати.\n' +
    '• /test текст — тестове звернення.'
};

const JOIN_URL = 'https://tally.so/r/WJ5pXL';
const ADMIN_CHAT_ID = '8587108876';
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
      [{text:'🧑‍🎨 Вступити до команди', url:JOIN_URL}],
      [{text:'✍️ Написати команді', callback_data:'write'}]
    ]
  }
});

const keyboard = () => ({
  reply_markup: {
    keyboard: [
      [{text:'💡 Запропонувати ідею'}, {text:'👥 Зв’язатися з командою'}],
      [{text:'🧑‍🎨 Вступити до команди'}],
      [{text:'✍️ Написати команді'}]
    ],
    resize_keyboard: true,
    is_persistent: true
  }
});

async function handle(update, env) {
  if (update.callback_query) return onCallback(update.callback_query, env);

  const m = update.message;
  if (!m || !m.chat) return;

  if (String(m.chat.id) === ADMIN_CHAT_ID) {
    if (m.reply_to_message) return onAdmin(m, env);
    return onUser(m, env);
  }

  if (m.chat.type !== 'private') return;
  return onUser(m, env);
}

async function onCallback(q, env) {
  await api(env, 'answerCallbackQuery', {callback_query_id:q.id});
  const chat = q.message?.chat?.id;
  if (!chat) return;

  if (q.data === 'write') {
    await env.SUPPORT_KV.put('mode:'+chat, 'contact', {expirationTtl:TTL});
    return say(env, chat, CONFIG.write, keyboard());
  }

  const match = /^faq:(\d+)$/.exec(q.data || '');
  const item = match && CONFIG.faq[Number(match[1])];
  if (!item) return;

  await env.SUPPORT_KV.put('mode:'+chat, item.key, {expirationTtl:TTL});

  return say(env, chat, item.a + '\n\nНе знайшов відповіді? Просто напиши сюди.', keyboard());
}

async function onUser(m, env) {
  const uid = m.from.id;

  if (await env.SUPPORT_KV.get('ban:' + uid))
    return say(env, m.chat.id, CONFIG.banned);

  if (m.text && /^\/(start|help|faq)(@\w+)?(\s|$)/i.test(m.text)) {
    await env.SUPPORT_KV.delete('mode:'+uid);
    return say(env, m.chat.id, CONFIG.welcome, menu());
  }

  const text = (m.text || '').trim();

  const keyboardModes = {
    '💡 Запропонувати ідею': 'idea',
    '👥 Зв’язатися з командою': 'contact',
    '✍️ Написати команді': 'contact'
  };

  if (text === '🧑‍🎨 Вступити до команди')
    return say(env, m.chat.id, '🧑‍🎨 Заявка на вступ до команди:', {
      reply_markup: {inline_keyboard: [[{text:'Відкрити форму заявки', url:JOIN_URL}]]}
    });

  if (keyboardModes[text]) {
    const mode = keyboardModes[text];
    await env.SUPPORT_KV.put('mode:'+uid, mode, {expirationTtl:TTL});
    const item = CONFIG.faq.find(x => x.key === mode);
    return say(env, m.chat.id, item ? item.a + '\n\nНе знайшов відповіді? Просто напиши сюди.' : CONFIG.write, keyboard());
  }

  const mode = await env.SUPPORT_KV.get('mode:'+uid);

  if (!mode)
    return say(env, m.chat.id, CONFIG.choose, menu());

  const name = [m.from.first_name,m.from.last_name].filter(Boolean).join(' ') || 'Без імені';
  const labels = {idea:'💡 ІДЕЯ', contact:'👥 ЗВ’ЯЗОК З КОМАНДОЮ'};
  const type = labels[mode] || '👥 ЗВ’ЯЗОК З КОМАНДОЮ';
  const who = `📩 НОВЕ ЗВЕРНЕННЯ\nТип: ${type}\nКористувач: ${name}${m.from.username ? ' @'+m.from.username : ''} · ID ${uid}`;
  const admin = ADMIN_CHAT_ID;

  const remember = res => res?.ok
    ? env.SUPPORT_KV.put('m:'+res.result.message_id, JSON.stringify({uid,mode}), {expirationTtl:TTL})
    : null;

  let sent;

  if (m.text) {
    sent = await say(env, admin, `${who}\n\n${m.text}`.slice(0,4000));
  } else {
    const media = m.photo || m.video || m.document || m.audio || m.voice || m.animation;
    if (!media) return say(env, m.chat.id, 'Надішли текстове повідомлення або медіафайл після вибору розділу.');
    sent = await api(env,'copyMessage',{
      chat_id:admin,
      from_chat_id:m.chat.id,
      message_id:m.message_id
    });
  }

  if (!sent?.ok)
    return say(env,m.chat.id,'Не вдалося передати повідомлення команді. Спробуй ще раз трохи пізніше.');

  await remember(sent);

  await say(env,m.chat.id,
    '✅ Повідомлення отримано! Команда No Longer Watching його побачить.\n\n' +
    'Якщо потрібна відповідь, ми напишемо сюди.', keyboard());

  await env.SUPPORT_KV.delete('mode:'+uid);
}

async function onAdmin(m, env) {
  const text = (m.text || '').trim();
  const r = m.reply_to_message;

  if (!r) {
    if (/^\/(start|help)(@\w+)?(\s|$)/i.test(text))
      return say(env,m.chat.id,CONFIG.adminHelp);
    return;
  }

  const raw = await env.SUPPORT_KV.get('m:'+r.message_id);
  let data;
  try { data = JSON.parse(raw); } catch { data = raw ? {uid:raw} : null; }
  const uid = data?.uid;

  if (!uid)
    return say(env,m.chat.id,'Не знаю, кому це повідомлення. Відповідай через Reply саме на звернення користувача.',{reply_to_message_id:m.message_id});

  if (/^\/(ban|unban)(@\w+)?(\s|$)/i.test(text)) {
    if (/^\/ban/i.test(text)) {
      await env.SUPPORT_KV.put('ban:'+uid,'1');
      return say(env,m.chat.id,'🚫 Користувача заблоковано.',{reply_to_message_id:m.message_id});
    }
    await env.SUPPORT_KV.delete('ban:'+uid);
    return say(env,m.chat.id,'✅ Користувача розблоковано.',{reply_to_message_id:m.message_id});
  }

  // Текстову відповідь надсилаємо напряму в особисті повідомлення бота.
  // Це надійніше за copyMessage і зберігає нормальний текст відповіді.
  if (m.text) {
    const res = await say(env, uid, text);
    if (res?.ok) {
      return say(env,m.chat.id,'✅ Відповідь надіслано користувачу.',{reply_to_message_id:m.message_id});
    }
    return say(env,m.chat.id,'❌ Не вдалося надіслати відповідь. Можливо, користувач заблокував бота.',{reply_to_message_id:m.message_id});
  }

  // Для фото/відео/документів та іншого медіа залишаємо copyMessage.
  const res = await api(env,'copyMessage',{
    chat_id:uid,
    from_chat_id:m.chat.id,
    message_id:m.message_id
  });

  if (res?.ok)
    return say(env,m.chat.id,'✅ Відповідь надіслано користувачу.',{reply_to_message_id:m.message_id});

  return say(env,m.chat.id,'❌ Не вдалося надіслати відповідь. Можливо, користувач заблокував бота.',{reply_to_message_id:m.message_id});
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
    try { update = await request.json(); }
    catch { return new Response('bad request',{status:400}); }

    try { await handle(update,env); }
    catch(e) { console.error('handler error',e); }

    return new Response('ok');
  }
};
