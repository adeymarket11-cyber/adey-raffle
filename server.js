require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const { Telegraf, Markup } = require('telegraf');

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const ADMIN_CHAT_ID = (process.env.ADMIN_CHAT_ID || '').trim();
const DEFAULT_MINI_APP_URL = 'https://symposium-comments-enquiries-listprice.trycloudflare.com';
const MINI_APP_URL = (
  process.env.MINI_APP_URL ||
  process.env.WEBAPP_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  DEFAULT_MINI_APP_URL
).trim();

const agent = new https.Agent({
  keepAlive: true,
  family: 4,
  timeout: 8000
});

const bot = new Telegraf(BOT_TOKEN, {
  telegram: { agent }
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const imagesDir = path.join(__dirname, 'public', 'images');
if (!fs.existsSync(imagesDir)) fs.mkdirSync(imagesDir, { recursive: true });

const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
const dataFilePath = path.join(dataDir, 'raffle-data.json');

const DEFAULT_PRIZE_IMAGE = 'https://images.unsplash.com/photo-1555041469-a586c61ea9bc?auto=format&fit=crop&w=900&q=80';
const DEFAULT_PRIZE_NAME = 'ዘመናዊ የቤት እቃ እጣ';

let raffleConfig = {
  prizeName: DEFAULT_PRIZE_NAME,
  prizeImage: DEFAULT_PRIZE_IMAGE,
  prizeImages: [DEFAULT_PRIZE_IMAGE],
  totalTickets: 100,
  ticketPrice: 100,
  isPostActive: true
};

let tickets = {};
let bookings = {};
let adminPostDrafts = {};
let userLanguages = {};
let lastWinner = null;

let saveQueue = Promise.resolve();
let bookingQueue = Promise.resolve();

function enqueueBooking(taskFn) {
  const run = bookingQueue.then(taskFn, taskFn);
  bookingQueue = run.catch(() => {});
  return run;
}

function saveState() {
  const snapshot = JSON.stringify(
    {
      raffleConfig,
      tickets,
      bookings,
      lastWinner
    },
    null,
    2
  );
  saveQueue = saveQueue
    .then(() => fs.promises.writeFile(dataFilePath, snapshot, 'utf8'))
    .catch((err) => console.error('Failed to save raffle state:', err.message));
  return saveQueue;
}

function rebuildTickets(count) {
  const safeCount = Math.max(1, Math.min(5000, Number(count) || 100));
  raffleConfig.totalTickets = safeCount;
  tickets = {};
  for (let i = 1; i <= safeCount; i++) {
    tickets[i] = { number: i, status: 'available', buyer: null, phone: null, transactionId: null, telegramUserId: null };
  }
  bookings = {};
  lastWinner = null;
  return saveState();
}

function resizeTicketsPreservingBookings(newCount) {
  const safeCount = Math.max(1, Math.min(5000, Number(newCount) || 100));
  const maxExistingNum = Math.max(
    safeCount,
    ...Object.values(tickets)
      .filter((t) => t && (t.status === 'booked' || t.status === 'pending'))
      .map((t) => Number(t.number) || 0)
  );

  const updatedTickets = {};
  for (let i = 1; i <= maxExistingNum; i++) {
    const existing = tickets[i];
    if (i <= safeCount) {
      updatedTickets[i] = existing
        ? { ...existing, number: i }
        : { number: i, status: 'available', buyer: null, phone: null, transactionId: null, telegramUserId: null };
    } else if (existing && (existing.status === 'booked' || existing.status === 'pending')) {
      updatedTickets[i] = { ...existing, number: i };
    }
  }

  tickets = updatedTickets;
  raffleConfig.totalTickets = maxExistingNum;
  return saveState();
}

function normalizeImages(cfg) {
  const list = Array.isArray(cfg && cfg.prizeImages) && cfg.prizeImages.length
    ? cfg.prizeImages.filter(Boolean)
    : (cfg && cfg.prizeImage ? [cfg.prizeImage] : [DEFAULT_PRIZE_IMAGE]);
  return list.slice(0, 3);
}

function loadState() {
  if (!fs.existsSync(dataFilePath)) {
    rebuildTickets(100);
    return;
  }
  try {
    const raw = fs.readFileSync(dataFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed.raffleConfig) {
      const imgs = normalizeImages(parsed.raffleConfig);
      raffleConfig = {
        prizeName: parsed.raffleConfig.prizeName || DEFAULT_PRIZE_NAME,
        prizeImage: imgs[0] || DEFAULT_PRIZE_IMAGE,
        prizeImages: imgs,
        totalTickets: Math.max(1, Math.min(5000, Number(parsed.raffleConfig.totalTickets) || 100)),
        ticketPrice: Math.max(1, Number(parsed.raffleConfig.ticketPrice) || 100),
        isPostActive: typeof parsed.raffleConfig.isPostActive === 'boolean' ? parsed.raffleConfig.isPostActive : true
      };
    }
    if (parsed.tickets && typeof parsed.tickets === 'object') {
      tickets = parsed.tickets;
    } else {
      rebuildTickets(raffleConfig.totalTickets);
      return;
    }
    bookings = parsed.bookings && typeof parsed.bookings === 'object' ? parsed.bookings : {};
    lastWinner = parsed.lastWinner || null;
  } catch (err) {
    console.error('Failed to load saved state, rebuilding default:', err.message);
    rebuildTickets(100);
  }
}

loadState();

function isAdmin(ctx) {
  if (!ADMIN_CHAT_ID) return true;
  const chatId = ctx.chat && ctx.chat.id;
  const fromId = ctx.from && ctx.from.id;
  return String(chatId) === String(ADMIN_CHAT_ID) || String(fromId) === String(ADMIN_CHAT_ID);
}

function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    https
      .get(url, { agent }, (response) => {
        if (response.statusCode !== 200) {
          file.close();
          fs.unlink(destPath, () => {});
          return reject(new Error(`Download failed with status ${response.statusCode}`));
        }
        response.pipe(file);
        file.on('finish', () => file.close(resolve));
      })
      .on('error', (err) => {
        file.close();
        fs.unlink(destPath, () => {});
        reject(err);
      });
  });
}

