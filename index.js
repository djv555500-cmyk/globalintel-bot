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

// ─── RATE LIMITING ─────────────────────────────────────────────────────────
const rateLimits = new Map();
function checkRate(userId) {
  const now = Date.now(), key = String(userId);
  const d = rateLimits.get(key) || { count: 0, reset: now + 60000 };
  if (now > d.reset) { d.count = 0; d.reset = now + 60000; }
  d.count++;
  rateLimits.set(key, d);
  return d.count <= 15;
}

// ─── SECURITY ──────────────────────────────────────────────────────────────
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
    // Retry without markdown if parse error
    try { await axios.post(`${TG}/sendMessage`, { chat_id: chatId, text: text.slice(0, 4000) }); } catch {}
  }
}

async function typing(chatId) {
  try { await axios.post(`${TG}/sendChatAction`, { chat_id: chatId, action: 'typing' }); } catch {}
}

async function sendMenu(chatId, lang = 'uk') {
  const kb = {
    inline_keyboard: [
      [{ text: '🔍 Пошук товарів', callback_data: 'menu_search' }, { text: '📈 Тренди', callback_data: 'menu_trend' }],
      [{ text: '🏆 Конкуренти UK', callback_data: 'menu_comp' }, { text: '🏭 Опт постачальники', callback_data: 'menu_wholesale' }],
      [{ text: '💰 Розрахунок маржі', callback_data: 'menu_profit' }, { text: '📰 Новини ринку', callback_data: 'menu_news' }],
      [{ text: '📊 Тижневий звіт', callback_data: 'menu_report' }, { text: '💼 Вакансії UK+UA', callback_data: 'menu_jobs' }],
      [{ text: '⭐ Виставки та події', callback_data: 'menu_events' }, { text: '🔄 Альтернативи', callback_data: 'menu_alt' }]
    ]
  };
  const text = lang === 'uk'
    ? `🤖 *GlobalIntel Agent* — готовий до роботи!\n\nОбери дію або просто напиши своє завдання текстом.\nТакож можна надіслати 🎤 *голосове повідомлення* українською або англійською.`
    : `🤖 *GlobalIntel Agent* — ready!\n\nPick an action or just type your task.\nYou can also send a 🎤 *voice message* in Ukrainian or English.`;
  await send(chatId, text, { reply_markup: kb });
}

