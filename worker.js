// No Longer Watching — Karmis support + 3D review bot.
// Owner/admin ID is kept from the existing bot.

const CONFIG = {
  welcome:
    'Привіт! 👋 Це офіційний бот No Longer Watching.\n\n' +
    'Гра ще в розробці, релізу поки не було. Обери потрібний розділ нижче.',
  choose: 'Спочатку обери, з якого питання хочеш звернутися до команди 👇',
  write:
    '✍️ Напиши повідомлення одним або кількома повідомленнями.\n\n' +
    'Повідомлення буде передане команді No Longer Watching.',
  banned: 'Вибач, зв’язок із командою недоступний для цього акаунта.',
  faq: [
    {key:'idea', q:'💡 Запропонувати ідею',
      a:'Маєш ідею для механіки, сюжету, інтерфейсу, атмосфери або іншої частини No Longer Watching?\n\nНапиши її своїми словами — команда перегляне пропозицію.'},
    {key:'contact', q:'👥 Зв’язатися з командою',
      a:'Напиши своє повідомлення — воно буде передане команді No Longer Watching.'}
  ],
  adminHelp:
    '🎮 No Longer Watching — чат команди.\n\n' +
    '• Відповідай через Reply на звернення — відповідь піде користувачу.\n' +
    '• /ban у Reply — заблокувати користувача.\n' +
    '• /unban у Reply — розблокувати.\n' +
    '• /modelsetup — прив’язати поточну групу/тему для 3D-моделей.\n' +
    '• /modelrubric текст — задати критерії якості.\n' +
    '• /modelpriority текст — задати правила пріоритету.\n' +
    '• /modelstatus — показати налаштування 3D-перевірки.'
};

const JOIN_URL = 'https://tally.so/r/WJ5pXL';
const ADMIN_CHAT_ID = '8587108876';

// Three one-time promo codes for the game launch.
const PROMO_CODES = [
  'NLW-E7XJ4Z0OVL',
  'NLW-K2QKEWE9LC',
  'NLW-4HBP75H22A'
];
const PROMO_STATE_KEY = 'promo:state:v1';
const TTL = 60 * 60 * 24 * 30;
const MODEL_DEFAULTS = {
  rubric:
    'Модель должна быть пригодна для Unity 2022.3. Оценивай геометрию, целостность, материалы/текстуры, нормали, масштаб, отсутствие очевидных артефактов и готовность к использованию в игре.',
  priority:
    'URGENT — нужна срочно; HIGH — нужна в ближайшее время; NORMAL — обычная очередь; LOW — можно проверить позже.',
  unityVersion: '2022.3'
};

const api = (env, method, body) =>
  fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body)
  }).then(r=>r.json()).catch(e=>({ok:false,description:String(e)}));

const say = (env, chat_id, text, extra) =>
  api(env,'sendMessage',Object.assign({chat_id,text},extra||{}));

const menu = () => ({reply_markup:{inline_keyboard:[
  ...CONFIG.faq.map((f,i)=>[{text:f.q,callback_data:'faq:'+i}]),
  [{text:'🧑‍🎨 Вступити до команди',url:JOIN_URL}],
  [{text:'✍️ Написати команді',callback_data:'write'}]
]}});

const keyboard = () => ({reply_markup:{keyboard:[
  [{text:'💡 Запропонувати ідею'},{text:'👥 Зв’язатися з командою'}],
  [{text:'🧑‍🎨 Вступити до команди'}],
  [{text:'✍️ Написати команді'}]
],resize_keyboard:true,is_persistent:true}});

function isOwner(m) { return String(m?.from?.id) === ADMIN_CHAT_ID; }

async function modelConfig(env) {
  const raw = await env.SUPPORT_KV.get('model:config');
  try { return Object.assign({},MODEL_DEFAULTS,raw?JSON.parse(raw):{}); }
  catch { return {...MODEL_DEFAULTS}; }
}

async function saveModelConfig(env, patch) {
  const current = await modelConfig(env);
  const next = Object.assign(current,patch);
  await env.SUPPORT_KV.put('model:config',JSON.stringify(next));
  return next;
}

const MODEL_BINDING_KEY = 'model:binding:v2';