function getBookedTickets() {
  return Object.values(tickets).filter((t) => t.status === 'booked');
}

function pickRandomWinner(excludeNumber = null) {
  const bookedList = getBookedTickets();
  if (!bookedList.length) return null;

  const candidates =
    excludeNumber !== null && bookedList.length > 1
      ? bookedList.filter((t) => t.number !== excludeNumber)
      : bookedList;

  const idx = crypto.randomInt(0, candidates.length);
  const chosen = candidates[idx];
  lastWinner = {
    number: chosen.number,
    buyer: chosen.buyer || 'N/A',
    phone: chosen.phone || 'N/A',
    telegramUserId: chosen.telegramUserId || null,
    prizeName: raffleConfig.prizeName,
    confirmed: false,
    drawnAt: new Date().toISOString()
  };
  saveState();
  return lastWinner;
}

function formatWinnerMessage(winner) {
  return (
    `🎲 የዕጣ አሸናፊ ተመርጧል!\n\n` +
    `🛋️ እቃ: ${winner.prizeName}\n` +
    `🎟️ አሸናፊ ቁጥር: #${winner.number}\n` +
    `👤 ስም: ${winner.buyer}\n` +
    `📞 ስልክ: ${winner.phone}`
  );
}

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.get('/api/config', (req, res) => {
  res.json(raffleConfig);
});

app.get('/api/tickets', (req, res) => {
  res.json({
    config: raffleConfig,
    tickets: Object.values(tickets),
    winner: lastWinner && lastWinner.confirmed ? lastWinner : null
  });
});

app.get('/api/booking-status/:id', (req, res) => {
  const b = bookings[req.params.id];
  if (!b) return res.status(404).json({ error: 'Not found' });
  res.json(b);
});

app.post('/api/book', async (req, res) => {
  const bookingId = Date.now().toString();
  let selectedNumbers = [];

  try {
    if (!raffleConfig.isPostActive) {
      return res.status(400).json({ error: 'አዲስ እቃ post እስኪደረግ እጠብቁ።' });
    }

    const rawNumbers = req.body.numbers;
    selectedNumbers = Array.isArray(rawNumbers) ? rawNumbers : JSON.parse(rawNumbers || '[]');
    selectedNumbers = [...new Set(selectedNumbers.map(Number).filter((n) => !Number.isNaN(n)))];

    const name = String(req.body.name || '').trim();
    const phone = String(req.body.phone || '').trim();
    const transactionId = String(req.body.transactionId || '').trim();
    const telegramUserId = req.body.telegramUserId || null;
    const telegramUsername = req.body.telegramUsername || null;

    if (!selectedNumbers.length) {
      return res.status(400).json({ error: 'እባክዎ ቢያንስ አንድ የእጣ ቁጥር ይምረጡ።' });
    }

    if (!name || !phone || !transactionId) {
      return res.status(400).json({ error: 'እባክዎ ስም፣ ስልክ ቁጥር እና Transaction ID ያስገቡ።' });
    }

    const totalAmount = selectedNumbers.length * raffleConfig.ticketPrice;

    await enqueueBooking(async () => {
      for (const num of selectedNumbers) {
        if (!tickets[num]) {
          throw Object.assign(new Error(`ቁጥር ${num} በዝርዝሩ ውስጥ የለም!`), { statusCode: 400 });
        }
        if (tickets[num].status !== 'available') {
          throw Object.assign(new Error(`ቁጥር ${num} ቀድሞ ተይዟል!`), { statusCode: 400 });
        }
      }

      selectedNumbers.forEach((num) => {
        tickets[num] = {
          number: num,
          status: 'pending',
          buyer: name,
          phone: phone,
          transactionId,
          telegramUserId
        };
      });

      bookings[bookingId] = {
        id: bookingId,
        numbers: selectedNumbers,
        totalAmount,
        transactionId,
        telegramUserId,
        status: 'pending'
      };
    });

    await saveState();

    const numsText = selectedNumbers.join(', ');
    const safeNumsDisplay =
      numsText.length > 1800
        ? `${numsText.slice(0, 1800)}... (ድምር ${selectedNumbers.length} ቁጥሮች)`
        : numsText;

    const messageText =
      `🎟 አዲስ የእጣ ጥያቄ\n\n` +
      `👤 ስም: ${name}\n` +
      `📞 ስልክ: ${phone}\n` +
      `🔢 የተመረጡ ቁጥሮች (${selectedNumbers.length}): ${safeNumsDisplay}\n` +
      `💰 ጠቅላላ ክፍያ: ${totalAmount.toLocaleString()} ብር\n` +
      `🧾 Transaction ID: ${transactionId}\n` +
      `📩 ደረሰኝ/ፎቶ ካለ: @adey_shop\n` +
      `🆔 Telegram: ${telegramUsername ? '@' + telegramUsername : telegramUserId || 'N/A'}`;

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('✅ Approve', `approve_${bookingId}`),
        Markup.button.callback('❌ Reject', `reject_${bookingId}`)
      ]
    ]);

    if (ADMIN_CHAT_ID) {
      bot.telegram.sendMessage(ADMIN_CHAT_ID, messageText, keyboard).catch((tgErr) => {
        console.error('Telegram sendMessage failed:', tgErr.message);
      });
    }

    res.json({
      success: true,
      bookingId,
      totalAmount,
      message: 'ክፍያዋ እስኪረጋገጥ ይጠብቁ...'
    });
  } catch (err) {
    console.error('Booking failed:', err && err.stack ? err.stack : err);
    await enqueueBooking(async () => {
      selectedNumbers.forEach((num) => {
        if (tickets[num] && tickets[num].status === 'pending') {
          tickets[num] = { number: num, status: 'available', buyer: null, phone: null, transactionId: null, telegramUserId: null };
        }
      });
      if (bookings[bookingId]) delete bookings[bookingId];
    }).catch(() => {});

    if (err && err.statusCode === 400) {
      return res.status(400).json({ error: err.message });
    }
    res.status(500).json({ error: 'የኔትወርክ ግንኙነት ተቋርጧል፣ እንደገና ይሞክሩ።' });
  }
});

