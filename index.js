const express = require('express');
const axios = require('axios');
const path = require('path');
const FormData = require('form-data');

const app = express();
app.use(express.json({ limit: '10mb' }));

// ─── CONFIG ────────────────────────────────────────────────────────────────
const BOT_TOKEN      = process.env.BOT_TOKEN;
const CLAUDE_API_KEY = process.env.CLAUDE_API_KEY;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const ALLOWED_IDS    = (process.env.ALLOWED_USER_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const PORT           = process.env.PORT || 3000;
const TG             = `https://api.telegram.org/bot${BOT_TOKEN}`;

// ─── ЕКОНОМНИЙ РЕЖИМ ──────────────────────────────────────────────────────
// Команди які ПОТРЕБУЮТЬ веб-пошуку (дорожчі)
const NEEDS_SEARCH = ['menu_search','menu_trend','menu_comp','menu_wholesale','menu_news','menu_report','menu_jobs','menu_events','menu_alt'];
const SEARCH_COMMANDS = ['/search','/trend','/comp','/news','/report','/wholesale','/alt'];

// Токени: економний режим для простих запитів, більше для складних
const TOKENS_SIMPLE  = 800;   // звичайна відповідь
const TOKENS_NORMAL  = 1500;  // аналіз
const TOKENS_FULL    = 3000;  // звіт з пошуком

// Кеш відповідей (економить гроші на повторних запитах)
const cache = new Map();
const CACHE_TTL = 30 * 60 * 1000; // 30 хвилин

function getCached(key) {
  const item = cache.get(key);
  if (!item) return null;
  if (Date.now() - item.time > CACHE_TTL) { cache.delete(key); return null; }
  return item.value;
}
function setCache(key, value) {
  cache.set(key, { value, time: Date.now() });
  // Очищаємо старий кеш якщо більше 50 записів
  if (cache.size > 50) {
    const oldest = [...cache.entries()].sort((a,b) => a[1].time - b[1].time)[0];
    cache.delete(oldest[0]);
  }
}

// ─── RATE LIMITING ─────────────────────────────────────────────────────────
const rateLimits = new Map();
function checkRate(userId) {
  const now = Date.now(), key = String(userId);
  const d = rateLimits.get(key) || { count: 0, reset: now + 60000 };
  if (now > d.reset) { d.count = 0; d.reset = now + 60000; }
  d.count++;
  rateLimits.set(key, d);
  return d.count <= 10; // Знижено з 15 до 10
}

function isAllowed(userId) {
  if (!ALLOWED_IDS.length) return true;
  return ALLOWED_IDS.includes(String(userId));
}

// ─── TELEGRAM HELPERS ──────────────────────────────────────────────────────
async function send(chatId, text, extra = {}) {
  try {
    const chunks = text.match(/[\s\S]{1,4000}/g) || [text];
    for (const chunk of chunks) {
      await axios.post(`${TG}/sendMessage`, {
        chat_id: chatId, text: chunk,
        parse_mode: 'Markdown',
        disable_web_page_preview: true,
        ...extra
      });
      if (chunks.length > 1) await sleep(300);
    }
  } catch (e) {
    try { await axios.post(`${TG}/sendMessage`, { chat_id: chatId, text: text.slice(0, 4000) }); } catch {}
  }
}

async function typing(chatId) {
  try { await axios.post(`${TG}/sendChatAction`, { chat_id: chatId, action: 'typing' }); } catch {}
}

async function sendMenu(chatId) {
  const kb = {
    inline_keyboard: [
      [{ text: '🔍 Пошук товарів', callback_data: 'menu_search' }, { text: '📈 Тренди', callback_data: 'menu_trend' }],
      [{ text: '🏆 Конкуренти UK', callback_data: 'menu_comp' }, { text: '🏭 Опт постачальники', callback_data: 'menu_wholesale' }],
      [{ text: '💰 Розрахунок маржі', callback_data: 'menu_profit' }, { text: '📰 Новини ринку', callback_data: 'menu_news' }],
      [{ text: '📊 Тижневий звіт', callback_data: 'menu_report' }, { text: '💼 Вакансії UK+UA', callback_data: 'menu_jobs' }],
      [{ text: '⭐ Виставки та події', callback_data: 'menu_events' }, { text: '🔄 Альтернативи', callback_data: 'menu_alt' }],
      [{ text: '💡 /budget — баланс запитів', callback_data: 'menu_budget' }]
    ]
  };
  await send(chatId,
    `🤖 *GlobalIntel Agent v2.0*\n\n` +
    `Обери дію або напиши завдання текстом.\n` +
    `🎤 Голосові повідомлення підтримуються (UA+EN)\n\n` +
    `💡 _Економний режим активний — витрати мінімальні_`,
    { reply_markup: kb }
  );
}

async function downloadFile(fileId) {
  const res = await axios.get(`${TG}/getFile?file_id=${fileId}`);
  const fp = res.data.result.file_path;
  const url = `https://api.telegram.org/file/bot${BOT_TOKEN}/${fp}`;
  const response = await axios.get(url, { responseType: 'arraybuffer' });
  return { buffer: Buffer.from(response.data), ext: path.extname(fp) || '.ogg' };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─── ГОЛОС ─────────────────────────────────────────────────────────────────
async function transcribe(buffer, ext) {
  if (!OPENAI_API_KEY) throw new Error('OPENAI_API_KEY не встановлено');
  const form = new FormData();
  form.append('file', buffer, { filename: `audio${ext}`, contentType: 'audio/ogg' });
  form.append('model', 'whisper-1');
  const res = await axios.post('https://api.openai.com/v1/audio/transcriptions', form, {
    headers: { ...form.getHeaders(), Authorization: `Bearer ${OPENAI_API_KEY}` }
  });
  return res.data.text;
}

// ─── CLAUDE AGENT (ЕКОНОМНИЙ) ─────────────────────────────────────────────
const SYSTEM = `Ти AI-агент для бізнес-аналітики. Відповідай стисло і по суті.
Спеціалізації: e-commerce UK/Global, тренди, конкуренти, постачальники, маржа, вакансії.
Формат: структуровані відповіді з emoji, конкретні цифри, висновки в кінці.
Мова: та сама що у запитанні (UA або EN).
ВАЖЛИВО: будь стислим — максимум 3-4 розділи, без зайвої води.`;

const histories = new Map();
function getHistory(uid) { return histories.get(String(uid)) || []; }
function addHistory(uid, role, content) {
  const key = String(uid), h = histories.get(key) || [];
  h.push({ role, content });
  if (h.length > 16) h.splice(0, h.length - 16); // Знижено з 24 до 16
  histories.set(key, h);
}

// Лічильник запитів для статистики
const requestStats = new Map();
function trackRequest(uid, tokens) {
  const key = String(uid);
  const s = requestStats.get(key) || { count: 0, tokens: 0 };
  s.count++; s.tokens += tokens;
  requestStats.set(key, s);
}

async function agent(userId, prompt, useSearch = false, maxTokens = TOKENS_NORMAL) {
  // Перевірка кешу для дорогих запитів без персонального контексту
  const cacheKey = prompt.slice(0, 100);
  if (useSearch) {
    const cached = getCached(cacheKey);
    if (cached) {
      console.log('Cache hit:', cacheKey.slice(0, 40));
      return cached + '\n\n_⚡ З кешу (економія коштів)_';
    }
  }

  const history = getHistory(userId);
  addHistory(userId, 'user', prompt);

  const body = {
    model: 'claude-sonnet-4-20250514',
    max_tokens: maxTokens,
    system: SYSTEM,
    messages: [...history.slice(0, -1), { role: 'user', content: prompt }]
  };

  // Веб-пошук тільки для потрібних команд
  if (useSearch) {
    body.tools = [{ type: 'web_search_20250305', name: 'web_search' }];
  }

  const res = await axios.post('https://api.anthropic.com/v1/messages', body, {
    headers: {
      'x-api-key': CLAUDE_API_KEY,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json'
    }
  });

  const text = res.data.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
  const tokensUsed = res.data.usage?.input_tokens + res.data.usage?.output_tokens || 0;
  trackRequest(userId, tokensUsed);
  console.log(`Tokens used: ${tokensUsed} | Search: ${useSearch} | User: ${userId}`);

  addHistory(userId, 'assistant', text);

  // Кешуємо результати пошуку
  if (useSearch && text) setCache(cacheKey, text);

  return text || 'Не вдалося отримати відповідь.';
}

// ─── MENU PROMPTS (стисліші для економії) ─────────────────────────────────
const MENU_PROMPTS = {
  menu_search:    'Топ 7 товарів для продажу в UK зараз. Для кожного: назва, ціна продажу, маржа %, де продавати. Відсортуй за прибутком.',
  menu_trend:     'Топ 5 трендів e-commerce UK зараз. Для кожного: ніша, % зростання, приклад товару, потенціал.',
  menu_comp:      'Аналіз конкурентів e-commerce UK. Топ 5 гравців, їх слабкі місця, де можна зайти.',
  menu_wholesale: 'Топ 5 оптових постачальників для UK реселлінгу. MOQ, ціни, умови, надійність.',
  menu_profit:    'Як розрахувати маржу для Amazon UK та eBay. Формули, всі комісії, приклад розрахунку.',
  menu_news:      'Топ 5 новин ринку e-commerce UK за останній тиждень. Коротко вплив на малий бізнес.',
  menu_report:    'Тижневий звіт: 3 топ тренди UK, 3 можливості, 2 ризики, 1 рекомендація на тиждень.',
  menu_jobs:      'Топ 5 вакансій/фрілансу: ремоут UK + IT UA + Upwork. Зарплати та вимоги.',
  menu_events:    'Найближчі 5 торгових виставок UK/EU. Назва, дата, тематика, корисність для e-commerce.',
  menu_alt:       'Топ 7 альтернативних ніш e-commerce UK з низькою конкуренцією та хорошою маржею.'
};

// ─── ПІДПИСКИ ТА ОБРАНЕ ────────────────────────────────────────────────────
const subscriptions = new Map();
const favorites = new Map();
function getSubs(uid) { return subscriptions.get(String(uid)) || []; }
function getFavs(uid) { return favorites.get(String(uid)) || []; }

function scheduleDailyReports() {
  setInterval(async () => {
    const now = new Date();
    if (now.getUTCHours() === 9 && now.getUTCMinutes() === 0) {
      for (const [uid, subs] of subscriptions.entries()) {
        if (!subs.length) continue;
        try {
          const prompt = `Короткий ранковий звіт по темах: ${subs.join(', ')}. Топ 3 новини, 1 можливість, 1 дія.`;
          const reply = await agent(uid, prompt, true, TOKENS_SIMPLE);
          await send(uid, `☀️ *Ранковий звіт*\n\n${reply}`);
        } catch (e) { console.error('Daily report error:', e.message); }
      }
    }
  }, 60000);
}

// ─── ГОЛОВНИЙ ОБРОБНИК ─────────────────────────────────────────────────────
async function handle(chatId, userId, text) {
  if (!isAllowed(userId)) { await send(chatId, '⛔ Доступ заборонено.'); return; }
  if (!checkRate(userId)) { await send(chatId, '⏳ Забагато запитів. Зачекай хвилину.'); return; }

  const lower = text.trim().toLowerCase();

  if (lower === '/start' || lower === '/help' || lower === '/menu') {
    await sendMenu(chatId); return;
  }

  if (lower === '/clear') {
    histories.delete(String(userId));
    await send(chatId, '🗑 Історію очищено!'); return;
  }

  // Статистика використання
  if (lower === '/budget' || lower === '/stats') {
    const s = requestStats.get(String(userId)) || { count: 0, tokens: 0 };
    const cost = (s.tokens * 0.000003).toFixed(4);
    await send(chatId,
      `📊 *Статистика використання:*\n\n` +
      `• Запитів: ${s.count}\n` +
      `• Токенів використано: ${s.tokens.toLocaleString()}\n` +
      `• Приблизна вартість: ~$${cost}\n\n` +
      `💡 _Кеш активний — повторні запити безплатні 30 хв_`
    );
    return;
  }

  if (lower === '/favorites' || lower === '/saved') {
    const favs = getFavs(userId);
    if (!favs.length) { await send(chatId, '⭐ Збережених немає.\n\nДодай: `/save [текст]`'); return; }
    await send(chatId, `⭐ *Збережене (${favs.length}):*\n\n` + favs.map((f,i) => `${i+1}. ${f.slice(0,100)}`).join('\n\n'));
    return;
  }

  if (lower.startsWith('/save ')) {
    const content = text.slice(6).trim();
    if (!content) return;
    const favs = getFavs(userId);
    favs.push(content);
    favorites.set(String(userId), favs);
    await send(chatId, '⭐ Збережено! /favorites');
    return;
  }

  if (lower.startsWith('/subscribe ')) {
    const topic = text.slice(11).trim();
    const subs = getSubs(userId);
    if (!subs.includes(topic)) subs.push(topic);
    subscriptions.set(String(userId), subs);
    await send(chatId, `✅ Підписано: *${topic}*\nЗвіт щодня о 9:00`);
    return;
  }

  if (lower === '/subscriptions') {
    const subs = getSubs(userId);
    if (!subs.length) { await send(chatId, 'Підписок немає.\n`/subscribe [тема]`'); return; }
    await send(chatId, `📋 *Підписки:*\n${subs.map((s,i)=>`${i+1}. ${s}`).join('\n')}`);
    return;
  }

  // Визначаємо чи потрібен пошук і скільки токенів
  let prompt = text;
  let useSearch = false;
  let maxTokens = TOKENS_SIMPLE;

  const needsSearchCmd = SEARCH_COMMANDS.some(cmd => lower.startsWith(cmd));

  if (lower.startsWith('/search '))    { prompt = `Топ товари/результати для: "${text.slice(8)}". Назви, ціни, маржа, де продавати.`; useSearch = true; maxTokens = TOKENS_NORMAL; }
  else if (lower.startsWith('/trend '))     { prompt = `Тренди для ніші: "${text.slice(7)}". % зростання, топ продукти, прогноз.`; useSearch = true; maxTokens = TOKENS_NORMAL; }
  else if (lower.startsWith('/comp '))      { prompt = `Конкуренти для "${text.slice(6)}" в UK. Топ гравці, ціни, слабкі місця.`; useSearch = true; maxTokens = TOKENS_NORMAL; }
  else if (lower.startsWith('/wholesale ')) { prompt = `Оптові постачальники для "${text.slice(11)}". MOQ, ціни, надійність.`; useSearch = true; maxTokens = TOKENS_NORMAL; }
  else if (lower.startsWith('/profit '))   { prompt = `Фінансовий аналіз: "${text.slice(8)}". Маржа, ROI, витрати, ризики.`; useSearch = false; maxTokens = TOKENS_NORMAL; }
  else if (lower.startsWith('/news '))      { prompt = `Новини для "${text.slice(6)}". Топ 5 подій, вплив на бізнес.`; useSearch = true; maxTokens = TOKENS_NORMAL; }
  else if (lower === '/report')             { prompt = `Тижневий звіт: 3 тренди UK, 3 можливості, 2 ризики, рекомендації.`; useSearch = true; maxTokens = TOKENS_FULL; }
  else if (lower.startsWith('/alt '))       { prompt = `Альтернативні ніші до "${text.slice(5)}". Менша конкуренція, краща маржа.`; useSearch = true; maxTokens = TOKENS_NORMAL; }
  else {
    // Звичайне повідомлення — без пошуку якщо не схоже на запит даних
    const dataKeywords = ['знайди','пошук','тренд','ціна','продаж','конкурент','постач','вакансі','новини','виставка','ринок','amazon','ebay','uk','украін'];
    useSearch = dataKeywords.some(kw => lower.includes(kw));
    maxTokens = useSearch ? TOKENS_NORMAL : TOKENS_SIMPLE;
  }

  await typing(chatId);

  try {
    const reply = await agent(userId, prompt, useSearch, maxTokens);
    await send(chatId, reply);
  } catch (e) {
    console.error('Agent error:', e.response?.data || e.message);
    if (e.response?.status === 429) {
      await send(chatId, '⏳ Ліміт Claude API. Зачекай 1 хвилину і спробуй знову.\n\nАбо поповни баланс: console.anthropic.com/billing');
    } else {
      await send(chatId, `❌ Помилка: ${e.message}\n\nСпробуй /clear і знову.`);
    }
  }
}

// ─── WEBHOOK ───────────────────────────────────────────────────────────────
app.post('/webhook', async (req, res) => {
  res.sendStatus(200);
  const secret = req.headers['x-telegram-bot-api-secret-token'];
  if (WEBHOOK_SECRET && secret !== WEBHOOK_SECRET) return;

  const update = req.body;
  const msg = update.message || update.edited_message;
  const cb  = update.callback_query;

  if (cb) {
    const chatId = cb.message.chat.id;
    const userId = cb.from.id;
    const data   = cb.data;
    await axios.post(`${TG}/answerCallbackQuery`, { callback_query_id: cb.id }).catch(()=>{});

    if (data === 'menu_budget') {
      const s = requestStats.get(String(userId)) || { count: 0, tokens: 0 };
      const cost = (s.tokens * 0.000003).toFixed(4);
      await send(chatId, `📊 *Використання:*\n• Запитів: ${s.count}\n• Токенів: ${s.tokens.toLocaleString()}\n• ~$${cost}`);
      return;
    }

    if (MENU_PROMPTS[data]) {
      if (!isAllowed(userId) || !checkRate(userId)) return;
      await typing(chatId);
      try {
        const useSearch = NEEDS_SEARCH.includes(data);
        const maxTokens = data === 'menu_report' ? TOKENS_FULL : TOKENS_NORMAL;
        const reply = await agent(userId, MENU_PROMPTS[data], useSearch, maxTokens);
        await send(chatId, reply);
      } catch(e) {
        if (e.response?.status === 429) await send(chatId, '⏳ Ліміт API. Зачекай хвилину.');
        else await send(chatId, `❌ ${e.message}`);
      }
    }
    return;
  }

  if (!msg) return;
  const chatId = msg.chat.id;
  const userId = msg.from?.id;

  try {
    if (msg.voice || msg.audio) {
      if (!OPENAI_API_KEY) { await send(chatId, '⚠️ Голос потребує OPENAI_API_KEY.'); return; }
      await send(chatId, '🎤 Розпізнаю...');
      const fileId = (msg.voice || msg.audio).file_id;
      const { buffer, ext } = await downloadFile(fileId);
      const transcribed = await transcribe(buffer, ext);
      await send(chatId, `📝 *Розпізнано:* _${transcribed}_`);
      await handle(chatId, userId, transcribed);
      return;
    }
    if (msg.text) await handle(chatId, userId, msg.text);
  } catch (e) {
    console.error('Webhook error:', e);
    await send(chatId, '❌ Внутрішня помилка. Спробуй /clear');
  }
});

// ─── MAKE.COM INGEST ───────────────────────────────────────────────────────
app.post('/ingest', async (req, res) => {
  const auth = req.headers['authorization'];
  if (auth !== `Bearer ${WEBHOOK_SECRET}`) return res.status(401).json({ error: 'Unauthorized' });
  const { title, desc, cat, region, source } = req.body;
  if (!title) return res.status(400).json({ error: 'Missing title' });
  const entry = { id: Date.now(), cat: cat||'news', region: region||'global', title, desc: desc||'', source: source||'Make.com', time: new Date().toISOString() };
  console.log('Ingested:', title);
  res.json({ success: true, id: entry.id });
});

// ─── HEALTH ────────────────────────────────────────────────────────────────
app.get('/', (req, res) => res.json({ status: 'ok', agent: 'GlobalIntel', version: '2.1-eco' }));

// ─── START ─────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`GlobalIntel Agent v2.1 ECO running on port ${PORT}`);
  scheduleDailyReports();
});