async function getModelBinding(env) {
  const raw = await env.SUPPORT_KV.get(MODEL_BINDING_KEY);
  if (!raw) return null;
  try {
    const binding = JSON.parse(raw);
    if (!binding || !binding.chat_id) return null;
    return binding;
  } catch {
    return null;
  }
}

function sameModelBinding(binding, m) {
  if (!binding || !m?.chat) return false;

  const sameGroup =
    String(binding.chat_id) === String(m.chat.id);

  const sameTopic =
    !binding.topic_id ||
    String(binding.topic_id) ===
      String(m.message_thread_id || '');

  return sameGroup && sameTopic;
}

// Completely new binding gate.
// Returns:
//   'handled' -> the binding module already answered/handled the update.
//   'ignore'  -> this group/topic must receive absolutely nothing.
//   'pass'    -> the rest of the bot may process the update.
async function handleModelBinding(m, env) {
  if (!m?.chat || !['group', 'supergroup'].includes(m.chat.type)) {
    return 'pass';
  }

  const text = String(m.text || '').trim();
  const isSetupCommand =
    /^\/modelsetup(?:@\w+)?$/i.test(text);

  const binding = await getModelBinding(env);

  // No binding exists yet:
  // only the owner can create the first and permanent binding.
  if (!binding) {
    if (isOwner(m) && isSetupCommand) {
      const newBinding = {
        chat_id: m.chat.id,
        topic_id: m.message_thread_id || null,
        created_at: Date.now()
      };

      await env.SUPPORT_KV.put(
        MODEL_BINDING_KEY,
        JSON.stringify(newBinding)
      );

      await say(
        env,
        m.chat.id,
        '✅ Эта группа/ветка назначена единственной зоной 3D-моделей и зафиксирована.'
      );

      return 'handled';
    }

    // Before the first setup: groups are completely silent.
    return 'ignore';
  }

  // A binding already exists. It can never be replaced by another group.
  if (!sameModelBinding(binding, m)) {
    return 'ignore';
  }

  // Repeating /modelsetup in the already-bound zone does not change it.
  if (isSetupCommand) {
    await say(
      env,
      m.chat.id,
      '🔒 Эта группа/ветка уже является основной зоной 3D-моделей.'
    );
    return 'handled';
  }

  // Bot add/re-add events are always silent, even in the bound group.
  if (m.new_chat_members) {
    return 'handled';
  }

  return 'pass';
}

async function sendOwnerModelReport(env, data) {
  const text =
    '🧊 3D-МОДЕЛЬ\n\n' +
    `Автор: ${data.author}\n` +
    `Файл: ${data.filename}\n` +
    `Формат: ${data.extension||'—'}\n` +
    `Размер: ${data.size||'—'}\n` +
    `Качество: ${data.quality||'—'}\n` +
    `Приоритет: ${data.priority||'—'}\n` +
    `Unity: ${data.unity||'2022.3'}\n` +
    `Статус: ${data.status||'—'}`;
  return say(env,ADMIN_CHAT_ID,text);
}