async function updateAdminMessage(ctx, suffix) {
  const msg = ctx.callbackQuery && ctx.callbackQuery.message;
  if (!msg) return;
  const baseText = msg.caption || msg.text || '';
  if (!baseText) return;
  const fullText = `${baseText}\n\n${suffix}`.slice(0, 4000);
  if (msg.caption) {
    await ctx.editMessageCaption(fullText);
  } else {
    await ctx.editMessageText(fullText);
  }
}

async function handleApproveBooking(ctx, bookingId, fallbackNums = [], fallbackTgId = null) {
  const booking = bookings[bookingId];
  const nums = booking && Array.isArray(booking.numbers) && booking.numbers.length
    ? booking.numbers
    : fallbackNums;
  const buyerTgId = booking && booking.telegramUserId ? booking.telegramUserId : fallbackTgId;

  try {
    await enqueueBooking(async () => {
      nums.forEach((num) => {
        if (!tickets[num]) {
          tickets[num] = { number: num, status: 'booked', buyer: null, phone: null, transactionId: null, telegramUserId: buyerTgId || null };
        } else {
          tickets[num].status = 'booked';
        }
      });

      if (bookings[bookingId]) {
        bookings[bookingId].status = 'approved';
      }
    });

    await saveState();

    await ctx.answerCbQuery('Approve ተደርጓል!').catch(() => {});
    await updateAdminMessage(ctx, '✅ Approve (ጸድቋል)').catch((err) => {
      console.error('editMessage error:', err.message);
    });

    if (buyerTgId && /^\d+$/.test(String(buyerTgId))) {
      bot.telegram.sendMessage(
        buyerTgId,
        `🎉 የመረጡት የእጣ ቁጥር (${nums.join(', ')}) Approve ተደርጓል።`
      ).catch(() => {});
    }
  } catch (err) {
    console.error('Approve action error:', err.message);
    await ctx.answerCbQuery('ስህተት ተፈጥሯል፣ እንደገና ይሞክሩ').catch(() => {});
  }
}

async function handleRejectBooking(ctx, bookingId, fallbackNums = [], fallbackTgId = null) {
  const booking = bookings[bookingId];
  const nums = booking && Array.isArray(booking.numbers) && booking.numbers.length
    ? booking.numbers
    : fallbackNums;
  const buyerTgId = booking && booking.telegramUserId ? booking.telegramUserId : fallbackTgId;

  try {
    await enqueueBooking(async () => {
      nums.forEach((num) => {
        if (tickets[num]) {
          tickets[num] = { number: num, status: 'available', buyer: null, phone: null, transactionId: null, telegramUserId: null };
        }
      });

      if (bookings[bookingId]) {
        bookings[bookingId].status = 'rejected';
      }
    });

    await saveState();

    await ctx.answerCbQuery('Reject ተደርጓል!').catch(() => {});
    await updateAdminMessage(ctx, '❌ Reject (ውድቅ ተደርጓል)').catch((err) => {
      console.error('editMessage error:', err.message);
    });

    if (buyerTgId && /^\d+$/.test(String(buyerTgId))) {
      bot.telegram.sendMessage(
        buyerTgId,
        `⚠️ የመረጡት የእጣ ቁጥር (${nums.join(', ')}) Reject ተደርጓል።`
      ).catch(() => {});
    }
  } catch (err) {
    console.error('Reject action error:', err.message);
    await ctx.answerCbQuery('ስህተት ተፈጥሯል፣ እንደገና ይሞክሩ').catch(() => {});
  }
}

