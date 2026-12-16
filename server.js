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
let knownUsers = [];
let adminPostDrafts = {};
let pendingWinnerNotifications = {};
let adminEditStates = {};
let userLanguages = {};
let lastWinner = null;

let saveQueue = Promise.resolve();
let bookingQueue = Promise.resolve();

function enqueueBooking(taskFn) {
  const run = bookingQueue.then(taskFn, taskFn);
  bookingQueue = run.catch(() => {});
  return run;
}

function registerUserId(tgId) {
  if (!tgId) return;
  const clean = String(tgId).trim();
  if (!/^\d+$/.test(clean)) return;
  if (!knownUsers.includes(clean)) {
    knownUsers.push(clean);
  }
}

function getAllKnownUserIds() {
  const set = new Set(knownUsers.map(String));
  Object.keys(userLanguages || {}).forEach((id) => {
    if (/^\d+$/.test(String(id))) set.add(String(id));
  });
  Object.values(tickets || {}).forEach((t) => {
    if (t && t.telegramUserId && /^\d+$/.test(String(t.telegramUserId))) {
      set.add(String(t.telegramUserId));
    }
  });
  Object.values(bookings || {}).forEach((b) => {
    if (b && b.telegramUserId && /^\d+$/.test(String(b.telegramUserId))) {
      set.add(String(b.telegramUserId));
    }
  });
  return [...set];
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function broadcastMessage(userIds, text, extra = {}) {
  const uniqueIds = [...new Set((userIds || []).map(String).filter((id) => /^\d+$/.test(id)))];
  let sentCount = 0;
  for (const userId of uniqueIds) {
    try {
      await bot.telegram.sendMessage(userId, text, extra);
      sentCount += 1;
    } catch (_) {
      // ተጠቃሚው ቦቱን ካቆመ ወይም መልዕክት መቀበል ካልቻለ ይዘለላል
    }
    await delay(40);
  }
  return sentCount;
}

function saveState() {
  const snapshot = JSON.stringify(
    {
      raffleConfig,
      tickets,
      bookings,
      knownUsers: getAllKnownUserIds(),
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
    knownUsers = Array.isArray(parsed.knownUsers) ? parsed.knownUsers.map(String) : [];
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

function setCandidateWinnerFromTicket(chosen) {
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

function pickRandomWinner(excludeNumber = null) {
  const bookedList = getBookedTickets();
  if (!bookedList.length) return null;

  const candidates =
    excludeNumber !== null && bookedList.length > 1
      ? bookedList.filter((t) => t.number !== excludeNumber)
      : bookedList;

  const idx = crypto.randomInt(0, candidates.length);
  return setCandidateWinnerFromTicket(candidates[idx]);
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

function buildDefaultWinnerDirectMessage(w) {
  return `🏆 እንኳን ደስ አለዎት! በ "${w.prizeName}" እጣ የመረጡት የእጣ ቁጥር #${w.number} አሸናፊ ሆኗል!`;
}

function buildDefaultWinnerBroadcastMessage(w) {
  return (
    `🏆 የዕጣ አሸናፊ ተመርጧል!\n\n` +
    `🛋️ እቃ: ${w.prizeName}\n` +
    `🎟️ አሸናፊ ቁጥር: #${w.number}\n` +
    `👤 አሸናፊ: ${w.buyer}\n\n` +
    `በዕጣው ስለተሳተፉ እናመሰግናለን! በቀጣይ እጣም ይሞክሩ።`
  );
}

async function setupBotCommands() {
  const userCommands = [
    { command: 'start', description: 'ቋንቋ መምረጥ እና መጀመር' }
  ];

  const adminCommands = [
    { command: 'start', description: 'ቋንቋ መምረጥ እና መጀመር' },
    { command: 'stats', description: 'የእጣ አጠቃላይ ሁኔታ ማየት' },
    { command: 'booked', description: 'የጸደቁ ቲኬቶች ዝርዝር' },
    { command: 'users', description: 'ቦቱን የጀመሩ ተጠቃሚዎች ብዛት' },
    { command: 'backup', description: 'የአሁኑ መረጃ ማጠቃለያ' },
    { command: 'draw', description: 'በእጣ አሸናፊ ማውጣት' },
    { command: 'setwinner', description: 'ቁጥር መርጠው አሸናፊ ማውጣት' },
    { command: 'editpost', description: 'የተለጠፈውን እቃ ማስተካከል' },
    { command: 'deletepost', description: 'የተለጠፈውን እቃ መሰረዝ' },
    { command: 'unbook', description: 'የተያዘ ቁጥር መመለስ' },
    { command: 'cancel', description: 'አሁን የተጀመረውን ሂደት ማቋረጥ' }
  ];

  try {
    await bot.telegram.setMyCommands(userCommands, { scope: { type: 'default' } });
    console.log('Default user commands updated.');

    const cleanAdminId = String(ADMIN_CHAT_ID || '').trim();
    if (/^-?\d+$/.test(cleanAdminId)) {
      await bot.telegram.setMyCommands(adminCommands, {
        scope: { type: 'chat', chat_id: Number(cleanAdminId) }
      });
      console.log('Admin commands updated for chat:', cleanAdminId);
    } else {
      console.warn('ADMIN_CHAT_ID is missing or not numeric:', cleanAdminId);
    }
  } catch (err) {
    console.error('Failed to set scoped bot commands:', err.message);
  }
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

    if (telegramUserId) {
      registerUserId(telegramUserId);
    }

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

  if (buyerTgId) registerUserId(buyerTgId);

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

  if (buyerTgId) registerUserId(buyerTgId);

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
  if (ctx.from && ctx.from.id) registerUserId(ctx.from.id);
  await sendLanguagePrompt(ctx);
});

bot.action('lang_am', async (ctx) => {
  const userKey = ctx.from && ctx.from.id ? String(ctx.from.id) : null;
  if (userKey) {
    userLanguages[userKey] = 'am';
    registerUserId(userKey);
  }
  await ctx.answerCbQuery('አማርኛ ተመርጧል').catch(() => {});
  await sendMainMenuByLang(ctx, 'am');
});

bot.action('lang_en', async (ctx) => {
  const userKey = ctx.from && ctx.from.id ? String(ctx.from.id) : null;
  if (userKey) {
    userLanguages[userKey] = 'en';
    registerUserId(userKey);
  }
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

bot.command('users', async (ctx) => {
  if (!isAdmin(ctx)) return;
  const allIds = getAllKnownUserIds();
  const nonAdminIds = ADMIN_CHAT_ID
    ? allIds.filter((id) => String(id) !== String(ADMIN_CHAT_ID))
    : allIds;

  return ctx.reply(
    `👥 የቦቱ ተጠቃሚዎች ብዛት\n\n` +
    `• አጠቃላይ የተመዘገቡ IDዎች: ${allIds.length}\n` +
    `• ተጠቃሚዎች (Admin ሳይጨምር): ${nonAdminIds.length}`
  );
});

bot.command('backup', async (ctx) => {
  if (!isAdmin(ctx)) return;
  const bookedList = getBookedTickets();
  const usersCount = getAllKnownUserIds().length;
  const summary =
    `💾 የአሁኑ የእጣ መረጃ ማጠቃለያ\n` +
    `• እቃ: ${raffleConfig.prizeName}\n` +
    `• የጸደቁ ቲኬቶች (Booked): ${bookedList.length}\n` +
    `• የተመዘገቡ ተጠቃሚዎች: ${usersCount}`;

  const bookedLines = bookedList.map(
    (t) => `#${t.number} | ${t.buyer || 'N/A'} | ${t.phone || 'N/A'} | tg:${t.telegramUserId || 'N/A'}`
  );
  const detailText = bookedLines.length ? `\n\n🎟️ የቆረጡ ዝርዝር:\n${bookedLines.join('\n')}` : '\n\n🎟️ የቆረጡ ቲኬቶች የሉም።';
  return ctx.reply(`${summary}${detailText}`.slice(0, 4000));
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

bot.command('setwinner', async (ctx) => {
  if (!isAdmin(ctx)) return;

  const rawNum = (ctx.message.text || '').replace(/^\/setwinner\s*/i, '').trim();
  const num = Number(rawNum);
  if (!rawNum || !Number.isInteger(num) || num <= 0) {
    return ctx.reply('⚠️ እባክዎ የቲኬት ቁጥር ያስገቡ። ለምሳሌ: `/setwinner 47`', {
      parse_mode: 'Markdown'
    });
  }

  const ticket = tickets[num];
  if (!ticket || ticket.status !== 'booked') {
    return ctx.reply(`⚠️ ቁጥር #${num} Approve የተደረገ (booked) አይደለም። /booked ብለው የጸደቁትን ቁጥሮች ይመልከቱ።`);
  }

  const winner = setCandidateWinnerFromTicket(ticket);
  const keyboard = Markup.inlineKeyboard([
    [
      Markup.button.callback('🏆 አሸናፊ አጽድቅ', `confirm_winner_${winner.number}`),
      Markup.button.callback('🔄 ድጋሚ አውጣ', 'redraw_winner')
    ]
  ]);

  return ctx.reply(`${formatWinnerMessage(winner)}\n\n🎯 በቀጥታ የተመረጠ (#${winner.number})`, keyboard);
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

async function sendWinnerNotificationMenu(ctx, notifyId, target) {
  const entry = pendingWinnerNotifications[notifyId];
  if (!entry) return;

  const isWinnerTarget = target === 'winner';
  const msgText = isWinnerTarget ? entry.winnerText : entry.bookedText;
  const targetLabel = isWinnerTarget
    ? `ለአሸናፊው (#${entry.winner.number} - ${entry.winner.buyer})`
    : `ለቆረጡት ሁሉ (${entry.bookedUserIds.length} ተሳታፊዎች)`;

  const sendAction = isWinnerTarget ? `wn_do_winner_${notifyId}` : `wn_do_booked_${notifyId}`;
  const editAction = isWinnerTarget ? `wn_edit_winner_${notifyId}` : `wn_edit_booked_${notifyId}`;

  const keyboard = Markup.inlineKeyboard([
    [
      Markup.button.callback('✅ አሁኑኑ ላክ', sendAction),
      Markup.button.callback('✏️ Edit አድርግ', editAction)
    ],
    [Markup.button.callback('🔙 ወደ ምርጫ ተመለስ', `wn_back_${notifyId}`)]
  ]);

  await ctx.reply(
    `📨 የሚላከው መልዕክት (${targetLabel}):\n\n` +
    `━━━━━━━━━━━━━━\n` +
    `${msgText}\n` +
    `━━━━━━━━━━━━━━\n\n` +
    `ልልክልህ ወይስ Edit ማድረግ ትፈልጋለህ?`,
    keyboard
  );
}

bot.action(/^confirm_winner_(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCbQuery('Admin only');
  const num = Number(ctx.match[1]);
  const ticket = tickets[num];

  if (!ticket || ticket.status !== 'booked') {
    await ctx.answerCbQuery('ቲኬቱ booked አይደለም');
    return;
  }

  const bookedParticipants = new Set();
  Object.values(tickets).forEach((t) => {
    if (t && t.status === 'booked' && t.telegramUserId && /^\d+$/.test(String(t.telegramUserId))) {
      bookedParticipants.add(String(t.telegramUserId));
    }
  });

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

  const notifyId = `wn_${Date.now()}_${num}`;
  pendingWinnerNotifications[notifyId] = {
    winner: { ...lastWinner },
    bookedUserIds: [...bookedParticipants],
    winnerText: buildDefaultWinnerDirectMessage(lastWinner),
    bookedText: buildDefaultWinnerBroadcastMessage(lastWinner)
  };

  const askKeyboard = Markup.inlineKeyboard([
    [Markup.button.callback('👤 ለአሸናፊው ላክ (ጠይቀኝ / Edit)', `wn_ask_winner_${notifyId}`)],
    [Markup.button.callback(`📢 ለቆረጡት ሁሉ ላክ (${bookedParticipants.size})`, `wn_ask_booked_${notifyId}`)],
    [Markup.button.callback('🚫 አትላክ', `wn_skip_${notifyId}`)]
  ]);

  await Promise.all([
    ctx.answerCbQuery('አሸናፊ ተረጋግጧል!'),
    ctx.editMessageText(`${formatWinnerMessage(lastWinner)}\n\n🏆 ✅ አሸናፊው በይፋ ጸድቋል!`),
    ctx.reply(
      `❓ አሸናፊው ጸድቋል — መልዕክት ለማን ይላክ?\n` +
      `• አሸናፊ: ${lastWinner.buyer} (#${lastWinner.number})\n` +
      `• የቆረጡ ተሳታፊዎች (Telegram ID ያላቸው): ${bookedParticipants.size}`,
      askKeyboard
    )
  ]);
});

bot.action(/^wn_ask_winner_(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCbQuery('Admin only');
  const notifyId = ctx.match[1];
  if (!pendingWinnerNotifications[notifyId]) {
    return ctx.answerCbQuery('ጊዜው አልፎበታል').catch(() => {});
  }
  await ctx.answerCbQuery().catch(() => {});
  await sendWinnerNotificationMenu(ctx, notifyId, 'winner');
});

bot.action(/^wn_ask_booked_(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCbQuery('Admin only');
  const notifyId = ctx.match[1];
  if (!pendingWinnerNotifications[notifyId]) {
    return ctx.answerCbQuery('ጊዜው አልፎበታል').catch(() => {});
  }
  await ctx.answerCbQuery().catch(() => {});
  await sendWinnerNotificationMenu(ctx, notifyId, 'booked');
});

bot.action(/^wn_back_(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCbQuery('Admin only');
  const notifyId = ctx.match[1];
  const entry = pendingWinnerNotifications[notifyId];
  if (!entry) {
    return ctx.answerCbQuery('ጊዜው አልፎበታል').catch(() => {});
  }

  const askKeyboard = Markup.inlineKeyboard([
    [Markup.button.callback('👤 ለአሸናፊው ላክ (ጠይቀኝ / Edit)', `wn_ask_winner_${notifyId}`)],
    [Markup.button.callback(`📢 ለቆረጡት ሁሉ ላክ (${entry.bookedUserIds.length})`, `wn_ask_booked_${notifyId}`)],
    [Markup.button.callback('🚫 አትላክ', `wn_skip_${notifyId}`)]
  ]);

  await ctx.answerCbQuery().catch(() => {});
  await ctx.editMessageText(
    `❓ መልዕክት ለማን ይላክ?\n` +
    `• አሸናፊ: ${entry.winner.buyer} (#${entry.winner.number})\n` +
    `• የቆረጡ ተሳታፊዎች (Telegram ID ያላቸው): ${entry.bookedUserIds.length}`,
    askKeyboard
  ).catch(() => {});
});

bot.action(/^wn_edit_(winner|booked)_(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCbQuery('Admin only');
  const target = ctx.match[1];
  const notifyId = ctx.match[2];
  const entry = pendingWinnerNotifications[notifyId];
  if (!entry) {
    return ctx.answerCbQuery('ጊዜው አልፎበታል').catch(() => {});
  }

  const userKey = String(ctx.from.id);
  adminEditStates[userKey] = {
    notifyId,
    target
  };

  const currentMsg = target === 'winner' ? entry.winnerText : entry.bookedText;
  await ctx.answerCbQuery('አዲሱን መልዕክት ይጻፉ').catch(() => {});
  await ctx.reply(
    `✏️ የሚላከውን አዲስ መልዕክት ይጻፉ:\n\n` +
    `የአሁኑ መልዕክት:\n${currentMsg}\n\n` +
    `(ለማቋረጥ /cancel ይላኩ)`
  );
});

bot.action(/^wn_do_winner_(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCbQuery('Admin only');
  const notifyId = ctx.match[1];
  const entry = pendingWinnerNotifications[notifyId];
  if (!entry) {
    await ctx.answerCbQuery('ጊዜው አልፎበታል').catch(() => {});
    return;
  }

  const w = entry.winner;
  if (!w.telegramUserId || !/^\d+$/.test(String(w.telegramUserId))) {
    await ctx.answerCbQuery('Telegram ID የለም').catch(() => {});
    await ctx.editMessageText(`⚠️ የአሸናፊው (#${w.number} - ${w.buyer}) Telegram ID ስለሌለ መልዕክት መላክ አልተቻለም።`).catch(() => {});
    return;
  }

  await ctx.answerCbQuery('እየተላከ ነው...').catch(() => {});
  try {
    await bot.telegram.sendMessage(w.telegramUserId, entry.winnerText);
    await ctx.editMessageText(`✅ መልዕክቱ ለአሸናፊው (#${w.number} - ${w.buyer}) በተሳካ ሁኔታ ተልኳል።`).catch(() => {});
  } catch (err) {
    await ctx.editMessageText(`❌ ለአሸናፊው መልዕክት መላክ አልተቻለም: ${err.message}`).catch(() => {});
  }
});

bot.action(/^wn_do_booked_(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCbQuery('Admin only');
  const notifyId = ctx.match[1];
  const entry = pendingWinnerNotifications[notifyId];
  if (!entry) {
    await ctx.answerCbQuery('ጊዜው አልፎበታል').catch(() => {});
    return;
  }

  await ctx.answerCbQuery('እየተላከ ነው...').catch(() => {});
  const sent = await broadcastMessage(entry.bookedUserIds, entry.bookedText);
  await ctx.editMessageText(`📢 ለቆረጡት ተሳታፊዎች ማሳወቂያ ተልኳል (ደርሷል: ${sent} / ${entry.bookedUserIds.length})።`).catch(() => {});
});

bot.action(/^wn_skip_(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCbQuery('Admin only');
  const notifyId = ctx.match[1];
  delete pendingWinnerNotifications[notifyId];
  if (ctx.from && ctx.from.id && adminEditStates[String(ctx.from.id)]) {
    delete adminEditStates[String(ctx.from.id)];
  }
  await ctx.answerCbQuery('ተሰርዟል').catch(() => {});
  await ctx.editMessageText('🚫 ተጨማሪ ማሳወቂያ ሳይላክ ታልፏል።').catch(() => {});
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
  let cancelled = false;
  if (adminPostDrafts[userKey]) {
    delete adminPostDrafts[userKey];
    cancelled = true;
  }
  if (adminEditStates[userKey]) {
    delete adminEditStates[userKey];
    cancelled = true;
  }
  if (cancelled) {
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

bot.hears(/^\/$/, async (ctx) => {
  if (!isAdmin(ctx)) return;

  return ctx.reply(
    `🔐 *የአስተዳዳሪ (Admin) ትእዛዞች:*\n\n` +
    `• /stats — የእጣ አጠቃላይ ሁኔታ\n` +
    `• /booked — የጸደቁ ቲኬቶች ዝርዝር\n` +
    `• /users — የተጠቃሚዎች ብዛት\n` +
    `• /backup — የመረጃ ማጠቃለያ\n` +
    `• /draw — በእጣ አሸናፊ ማውጣት\n` +
    `• /setwinner — ቁጥር መርጠው አሸናፊ ማውጣት\n` +
    `• /editpost — የተለጠፈውን እቃ ማስተካከል\n` +
    `• /deletepost — የተለጠፈውን እቃ መሰረዝ\n` +
    `• /unbook — የተያዘ ቁጥር መመለስ\n` +
    `• /cancel — ሂደት ማቋረጥ`,
    { parse_mode: 'Markdown' }
  );
});

bot.on('text', async (ctx) => {
  if (ctx.from && ctx.from.id) registerUserId(ctx.from.id);
  if (!isAdmin(ctx)) return;
  const text = (ctx.message.text || '').trim();
  if (text.startsWith('/')) return;

  const userKey = String(ctx.from.id);

  if (adminEditStates[userKey]) {
    const editState = adminEditStates[userKey];
    delete adminEditStates[userKey];
    const entry = pendingWinnerNotifications[editState.notifyId];
    if (!entry) {
      return ctx.reply('⚠️ ይህ ማሳወቂያ ጊዜው አልፎበታል።');
    }
    if (editState.target === 'winner') {
      entry.winnerText = text;
    } else {
      entry.bookedText = text;
    }
    await sendWinnerNotificationMenu(ctx, editState.notifyId, editState.target);
    return;
  }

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

    const newPostNotice =
      `🆕 አዲስ የዕጣ ቲኬት Post ተደርጓል!\n\n` +
      `🛋️ እቃ: ${raffleConfig.prizeName}\n` +
      `🎟️ የቲኬት ብዛት: ${raffleConfig.totalTickets}\n` +
      `💰 የአንድ ቲኬት ዋጋ: ${raffleConfig.ticketPrice.toLocaleString()} ብር\n\n` +
      `አሁኑኑ ቦቱን በመክፈት የእርስዎን የእድል ቁጥር ይምረጡ!`;

    const allUsers = getAllKnownUserIds().filter((id) => id !== String(ctx.from.id));
    broadcastMessage(allUsers, newPostNotice).catch(() => {});

    return ctx.reply(
      `✅ እቃው በተሳካ ሁኔታ Post ተደርጓል!\n\n` +
      `🛋️ እቃ: ${raffleConfig.prizeName}\n` +
      `🖼️ የፎቶ ብዛት: ${finalImages.length}\n` +
      `🎟️ የቲኬት ብዛት: ${raffleConfig.totalTickets}\n` +
      `💰 የአንድ ቲኬት ዋጋ: ${raffleConfig.ticketPrice} ብር\n` +
      `📢 ለ ${allUsers.length} ተጠቃሚዎች ማሳወቂያ ተልኳል።`
    );
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

(async () => {
  try {
    await bot.telegram.deleteWebhook({ drop_pending_updates: false });
    await bot.launch();
    await setupBotCommands();
    console.log('Telegram Bot is running...');
  } catch (err) {
    console.error('Bot launch error:', err.message);
  }
})();