async function renderAndJudgeModel(env,m) {
  const doc=m.document;
  const fileName=doc.file_name||'model';
  const ext=(fileName.split('.').pop()||'').toLowerCase();
  const allowed=['blend','glb','gltf','fbx','obj','stl','ply','dae','zip'];
  if (!allowed.includes(ext)) return null;

  const maxBytes=Number(env.MODEL_MAX_BYTES||20*1024*1024);
  if (Number(doc.file_size||0)>maxBytes)
    throw new Error('Файл слишком большой для Telegram Bot API. Увеличь лимит/используй внешний загрузчик.');

  const tg=await api(env,'getFile',{file_id:doc.file_id});
  if(!tg.ok) throw new Error('Telegram getFile: '+tg.description);

  const fileRes=await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${tg.result.file_path}`);
  if(!fileRes.ok) throw new Error('Не удалось скачать модель из Telegram.');
  const bytes=await fileRes.arrayBuffer();

  if(!env.RENDER_SERVICE_URL)
    throw new Error('Не настроен RENDER_SERVICE_URL.');

  const renderRes=await fetch(env.RENDER_SERVICE_URL,{
    method:'POST',
    headers:{
      'content-type':'application/octet-stream',
      'x-model-filename':encodeURIComponent(fileName),
      'x-unity-version':env.UNITY_TARGET_VERSION||'2022.3'
    },
    body:bytes
  });

  if(!renderRes.ok) throw new Error('Render service: '+(await renderRes.text()).slice(0,1000));
  const result=await renderRes.json();

  // Expected renderer response:
  // { preview_url, preview_urls?, quality?, issues?, fixes?, stats? }
  const cfg=await modelConfig(env);
  let ai=result.ai||null;

  // Optional Cloudflare Workers AI endpoint. Keep the token/URL in secrets.
  if(env.CLOUDFLARE_AI_URL && env.CLOUDFLARE_AI_TOKEN && result.preview_url) {
    const aiRes=await fetch(env.CLOUDFLARE_AI_URL,{
      method:'POST',
      headers:{
        'content-type':'application/json',
        'authorization':'Bearer '+env.CLOUDFLARE_AI_TOKEN
      },
      body:JSON.stringify({
        image_url:result.preview_url,
        rubric:cfg.rubric,
        priority_rules:cfg.priority,
        target_engine:'Unity',
        target_version:env.UNITY_TARGET_VERSION||'2022.3',
        return_fields:['quality','priority','issues','fixes','needs_human_review']
      })
    });
    if(aiRes.ok) ai=await aiRes.json();
  }

  const quality=ai?.quality ?? result.quality ?? 'Нужна ручная проверка';
  const priority=ai?.priority ?? result.priority ?? 'NORMAL';
  const issues=ai?.issues ?? result.issues ?? [];
  const fixes=ai?.fixes ?? result.fixes ?? [];
  const bad=Boolean(ai?.needs_human_review===true || result.bad===true ||
    (typeof quality==='number' && quality<3));

  const author=[m.from?.first_name,m.from?.last_name].filter(Boolean).join(' ')||'Без имени';
  const report={
    author,filename:fileName,extension:ext,size:doc.file_size?Math.round(doc.file_size/1024/1024*10)/10+' MB':'—',
    quality,priority,unity:env.UNITY_TARGET_VERSION||'2022.3',
    status:bad?'Нужны правки':'Готово к проверке'
  };

  await sendOwnerModelReport(env,report);

  if(result.preview_url) {
    const caption =
      (bad?'❌ Модель требует доработки':'✅ Модель прошла первичную проверку')+'\n\n'+
      `Качество: ${quality}\nПриоритет: ${priority}\nЦель: Unity ${env.UNITY_TARGET_VERSION||'2022.3'}`+
      (issues.length?'\n\nПроблемы:\n• '+issues.join('\n• '):'')+
      (fixes.length?'\n\nЧто исправить:\n• '+fixes.join('\n• '):'');

    const img=await fetch(result.preview_url);
    if(img.ok){
      const blob=await img.blob();
      const form=new FormData();
      form.append('chat_id',String(m.chat.id));
      form.append('reply_to_message_id',String(m.message_id));
      form.append('photo',blob,'preview.jpg');
      form.append('caption',caption.slice(0,1024));
      await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`,{method:'POST',body:form});
    }
  }

  return report;
}