bot.action(/^approve_(\d+)$/, async (ctx) => {
  await handleApproveBooking(ctx, ctx.match[1]);
});

bot.action(/^approve_(\d+)_([\d-]+)_([^_]+)$/, async (ctx) => {
  const bookingId = ctx.match[1];
  const nums = ctx.match[2].split('-').map(Number).filter((n) => !Number.isNaN(n));
  const buyerTgId = ctx.match[3];
  await handleApproveBooking(ctx, bookingId, nums, buyerTgId);
});

bot.action(/^reject_(\d+)$/, async (ctx) => {
  await handleRejectBooking(ctx, ctx.match[1]);
});

bot.action(/^reject_(\d+)_([\d-]+)_([^_]+)$/, async (ctx) => {
  const bookingId = ctx.match[1];
  const nums = ctx.match[2].split('-').map(Number).filter((n) => !Number.isNaN(n));
  const buyerTgId = ctx.match[3];
  await handleRejectBooking(ctx, bookingId, nums, buyerTgId);
});

async function sendLanguagePrompt(ctx) {
  const firstName = ctx.from && ctx.from.first_name ? ctx.from.first_name : 'Friend';

  const message =
    `🌐 *እባክዎ ቋንቋ ይምረጡ / Please choose your language*\n` +
    `ሰላም *${firstName}*! Welcome to *Adey Furniture Raffle*.`;

  const keyboard = Markup.inlineKeyboard([
    [
      Markup.button.callback('🇪🇹 አማርኛ', 'lang_am'),
      Markup.button.callback('🇬🇧 English', 'lang_en')
    ]
  ]);

  try {
    await ctx.reply(message, {
      parse_mode: 'Markdown',
      ...keyboard
    });
  } catch (err) {
    console.error('Error in sendLanguagePrompt:', err.message);
    await ctx.reply('Please choose language / ቋንቋ ይምረጡ:', keyboard);
  }
}

async function sendMainMenuByLang(ctx, lang) {
  const firstName = ctx.from && ctx.from.first_name ? ctx.from.first_name : (lang === 'en' ? 'Friend' : 'ወዳጃችን');
  const currentPrize = raffleConfig.isPostActive ? raffleConfig.prizeName : DEFAULT_PRIZE_NAME;
  const priceText = `${raffleConfig.ticketPrice.toLocaleString()} ብር`;

  if (lang === 'en') {
    const welcomeEn =
      `🛋️ *Welcome to Adey Furniture Raffle, ${firstName}!*\n\n` +
      `Win modern furniture easily through our raffle tickets.\n` +
      `✨ *Current Item:* ${currentPrize}\n` +
      `🎟️ *Ticket Price:* ${priceText}\n\n` +
      `*How to participate:*\n` +
      `1️⃣ Tap *«🎟️ Buy Ticket (Raffle App)»*\n` +
      `2️⃣ Pick your ticket number(s) and complete payment\n` +
      `3️⃣ Enter your *Transaction ID* to submit right away!`;

    const keyboardEn = Markup.inlineKeyboard([
      [Markup.button.webApp('🎟️ Buy Ticket (Raffle App)', MINI_APP_URL)],
      [
        Markup.button.callback('📌 How it works?', 'how_it_works_en'),
        Markup.button.url('📞 Contact Support', 'https://t.me/adey_shop')
      ]
    ]);

    try {
      await ctx.reply(welcomeEn, { parse_mode: 'Markdown', ...keyboardEn });
    } catch (err) {
      await ctx.reply(`Welcome to Adey Furniture Raffle (${priceText}/ticket)!`, keyboardEn);
    }
    return;
  }

  const welcomeAm =
    `🛋️ *እንኳን ወደ አደይ የቤት እቃዎች እጣ በደህና መጡ፣ ${firstName}!*\n\n` +
    `ዘመናዊ የቤት እቃዎችን በቀላል ዕጣ ለማሸነፍ እድሉን ይጠቀሙ።\n` +
    `✨ *የአሁኑ እቃ:* ${currentPrize}\n` +
    `🎟️ *የአንድ ቲኬት ዋጋ:* ${priceText}\n\n` +
    `*እንዴት እንደሚቆርጡ:*\n` +
    `1️⃣ *«🎟️ ዕጣ ቁረጥ (Raffle App)»* የሚለውን ቁልፍ ይጫኑ\n` +
    `2️⃣ የሚፈልጉትን የእጣ ቁጥር ይምረጡ እና ክፍያ ይፈጽሙ\n` +
    `3️⃣ *Transaction ID* በማስገባት ዕጣዎን ወዲያውኑ ያስመዝግቡ!`;

  const keyboardAm = Markup.inlineKeyboard([
    [Markup.button.webApp('🎟️ ዕጣ ቁረጥ (Raffle App)', MINI_APP_URL)],
    [
      Markup.button.callback('📌 እንዴት ይሰራል?', 'how_it_works_am'),
      Markup.button.url('📞 እርዳታ', 'https://t.me/adey_shop')
    ]
  ]);

  try {
    await ctx.reply(welcomeAm, { parse_mode: 'Markdown', ...keyboardAm });
  } catch (err) {
    await ctx.reply(`እንኳን ወደ አደይ የቤት እቃዎች እጣ በደህና መጡ (${priceText}/ቲኬት)!`, keyboardAm);
  }
}