async function downloadFile(fileId) {
  const res = await axios.get(`${TG}/getFile?file_id=${fileId}`);
  const fp = res.data.result.file_path;
  const url = `https://api.telegram.org/file/bot${BOT_TOKEN}/${fp}`;
  const response = await axios.get(url, { responseType: 'arraybuffer' });
  return { buffer: Buffer.from(response.data), ext: path.extname(fp) || '.ogg' };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─── VOICE TRANSCRIPTION ───────────────────────────────────────────────────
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

// ─── CLAUDE AGENT ──────────────────────────────────────────────────────────
const SYSTEM = `Ти потужний AI-агент для бізнес-аналітики та дослідження ринку.

Твої спеціалізації:
🛒 E-commerce: топ товари UK/Global, аналіз Amazon/eBay/Etsy/Vinted
📈 Тренди: Google Trends, Product Hunt, Reddit, нові ніші
🏆 Конкуренти: аналіз гравців ринку UK, їх стратегії та слабкі місця
🏭 Постачання: Alibaba, Made-in-China, UK wholesale, MOQ, ціни
💰 Фінанси: маржа, ROI, Amazon/eBay fees, ризики, беззбитковість
📰 Новини: ринкові події, регуляції, можливості
💼 Вакансії: Indeed UK, LinkedIn, Djinni, Upwork, Fiverr
🎪 Виставки: Trade shows UK/EU, галузеві події
🔄 Альтернативи: схожі товари/ніші з кращим потенціалом

Формат відповідей:
- Структуровані звіти з розділами та emoji
- Конкретні цифри, відсотки, посилання
- Таблиці де доречно
- Висновки та рекомендації в кінці
- Мова: відповідай тією ж мовою якою питають (UA або EN)`;

const histories = new Map();
function getHistory(uid) { return histories.get(String(uid)) || []; }
function addHistory(uid, role, content) {
  const key = String(uid), h = histories.get(key) || [];
  h.push({ role, content });
  if (h.length > 24) h.splice(0, h.length - 24);
  histories.set(key, h);
}

async function agent(userId, prompt) {
  const history = getHistory(userId);
  addHistory(userId, 'user', prompt);

  const res = await axios.post('https://api.anthropic.com/v1/messages', {
    model: 'claude-sonnet-4-20250514',
    max_tokens: 4096,
    system: SYSTEM,
    tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    messages: [...history.slice(0, -1), { role: 'user', content: prompt }]
  }, {
    headers: {
      'x-api-key': CLAUDE_API_KEY,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json'
    }
  });

  const text = res.data.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
  addHistory(userId, 'assistant', text);
  return text || 'Не вдалося отримати відповідь.';
}

// ─── MENU PROMPTS ──────────────────────────────────────────────────────────
const MENU_PROMPTS = {
  menu_search:    'Знайди топ 10 товарів для продажу в UK прямо зараз. Включи: назву, середню ціну продажу, маржу, конкурентність, де продавати (Amazon/eBay/Etsy). Відсортуй за потенціалом прибутку.',
  menu_trend:     'Проаналізуй топ тренди в e-commerce UK та Global зараз. Включи: ніші що ростуть, відсоток зростання, приклади товарів, прогноз на 3-6 місяців.',
  menu_comp:      'Зроби аналіз конкурентного середовища на ринку e-commerce UK. Топ гравці, їх стратегії, ціноутворення, слабкі місця де можна зайти.',
  menu_wholesale: 'Знайди найкращих оптових постачальників для реселлінгу в UK. Alibaba, UK wholesale, MOQ, ціни, надійність, умови доставки.',
  menu_profit:    'Поясни як розрахувати маржу та ROI для продажу на Amazon UK та eBay. Включи всі комісії, витрати на доставку, митницю, та формули розрахунку.',
  menu_news:      'Дай огляд найважливіших новин ринку e-commerce та бізнесу UK за останній тиждень. Вплив на малий бізнес та можливості.',
  menu_report:    'Створи детальний тижневий бізнес-звіт: топ тренди, найприбутковіші ніші, нові можливості в UK та Global, ключові новини, рекомендації дій на наступний тиждень.',
  menu_jobs:      'Знайди актуальні вакансії та фріланс-можливості: ремоут робота UK, IT вакансії UA, фріланс на Upwork/Fiverr. Включи зарплати та вимоги.',
  menu_events:    'Знайди найближчі торгові виставки та бізнес-події в UK та EU. Назва, дата, місце, тематика, як це може бути корисно для e-commerce.',
  menu_alt:       'Запропонуй 10 альтернативних ніш для e-commerce в UK з низькою конкуренцією та хорошою маржею. Чому ці ніші перспективні зараз?'
};

// ─── SUBSCRIPTIONS & FAVORITES ─────────────────────────────────────────────
const subscriptions = new Map();
const favorites = new Map();

function getSubs(uid) { return subscriptions.get(String(uid)) || []; }
function getFavs(uid) { return favorites.get(String(uid)) || []; }

// Daily auto-report (runs at 9:00 UTC)
function scheduleDailyReports() {
  setInterval(async () => {
    const now = new Date();
    if (now.getUTCHours() === 9 && now.getUTCMinutes() === 0) {
      for (const [uid, subs] of subscriptions.entries()) {
        if (!subs.length) continue;
        try {
          const prompt = `Створи короткий ранковий звіт по темах: ${subs.join(', ')}. Топ 3 новини, 2 можливості, 1 дія на сьогодні.`;
          const reply = await agent(uid, prompt);
          await send(uid, `☀️ *Ранковий звіт*\n\n${reply}`);
        } catch (e) { console.error('Daily report error:', e.message); }
      }
    }
  }, 60000);
}

// ─── MAIN MESSAGE HANDLER ──────────────────────────────────────────────────
async function handle(chatId, userId, text) {
  if (!isAllowed(userId)) { await send(chatId, '⛔ Доступ заборонено.'); return; }
  if (!checkRate(userId)) { await send(chatId, '⏳ Забагато запитів. Зачекай хвилину.'); return; }

  const lower = text.trim().toLowerCase();

  // Commands
  if (lower === '/start')  { await sendMenu(chatId); return; }
  if (lower === '/help')   { await sendMenu(chatId); return; }
  if (lower === '/menu')   { await sendMenu(chatId); return; }

  if (lower === '/clear') {
    histories.delete(String(userId));
    await send(chatId, '🗑 Історію очищено. Починаємо з чистого листа!');
    return;
  }

  if (lower === '/favorites' || lower === '/saved') {
    const favs = getFavs(userId);
    if (!favs.length) { await send(chatId, '⭐ Збережених результатів немає.\n\nДодай командою: `/save [текст]`'); return; }
    await send(chatId, `⭐ *Збережене (${favs.length}):*\n\n` + favs.map((f,i) => `${i+1}. ${f.slice(0,100)}`).join('\n\n'));
    return;
  }

  if (lower.startsWith('/save ')) {
    const content = text.slice(6).trim();
    if (!content) return;
    const favs = getFavs(userId);
    favs.push(content);
    favorites.set(String(userId), favs);
    await send(chatId, '⭐ Збережено! Переглянути: /favorites');
    return;
  }

  if (lower.startsWith('/subscribe ')) {
    const topic = text.slice(11).trim();
    if (!topic) return;
    const subs = getSubs(userId);
    if (!subs.includes(topic)) subs.push(topic);
    subscriptions.set(String(userId), subs);
    await send(chatId, `✅ Підписано на тему: *${topic}*\nЩодня о 9:00 отримуватимеш звіт.\n\nВсі підписки: ${subs.join(', ')}`);
    return;
  }

  if (lower === '/subscriptions') {
    const subs = getSubs(userId);
    if (!subs.length) { await send(chatId, 'Підписок немає.\n\nДодай: `/subscribe [тема]`\nНаприклад: `/subscribe iPhone accessories UK`'); return; }
    await send(chatId, `📋 *Твої підписки:*\n${subs.map((s,i)=>`${i+1}. ${s}`).join('\n')}`);
    return;
  }

  // Build smart prompt for slash commands
  let prompt = text;
  if (lower.startsWith('/search '))     prompt = `Знайди та проаналізуй: "${text.slice(8)}". Включи ціни, рейтинги, потенціал заробітку, де продавати.`;
  if (lower.startsWith('/trend '))      prompt = `Аналіз трендів для ніші: "${text.slice(7)}". Google Trends, топ продукти, прогноз зростання.`;
  if (lower.startsWith('/comp '))       prompt = `Аналіз конкурентів для: "${text.slice(6)}" на ринку UK. Топ гравці, ціни, стратегії, можливості.`;
  if (lower.startsWith('/wholesale '))  prompt = `Оптові постачальники для: "${text.slice(11)}". Alibaba, UK wholesale, MOQ, ціни, надійність.`;
  if (lower.startsWith('/profit '))     prompt = `Фінансовий аналіз для: "${text.slice(8)}". Маржа, ROI, витрати, ризики, поріг беззбитковості.`;
  if (lower.startsWith('/news '))       prompt = `Останні новини та аналіз для: "${text.slice(6)}". Ключові події, вплив на бізнес, можливості.`;
  if (lower === '/report')              prompt = `Створи детальний тижневий бізнес-звіт: топ тренди UK, найприбутковіші ніші, нові можливості, ключові новини, рекомендації на тиждень.`;
  if (lower.startsWith('/alt '))        prompt = `Знайди альтернативні товари/ніші до: "${text.slice(5)}". Менша конкуренція, краща маржа, реальний попит.`;

  await typing(chatId);

  try {
    const reply = await agent(userId, prompt);
    await send(chatId, reply);
  } catch (e) {
    console.error('Agent error:', e.response?.data || e.message);
    await send(chatId, `❌ Помилка: ${e.message}\n\nСпробуй ще раз або /clear`);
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

  // Handle inline button press
  if (cb) {
    const chatId  = cb.message.chat.id;
    const userId  = cb.from.id;
    const data    = cb.data;
    await axios.post(`${TG}/answerCallbackQuery`, { callback_query_id: cb.id }).catch(()=>{});
    if (MENU_PROMPTS[data]) {
      if (!isAllowed(userId)) return;
      await typing(chatId);
      try {
        const reply = await agent(userId, MENU_PROMPTS[data]);
        await send(chatId, reply);
      } catch(e) { await send(chatId, `❌ ${e.message}`); }
    }
    return;
  }

  if (!msg) return;
  const chatId = msg.chat.id;
  const userId = msg.from?.id;

  try {
    // Voice / audio
    if (msg.voice || msg.audio) {
      if (!OPENAI_API_KEY) { await send(chatId, '⚠️ Голосові повідомлення потребують OPENAI_API_KEY.'); return; }
      await send(chatId, '🎤 Розпізнаю аудіо...');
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
    await send(chatId, '❌ Внутрішня помилка. Спробуй /clear і знову.');
  }
});

// ─── MAKE.COM INGEST ENDPOINT ──────────────────────────────────────────────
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
app.get('/', (req, res) => res.json({ status: 'ok', agent: 'GlobalIntel', version: '2.0' }));

// ─── START ─────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`GlobalIntel Agent v2.0 running on port ${PORT}`);
  scheduleDailyReports();
});