async function handle(update,env) {
  if(update.callback_query){
    const q=update.callback_query;
    const chat=q.message?.chat;
    if(chat && ['group','supergroup'].includes(chat.type)){
      if(!sameModelBinding(await getModelBinding(env), q.message)) return;
    }
    return onCallback(q,env);
  }

  const m=update.message;
  if(!m||!m.chat)return;

  // New binding module: only the first owner's /modelsetup
  // creates the permanent working group/topic.
  const bindingResult = await handleModelBinding(m, env);
  if (bindingResult === 'ignore' || bindingResult === 'handled') {
    return;
  }

  if(isOwner(m) && /^\/promolink(?:@\w+)?$/i.test(String(m.text||'').trim())){
    const link=await getPromoLink(env);
    if(!link){
      return say(env,m.chat.id,'❌ Не удалось получить ссылку на бота.');
    }
    return say(
      env,
      m.chat.id,
      '🎁 Ссылка на получение промокода:\n\n'+link,
      {reply_markup:{inline_keyboard:[[{text:'🎁 Получить промокод',url:link}]]}}
    );
  }

  // Non-owner /promolink is silently ignored.
  if(/^\/promolink(?:@\w+)?$/i.test(String(m.text||'').trim())){
    return;
  }

  if(m.text && /^\/help(@\w+)?$/i.test(m.text)){
    await onHelp(m,env);
    return;
  }

  // 3D processing is isolated from the normal support flow.
  // It is impossible to trigger it outside the explicitly bound group/topic.
  if(m.document && sameModelBinding(await getModelBinding(env), m)){
    try {
      await say(env,m.chat.id,'⏳ Модель получена. Делаю превью и проверяю её...');
      await renderAndJudgeModel(env,m);
    } catch(e) {
      console.error('model error',e);
      await say(env,m.chat.id,'❌ Не удалось обработать модель: '+String(e.message||e).slice(0,2000),{reply_to_message_id:m.message_id});
    }
    return;
  }

  if(isOwner(m) && m.text?.startsWith('/modelrubric')){
    return onAdmin(m,env);
  }
  if(isOwner(m) && m.text?.startsWith('/modelpriority')){
    return onAdmin(m,env);
  }
  if(isOwner(m) && m.text==='/modelstatus'){
    return onAdmin(m,env);
  }

  if(String(m.chat.id)===ADMIN_CHAT_ID){
    if(m.reply_to_message)return onAdmin(m,env);
    return onUser(m,env);
  }

  // Only support group handling remains as before.
  if(m.chat.type!=='private')return;
  return onUser(m,env);
}

async function onCallback(q,env){
  await api(env,'answerCallbackQuery',{callback_query_id:q.id});
  const chat=q.message?.chat?.id;if(!chat)return;
  if(q.data==='write'){
    await env.SUPPORT_KV.put('mode:'+chat,'contact',{expirationTtl:TTL});
    return say(env,chat,CONFIG.write,keyboard());
  }
  const match=/^faq:(\\d+)$/.exec(q.data||'');
  const item=match&&CONFIG.faq[Number(match[1])];if(!item)return;
  await env.SUPPORT_KV.put('mode:'+chat,item.key,{expirationTtl:TTL});
  return say(env,chat,item.a+'\n\nНе знайшов відповіді? Просто напиши сюди.',keyboard());
}

async function getPromoState(env) {
  const raw = await env.SUPPORT_KV.get(PROMO_STATE_KEY);
  if (!raw) return {claims:{}};
  try {
    const state = JSON.parse(raw);
    return {claims: state?.claims && typeof state.claims === 'object' ? state.claims : {}};
  } catch {
    return {claims:{}};
  }
}

async function claimPromo(env, m) {
  const uid = String(m.from?.id || '');
  if (!uid) return {ok:false, message:'Не удалось определить пользователя.'};

  const state = await getPromoState(env);

  if (state.claims[uid]) {
    return {ok:true, code:state.claims[uid], existing:true};
  }

  const used = new Set(Object.values(state.claims));
  const available = PROMO_CODES.filter(code => !used.has(code));
  if (!available.length) return {ok:false, exhausted:true};

  const code = available[Math.floor(Math.random() * available.length)];
  state.claims[uid] = code;
  await env.SUPPORT_KV.put(PROMO_STATE_KEY, JSON.stringify(state));

  return {ok:true, code, existing:false};
}

async function getPromoLink(env) {
  const me = await api(env,'getMe',{});
  if (!me?.ok || !me.result?.username) return null;
  return 'https://t.me/' + me.result.username + '?start=promo';
}

async function onPromoStart(m,env) {
  const result = await claimPromo(env,m);

  if (result.exhausted) {
    return say(env,m.chat.id,'🎁 Все 3 промокода уже разобраны. Больше промокодов не осталось.');
  }

  if (!result.ok) {
    return say(env,m.chat.id,'❌ Не удалось выдать промокод. Попробуй ещё раз.');
  }

  if (!result.existing) {
    const name=[m.from.first_name,m.from.last_name].filter(Boolean).join(' ')||'Без имени';
    const username=m.from.username ? '@'+m.from.username : 'без username';
    await say(
      env,
      ADMIN_CHAT_ID,
      '🎁 НОВЫЙ ПРОМОКОД\n\n' +
      'Пользователь: '+name+' '+username+'\n' +
      'ID: '+String(m.from.id)+'\n' +
      'Промокод: '+result.code
    );
  }

  return say(
    env,
    m.chat.id,
    '🎁 Твой промокод:\n\n' + result.code +
    '\n\nСохрани его. Он будет действовать при выпуске игры.'
  );
}