bot.command('start', async (ctx) => {
  await sendLanguagePrompt(ctx);
});

bot.action('lang_am', async (ctx) => {
  const userKey = ctx.from && ctx.from.id ? String(ctx.from.id) : null;
  if (userKey) userLanguages[userKey] = 'am';
  await ctx.answerCbQuery('አማርኛ ተመርጧል').catch(() => {});
  await sendMainMenuByLang(ctx, 'am');
});

bot.action('lang_en', async (ctx) => {
  const userKey = ctx.from && ctx.from.id ? String(ctx.from.id) : null;
  if (userKey) userLanguages[userKey] = 'en';
  await ctx.answerCbQuery('English selected').catch(() => {});
  await sendMainMenuByLang(ctx, 'en');
});

bot.action('how_it_works_am', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  await ctx.reply(
    `📌 *የአቆራረጥ ሂደት:*\n\n` +
    `1️⃣ ወደ *Raffle App* ገብተው ክፍት (Available) የሆኑ የእጣ ቁጥሮችን ይምረጡ።\n` +
    `2️⃣ ስምዎን፣ ስልክ ቁጥርዎን እና የከፈሉበትን *Transaction ID* ያስገቡ።\n` +
    `3️⃣ ክፍያው ሲረጋገጥ ዕጣዎ *Approve* ተደርጎ ወዲያውኑ ይመዘገባል።`,
    { parse_mode: 'Markdown' }
  );
});

bot.action('how_it_works_en', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  await ctx.reply(
    `📌 *How it works:*\n\n` +
    `1️⃣ Open the *Raffle App* and select available ticket numbers.\n` +
    `2️⃣ Enter your name, phone number, and payment *Transaction ID*.\n` +
    `3️⃣ Once verified and approved, your ticket is confirmed!`,
    { parse_mode: 'Markdown' }
  );
});

bot.command('stats', async (ctx) => {
  if (!isAdmin(ctx)) return;
  const all = Object.values(tickets);
  const booked = all.filter((t) => t.status === 'booked').length;
  const pending = all.filter((t) => t.status === 'pending').length;
  const available = all.filter((t) => t.status === 'available').length;
  const confirmedIncome = booked * raffleConfig.ticketPrice;

  return ctx.reply(
    `📊 የእጣ አጠቃላይ ሁኔታ\n\n` +
    `🛋️ እቃ: ${raffleConfig.prizeName}\n` +
    `🖼️ ፎቶ ብዛት: ${normalizeImages(raffleConfig).length}\n` +
    `📌 ሁኔታ: ${raffleConfig.isPostActive ? 'ክፍት (Active)' : 'ተዘግቷል (Waiting for post)'}\n` +
    `💰 የአንድ ቲኬት ዋጋ: ${raffleConfig.ticketPrice} ብር\n` +
    `🎟️ አጠቃላይ ቲኬት: ${raffleConfig.totalTickets}\n` +
    `✅ የጸደቁ (Booked): ${booked}\n` +
    `⏳ በመጠባበቅ ላይ (Pending): ${pending}\n` +
    `⬜ ክፍት (Available): ${available}\n` +
    `💵 የተረጋገጠ ገቢ: ${confirmedIncome.toLocaleString()} ብር`
  );
});

bot.command('booked', async (ctx) => {
  if (!isAdmin(ctx)) return;
  const bookedList = getBookedTickets();
  if (!bookedList.length) {
    return ctx.reply('ℹ️ እስካሁን Approve የተደረገ (booked) ቲኬት የለም።');
  }

  const lines = bookedList.map(
    (t) => `#${t.number} — ${t.buyer || 'N/A'} (${t.phone || 'N/A'})`
  );
  const text = `🎟️ የጸደቁ ቲኬቶች (${bookedList.length} / ${raffleConfig.totalTickets}):\n\n` + lines.join('\n');
  return ctx.reply(text.slice(0, 4000));
});

bot.command('draw', async (ctx) => {
  if (!isAdmin(ctx)) return;
  const winner = pickRandomWinner();
  if (!winner) {
    return ctx.reply('⚠️ አሸናፊ ለማውጣት ቢያንስ አንድ Approve የተደረገ (booked) ቲኬት ያስፈልጋል።');
  }

  const keyboard = Markup.inlineKeyboard([
    [
      Markup.button.callback('🏆 አሸናፊ አጽድቅ', `confirm_winner_${winner.number}`),
      Markup.button.callback('🔄 ድጋሚ አውጣ', 'redraw_winner')
    ]
  ]);

  return ctx.reply(formatWinnerMessage(winner), keyboard);
});

bot.action('redraw_winner', async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCbQuery('Admin only');

  try {
    const prevNumber = lastWinner ? lastWinner.number : null;
    const winner = pickRandomWinner(prevNumber);
    if (!winner) {
      await ctx.answerCbQuery('ምንም booked ቲኬት የለም');
      return;
    }

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('🏆 አሸናፊ አጽድቅ', `confirm_winner_${winner.number}`),
        Markup.button.callback('🔄 ድጋሚ አውጣ', 'redraw_winner')
      ]
    ]);

    const timeTag = new Date().toLocaleTimeString('en-GB', { hour12: false });
    const updatedText = `${formatWinnerMessage(winner)}\n\n🔄 ድጋሚ የወጣ (${timeTag})`;

    await Promise.all([
      ctx.answerCbQuery(`አዲስ ቁጥር #${winner.number}`),
      ctx.editMessageText(updatedText, keyboard)
    ]);
  } catch (err) {
    console.error('redraw_winner error:', err.message);
    await ctx.answerCbQuery('ድጋሚ ማውጣት አልተቻለም').catch(() => {});
  }
});

bot.action(/^confirm_winner_(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCbQuery('Admin only');
  const num = Number(ctx.match[1]);
  const ticket = tickets[num];

  if (!ticket || ticket.status !== 'booked') {
    await ctx.answerCbQuery('ቲኬቱ booked አይደለም');
    return;
  }

  lastWinner = {
    number: num,
    buyer: ticket.buyer || 'N/A',
    phone: ticket.phone || 'N/A',
    telegramUserId: ticket.telegramUserId || null,
    prizeName: raffleConfig.prizeName,
    confirmed: true,
    confirmedAt: new Date().toISOString()
  };

  await saveState();

  await Promise.all([
    ctx.answerCbQuery('አሸናፊ ተረጋግጧል!'),
    ctx.editMessageText(`${formatWinnerMessage(lastWinner)}\n\n🏆 ✅ አሸናፊው በይፋ ጸድቋል!`)
  ]);

  if (lastWinner.telegramUserId) {
    bot.telegram.sendMessage(
      lastWinner.telegramUserId,
      `🏆 እንኳን ደስ አለዎት! በ "${lastWinner.prizeName}" እጣ የመረጡት የእጣ ቁጥር #${lastWinner.number} አሸናፊ ሆኗል!`
    ).catch(() => {});
  }
});

function promptNameStep(ctx, draft) {
  draft.step = 'waiting_name';
  return ctx.reply(
    `📸 ${draft.images.length} ፎቶ${draft.images.length > 1 ? 'ዎች' : ''} ተቀምጠዋል።\n\n1️⃣ የእቃውን ስም ይጻፉ\n(ያለውን "${raffleConfig.prizeName}" ለመጠቀም "-" ይላኩ ወይም ለማቋረጥ /cancel ይበሉ)`
  );
}

bot.command('editpost', async (ctx) => {
  if (!isAdmin(ctx)) return;
  const userKey = String(ctx.from.id);
  adminPostDrafts[userKey] = {
    mode: 'edit',
    step: 'edit_waiting_name',
    images: normalizeImages(raffleConfig),
    name: raffleConfig.prizeName,
    totalTickets: raffleConfig.totalTickets,
    ticketPrice: raffleConfig.ticketPrice
  };

  return ctx.reply(
    `✏️ *የተለጠፈውን እቃ ማስተካከል (Edit Post)*\n\n` +
    `1️⃣ አዲሱን የእቃ ስም ይጻፉ\n` +
    `(ያለውን *"${raffleConfig.prizeName}"* ለመጠቀም \`-\` ይላኩ ወይም ለማቋረጥ /cancel ይበሉ)`,
    { parse_mode: 'Markdown' }
  );
});

bot.on('photo', async (ctx) => {
  if (!isAdmin(ctx)) return;

  try {
    const userKey = String(ctx.from.id);
    let draft = adminPostDrafts[userKey];

    if (draft && draft.step !== 'collecting_photos') {
      return ctx.reply('⚠️ አሁን የእቃውን ዝርዝር እየሞሉ ነው። ለማቋረጥ /cancel ይላኩ።');
    }

    if (!draft) {
      draft = {
        mode: 'create',
        step: 'collecting_photos',
        images: [],
        name: raffleConfig.prizeName,
        totalTickets: raffleConfig.totalTickets,
        ticketPrice: raffleConfig.ticketPrice
      };
      adminPostDrafts[userKey] = draft;
    }

    if (draft.images.length >= 3) {
      return promptNameStep(ctx, draft);
    }

    const photos = ctx.message.photo;
    const bestPhoto = photos[photos.length - 1];
    const fileLink = await ctx.telegram.getFileLink(bestPhoto.file_id);

    const filename = `prize-${Date.now()}-${draft.images.length + 1}.jpg`;
    const savePath = path.join(imagesDir, filename);
    await downloadFile(fileLink.href, savePath);
    draft.images.push(`/images/${filename}`);

    if (draft.images.length >= 3) {
      return promptNameStep(ctx, draft);
    }

    return ctx.reply(
      `🖼️ ፎቶ ${draft.images.length}/3 ተቀምጧል።\n` +
      `ተጨማሪ ፎቶ (2ኛ ወይም 3ኛ) ይላኩ ወይም ወደ ስም ለማለፍ /done ይላኩ።`
    );
  } catch (err) {
    console.error('Admin photo step error:', err.message);
    return ctx.reply('❌ ፎቶውን ማስቀመጥ አልተቻለም፣ እንደገና ይሞክሩ።');
  }
});