async function onUser(m,env){
  const uid=m.from.id;
  if(await env.SUPPORT_KV.get('ban:'+uid))return say(env,m.chat.id,CONFIG.banned);
  if(m.text&&/^\\/start(?:@\\w+)?\\s+promo(?:\\s|$)/i.test(m.text)){
    return onPromoStart(m,env);
  }
  if(m.text&&/^\\/(start|help|faq)(@\\w+)?(\\s|$)/i.test(m.text)){
    await env.SUPPORT_KV.delete('mode:'+uid);
    return say(env,m.chat.id,CONFIG.welcome,menu());
  }
  const text=(m.text||'').trim();
  const keyboardModes={'💡 Запропонувати ідею':'idea','👥 Зв’язатися з командою':'contact','✍️ Написати команді':'contact'};
  if(text==='🧑‍🎨 Вступити до команди')
    return say(env,m.chat.id,'🧑‍🎨 Заявка на вступ до команди:',{reply_markup:{inline_keyboard:[[{text:'Відкрити форму заявки',url:JOIN_URL}]]}});
  if(keyboardModes[text]){
    const mode=keyboardModes[text];await env.SUPPORT_KV.put('mode:'+uid,mode,{expirationTtl:TTL});
    const item=CONFIG.faq.find(x=>x.key===mode);
    return say(env,m.chat.id,item?item.a+'\n\nНе знайшов відповіді? Просто напиши сюди.':CONFIG.write,keyboard());
  }
  const mode=await env.SUPPORT_KV.get('mode:'+uid);
  if(!mode)return say(env,m.chat.id,CONFIG.choose,menu());
  const name=[m.from.first_name,m.from.last_name].filter(Boolean).join(' ')||'Без імені';
  const labels={idea:'💡 ІДЕЯ',contact:'👥 ЗВ’ЯЗОК З КОМАНДОЮ'};
  const type=labels[mode]||'👥 ЗВ’ЯЗОК З КОМАНДОЮ';
  const who=`📩 НОВЕ ЗВЕРНЕННЯ\nТип: ${type}\nКористувач: ${name}${m.from.username?' @'+m.from.username:''} · ID ${uid}`;
  const remember=res=>res?.ok?env.SUPPORT_KV.put('m:'+res.result.message_id,JSON.stringify({uid,mode}),{expirationTtl:TTL}):null;
  let sent;
  if(m.text)sent=await say(env,ADMIN_CHAT_ID,`${who}\n\n${m.text}`.slice(0,4000));
  else {
    const media=m.photo||m.video||m.document||m.audio||m.voice||m.animation;
    if(!media)return say(env,m.chat.id,'Надішли текстове повідомлення або медіафайл після вибору розділу.');
    sent=await api(env,'copyMessage',{chat_id:ADMIN_CHAT_ID,from_chat_id:m.chat.id,message_id:m.message_id});
  }
  if(!sent?.ok)return say(env,m.chat.id,'Не вдалося передати повідомлення команді. Спробуй ще раз трохи пізніше.');
  await remember(sent);
  await say(env,m.chat.id,'✅ Повідомлення отримано! Команда No Longer Watching його побачить.\n\nЯкщо потрібна відповідь, ми напишемо сюди.',keyboard());
  await env.SUPPORT_KV.delete('mode:'+uid);
}