bot.command('done', async (ctx) => {
  if (!isAdmin(ctx)) return;
  const userKey = String(ctx.from.id);
  const draft = adminPostDrafts[userKey];
  if (!draft || draft.step !== 'collecting_photos' || !draft.images.length) {
    return;
  }
  return promptNameStep(ctx, draft);
});

bot.command('cancel', (ctx) => {
  if (!isAdmin(ctx)) return;
  const userKey = String(ctx.from.id);
  if (adminPostDrafts[userKey]) {
    delete adminPostDrafts[userKey];
    return ctx.reply('🚫 ሂደቱ ተቋርጧል።');
  }
});

bot.command('deletepost', async (ctx) => {
  if (!isAdmin(ctx)) return;

  const oldImages = normalizeImages(raffleConfig);
  oldImages.forEach((imgPath) => {
    if (imgPath && imgPath.startsWith('/images/prize-')) {
      const oldFile = path.join(__dirname, 'public', imgPath);
      fs.unlink(oldFile, () => {});
    }
  });

  raffleConfig.prizeName = DEFAULT_PRIZE_NAME;
  raffleConfig.prizeImage = DEFAULT_PRIZE_IMAGE;
  raffleConfig.prizeImages = [DEFAULT_PRIZE_IMAGE];
  raffleConfig.isPostActive = false;
  lastWinner = null;
  await saveState();

  return ctx.reply('🗑️ የተለጠፈው እቃ ተሰርዟል። አዲስ እቃ post እስኪደረግ ደንበኞች መቁረጥ አይችሉም።');
});

bot.command('resettickets', async (ctx) => {
  if (!isAdmin(ctx)) return;
  await rebuildTickets(raffleConfig.totalTickets);
  return ctx.reply(`🔄 ሁሉም ${raffleConfig.totalTickets} ቲኬቶች እንደገና ክፍት (available) ተደርገዋል።`);
});

bot.command('unbook', async (ctx) => {
  if (!isAdmin(ctx)) return;

  const rawText = (ctx.message.text || '').replace(/^\/unbook\s*/i, '').trim();
  if (!rawText) {
    return ctx.reply('⚠️ እባክዎ የሚመለሰውን ቁጥር ያስገቡ። ለምሳሌ: `/unbook 260` ወይም `/unbook 260, 261`', {
      parse_mode: 'Markdown'
    });
  }

  const targetNums = [...new Set(
    rawText
      .split(/[\s,]+/)
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
  )];

  if (!targetNums.length) {
    return ctx.reply('⚠️ ትክክለኛ የቲኬት ቁጥር ያስገቡ።');
  }

  const updated = [];
  const notFound = [];
  const notifyByUser = {};

  await enqueueBooking(async () => {
    for (const num of targetNums) {
      if (!tickets[num]) {
        notFound.push(num);
        continue;
      }

      const prevTicket = tickets[num];
      const buyerTgId = prevTicket && prevTicket.telegramUserId ? String(prevTicket.telegramUserId) : null;

      tickets[num] = {
        number: num,
        status: 'available',
        buyer: null,
        phone: null,
        transactionId: null,
        telegramUserId: null
      };
      updated.push(num);

      if (buyerTgId && /^\d+$/.test(buyerTgId)) {
        if (!notifyByUser[buyerTgId]) notifyByUser[buyerTgId] = [];
        notifyByUser[buyerTgId].push(num);
      }
    }
  });

  if (updated.length) {
    await saveState();
  }

  for (const [buyerTgId, removedNums] of Object.entries(notifyByUser)) {
    bot.telegram
      .sendMessage(
        buyerTgId,
        `⚠️ የመረጡት የእጣ ቁጥር (${removedNums.join(', ')}) ተሰርዟል።`
      )
      .catch(() => {});
  }

  let replyText = '';
  if (updated.length) {
    replyText += `↩️ ቁጥር (${updated.join(', ')}) ከተያዘበት ተመልሶ ክፍት (available) ሆኗል — ለቆረጠው ተጠቃሚም ማሳወቂያ ተልኳል።`;
  }
  if (notFound.length) {
    replyText += `${replyText ? '\n' : ''}⚠️ በዝርዝሩ ያልተገኙ ቁጥሮች: ${notFound.join(', ')}`;
  }

  return ctx.reply(replyText);
});

bot.on('text', async (ctx) => {
  if (!isAdmin(ctx)) return;
  const text = (ctx.message.text || '').trim();
  if (text.startsWith('/')) return;

  const userKey = String(ctx.from.id);
  const draft = adminPostDrafts[userKey];
  if (!draft || draft.step === 'collecting_photos') return;

  if (draft.mode === 'edit') {
    if (draft.step === 'edit_waiting_name') {
      if (text !== '-') {
        draft.name = text;
      }
      draft.step = 'edit_waiting_tickets';
      return ctx.reply(
        `2️⃣ አጠቃላይ የቲኬት ብዛት ስንት ይሁን?\n(ለምሳሌ ከ 400 ወደ 250 ለመቀነስ ቁጥር ያስገቡ — ያለውን ${draft.totalTickets} ለመጠቀም "-" ይላኩ)`
      );
    }

    if (draft.step === 'edit_waiting_tickets') {
      if (text !== '-') {
        const count = Number(text);
        if (Number.isNaN(count) || count < 1 || count > 5000) {
          return ctx.reply('⚠️ እባክዎ ትክክለኛ ቁጥር ያስገቡ (ከ 1 እስከ 5000)።');
        }
        draft.totalTickets = Math.floor(count);
      }
      draft.step = 'edit_waiting_price';
      return ctx.reply(
        `3️⃣ የአንድ ቲኬት ዋጋ (ብር) ስንት ይሁን?\n(ያለውን ${draft.ticketPrice} ብር ለመጠቀም "-" ይላኩ)`
      );
    }

    if (draft.step === 'edit_waiting_price') {
      if (text !== '-') {
        const price = Number(text);
        if (Number.isNaN(price) || price < 1) {
          return ctx.reply('⚠️ እባክዎ ከ 0 በላይ የሆነ የብር መጠን ያስገቡ።');
        }
        draft.ticketPrice = price;
      }

      raffleConfig.prizeName = draft.name;
      raffleConfig.ticketPrice = draft.ticketPrice;
      raffleConfig.isPostActive = true;

      await resizeTicketsPreservingBookings(draft.totalTickets);
      delete adminPostDrafts[userKey];

      return ctx.reply(
        `✏️ የእቃው መረጃ በተሳካ ሁኔታ ተስተካክሏል!\n\n` +
        `🛋️ እቃ: ${raffleConfig.prizeName}\n` +
        `🎟️ አጠቃላይ ቲኬት: ${raffleConfig.totalTickets}\n` +
        `💰 የአንድ ቲኬት ዋጋ: ${raffleConfig.ticketPrice} ብር\n` +
        `ℹ️ የቆረጡ / በመጠባበቅ ላይ ያሉ ቲኬቶች ተጠብቀዋል።`
      );
    }
    return;
  }

  if (draft.step === 'waiting_name') {
    if (text !== '-') {
      draft.name = text;
    }
    draft.step = 'waiting_tickets';
    return ctx.reply(
      `2️⃣ የቲኬት ብዛት ስንት ይሁን?\n(ለምሳሌ 100 ወይም 500 — ያለውን ${draft.totalTickets} ለመጠቀም "-" ይላኩ)`
    );
  }

  if (draft.step === 'waiting_tickets') {
    if (text !== '-') {
      const count = Number(text);
      if (Number.isNaN(count) || count < 1 || count > 5000) {
        return ctx.reply('⚠️ እባክዎ ትክክለኛ ቁጥር ያስገቡ (ከ 1 እስከ 5000)።');
      }
      draft.totalTickets = Math.floor(count);
    }
    draft.step = 'waiting_price';
    return ctx.reply(
      `3️⃣ የአንድ ቲኬት ዋጋ (ብር) ስንት ይሁን?\n(ለምሳሌ 100 — ያለውን ${draft.ticketPrice} ብር ለመጠቀም "-" ይላኩ)`
    );
  }

  if (draft.step === 'waiting_price') {
    if (text !== '-') {
      const price = Number(text);
      if (Number.isNaN(price) || price < 1) {
        return ctx.reply('⚠️ እባክዎ ከ 0 በላይ የሆነ የብር መጠን ያስገቡ።');
      }
      draft.ticketPrice = price;
    }

    const finalImages = draft.images.length ? draft.images.slice(0, 3) : [DEFAULT_PRIZE_IMAGE];
    const countChanged = draft.totalTickets !== raffleConfig.totalTickets;
    raffleConfig.prizeName = draft.name;
    raffleConfig.prizeImages = finalImages;
    raffleConfig.prizeImage = finalImages[0];
    raffleConfig.ticketPrice = draft.ticketPrice;
    raffleConfig.isPostActive = true;

    if (countChanged) {
      await rebuildTickets(draft.totalTickets);
    } else {
      lastWinner = null;
      await saveState();
    }

    delete adminPostDrafts[userKey];

    return ctx.reply(
      `✅ እቃው በተሳካ ሁኔታ Post ተደርጓል!\n\n` +
      `🛋️ እቃ: ${raffleConfig.prizeName}\n` +
      `🖼️ የፎቶ ብዛት: ${finalImages.length}\n` +
      `🎟️ የቲኬት ብዛት: ${raffleConfig.totalTickets}\n` +
      `💰 የአንድ ቲኬት ዋጋ: ${raffleConfig.ticketPrice} ብር`
    );
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

bot.launch()
  .then(() => console.log('Telegram Bot is running...'))
  .catch((err) => console.error('Bot launch error:', err.message));