async function onAdmin(m,env){
  const text=(m.text||'').trim();
  if(isOwner(m)&&m.text?.startsWith('/modelrubric')){
    const value=m.text.replace(/^\\/modelrubric\\s*/i,'').trim();
    if(!value)return say(env,m.chat.id,'Использование: /modelrubric критерии качества');
    await saveModelConfig(env,{rubric:value});
    return say(env,m.chat.id,'✅ Критерии 3D-оценки сохранены.');
  }
  if(isOwner(m)&&m.text?.startsWith('/modelpriority')){
    const value=m.text.replace(/^\\/modelpriority\\s*/i,'').trim();
    if(!value)return say(env,m.chat.id,'Использование: /modelpriority правила приоритета');
    await saveModelConfig(env,{priority:value});
    return say(env,m.chat.id,'✅ Правила приоритета сохранены.');
  }
  if(isOwner(m)&&m.text==='/modelstatus'){
    const c=await modelConfig(env);const binding=await getModelBinding(env);
    return say(env,m.chat.id,'⚙️ 3D status\n\nScope: '+(binding?JSON.stringify(binding):'не задан')+'\nUnity: '+(env.UNITY_TARGET_VERSION||'2022.3')+'\nRender: '+(env.RENDER_SERVICE_URL?'ON':'OFF')+'\nCloudflare AI: '+(env.CLOUDFLARE_AI_URL?'ON':'OFF')+'\n\nRubric: '+c.rubric+'\nPriority: '+c.priority);
  }
  if(isOwner(m)&&/^\\/promolink(?:@\\w+)?$/i.test(text)){
    const link=await getPromoLink(env);
    if(!link)return say(env,m.chat.id,'❌ Не удалось получить ссылку на бота.');
    return say(
      env,
      m.chat.id,
      '🎁 Ссылка на получение промокода:\n\n'+link,
      {reply_markup:{inline_keyboard:[[{text:'🎁 Получить промокод',url:link}]]}}
    );
  }

  const r=m.reply_to_message;
  if(!r){
    if(/^\\/(start|help)(@\\w+)?(\\s|$)/i.test(text))return say(env,m.chat.id,CONFIG.adminHelp);
    return;
  }
  const raw=await env.SUPPORT_KV.get('m:'+r.message_id);let data;
  try{data=JSON.parse(raw);}catch{data=raw?{uid:raw}:null;}
  const uid=data?.uid;
  if(!uid)return say(env,m.chat.id,'Не знаю, кому це повідомлення. Відповідай через Reply саме на звернення користувача.',{reply_to_message_id:m.message_id});
  if(/^\\/(ban|unban)(@\\w+)?(\\s|$)/i.test(text)){
    if(/^\\/ban/i.test(text)){await env.SUPPORT_KV.put('ban:'+uid,'1');return say(env,m.chat.id,'🚫 Користувача заблоковано.',{reply_to_message_id:m.message_id});}
    await env.SUPPORT_KV.delete('ban:'+uid);return say(env,m.chat.id,'✅ Користувача розблоковано.',{reply_to_message_id:m.message_id});
  }
  if(m.text){
    const res=await say(env,uid,text);
    if(res?.ok)return say(env,m.chat.id,'✅ Відповідь надіслано користувачу.',{reply_to_message_id:m.message_id});
    return say(env,m.chat.id,'❌ Не вдалося надіслати відповідь. Можливо, користувач заблокував бота.',{reply_to_message_id:m.message_id});
  }
  const res=await api(env,'copyMessage',{chat_id:uid,from_chat_id:m.chat.id,message_id:m.message_id});
  if(res?.ok)return say(env,m.chat.id,'✅ Відповідь надіслано користувачу.',{reply_to_message_id:m.message_id});
  return say(env,m.chat.id,'❌ Не вдалося надіслати відповідь. Можливо, користувач заблокував бота.',{reply_to_message_id:m.message_id});
}

export default {
  async fetch(request,env){
    const url=new URL(request.url);
    if(request.method==='GET')return new Response('Karmis / No Longer Watching Support Bot: OK');
    if(request.method!=='POST'||url.pathname!=='/webhook')return new Response('not found',{status:404});
    if(request.headers.get('X-Telegram-Bot-Api-Secret-Token')!==env.WEBHOOK_SECRET)return new Response('forbidden',{status:403});
    let update;try{update=await request.json();}catch{return new Response('bad request',{status:400});}
    try{await handle(update,env);}catch(e){console.error('handler error',e);}
    return new Response('ok');
  }
};