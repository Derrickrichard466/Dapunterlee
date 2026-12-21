import fs from 'fs';
import path from 'path';
import TelegramBot from 'node-telegram-bot-api';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { MARKETS, findPair, findMarket } from '../config/symbols.js';

const bot = new TelegramBot(config.telegram.token, { polling: false });

const latestSignal = {};
let onPairSelected = null;
let getCurrentPair = null;
let pendingPair = null;

const SUBS_FILE = path.join(config.dataRoot, 'subscribers.json');
let subscribers = loadSubscribers();

function loadSubscribers() {
  try {
    const raw = fs.readFileSync(SUBS_FILE, 'utf8');
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) return arr.filter(Boolean).map(String);
  } catch {}
  return [];
}

function saveSubscribers() {
  try {
    fs.mkdirSync(path.dirname(SUBS_FILE), { recursive: true });
    fs.writeFileSync(SUBS_FILE, JSON.stringify(subscribers, null, 2));
  } catch (e) {
    logger.warn({ error: e.message }, 'failed to save subscribers');
  }
}

function isOwner(chatId) {
  return !config.telegram.chatId || String(chatId) === String(config.telegram.chatId);
}

function recipientIds() {
  const ids = new Set([String(config.telegram.chatId), ...subscribers]);
  return [...ids].filter(Boolean);
}

export function getSubscriberCount() {
  return new Set(subscribers).size;
}

async function broadcast(text, opts) {
  if (!bot.isPolling()) return [];
  const results = [];
  for (const id of recipientIds()) {
    try {
      const sent = await bot.sendMessage(id, text, opts);
      results.push({ id, ok: true, messageId: sent.message_id });
    } catch (err) {
      logger.warn({ chatId: id, error: err.message }, 'broadcast send failed');
      results.push({ id, ok: false });
    }
  }
  return results;
}

function marketsKeyboard() {
  const rows = MARKETS.map((m) => [{ text: m.label, callback_data: `mkt_${m.id}` }]);
  rows.push([{ text: '❌ Close', callback_data: 'close' }]);
  return { inline_keyboard: rows };
}

function pairsKeyboard(marketId) {
  const market = findMarket(marketId);
  const rows = market.symbols.map((s) => [{ text: s.name, callback_data: `sel_${s.id}` }]);
  rows.push([{ text: '⬅️ Back to markets', callback_data: 'bk' }]);
  return { inline_keyboard: rows };
}

function modeKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '🧭 Swing (1MO–1M)', callback_data: 'mode_swing' }],
      [{ text: '📈 Intraday (1D–1M)', callback_data: 'mode_intraday' }],
      [{ text: '⚡ Scalping (1H–1M)', callback_data: 'mode_scalping' }],
      [{ text: '⬅️ Cancel', callback_data: 'close' }],
    ],
  };
}

const MODE_TF_LABEL = {
  swing: '1MO–1M',
  intraday: '1D–1M',
  scalping: '1H–1M',
};

function promptMode(chatId, label, entryName) {
  return bot.sendMessage(chatId, `📊 ${label} → ${entryName}\nChoose analysis mode:`, {
    reply_markup: modeKeyboard(),
  });
}

function copyKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '📈 Copy Entry', callback_data: 'copy_entry' }, { text: '🛑 Copy SL', callback_data: 'copy_sl' }],
      [{ text: '🎯 TP1', callback_data: 'copy_tp1' }, { text: '🎯 TP2', callback_data: 'copy_tp2' }],
      [{ text: '🎯 TP3', callback_data: 'copy_tp3' }],
    ],
  };
}

async function answer(query, text) {
  try {
    await bot.answerCallbackQuery(query.id, { text });
  } catch {}
}

function runWithMode(chatId, pending, mode) {
  const { market, entry } = pending;
  const tfLabel = MODE_TF_LABEL[mode] || '1D–1M';
  const marketType = (market && market.id) || 'forex';
  return bot.sendMessage(chatId, `📊 ${market.label} → ${entry.name}\nOpening chart (${tfLabel}) and running analysis...`).then(() => {
    if (onPairSelected) {
      return onPairSelected({ market, entry, marketType, mode });
    }
  });
}

async function handleCustomSymbol(chatId, tvSymbol) {
  if (!tvSymbol.includes(':')) {
    await bot.sendMessage(chatId, 'Format: /set EXCHANGE:SYMBOL  (e.g. /set OANDA:EURUSD)');
    return;
  }
  pendingPair = {
    market: { id: 'custom', label: '📌 Custom' },
    entry: { id: tvSymbol, name: tvSymbol, symbol: tvSymbol },
  };
  await promptMode(chatId, '📌 Custom', tvSymbol);
}

async function sendMarkets(chatId) {
  return bot.sendMessage(chatId, '🧭 Select a market to analyze:', { reply_markup: marketsKeyboard() });
}

bot.on('message', async (msg) => {
  const text = String(msg.text || '').trim();
  const chatId = msg.chat?.id;
  if (!chatId || !text) return;

  // Public bot: anyone who messages gets auto-subscribed to signals.
  if (!subscribers.includes(String(chatId))) {
    subscribers.push(String(chatId));
    saveSubscribers();
    logger.info({ chatId }, 'user auto-subscribed');
  }

  const lower = text.toLowerCase();
  try {
    if (['/start', 'start'].includes(lower)) {
      await bot.sendMessage(
        chatId,
        [
          '👋 Welcome to Dapunterlee Forex Bot!',
          'You are now subscribed — you will receive every trade signal automatically.',
          'Just messaging here keeps you subscribed.',
          'Commands: /status, /stop to unsubscribe.',
        ].join('\n')
      );
      logger.info({ chatId }, 'user subscribed');
      return;
    }
    if (['/stop', 'stop'].includes(lower)) {
      subscribers = subscribers.filter((s) => s !== String(chatId));
      saveSubscribers();
      await bot.sendMessage(chatId, '🔕 Unsubscribed. You will no longer receive signals.');
      return;
    }
    if (['/status', 'status'].includes(lower)) {
      const pair = getCurrentPair ? getCurrentPair() : null;
      await bot.sendMessage(
        chatId,
        `🟢 Bot online — ${getSubscriberCount()} subscriber(s)\n${pair ? `Current pair: ${pair.name} (${pair.symbol})` : 'No pair selected yet'}`
      );
      return;
    }
    if (['/help', 'help'].includes(lower)) {
      await bot.sendMessage(
        chatId,
        ['🤖 Commands:', '/start - subscribe to signals', '/stop - unsubscribe', '/status - bot state'].join('\n')
      );
      return;
    }
    if (isOwner(chatId) && ['/pairs', '/markets', 'pairs', 'markets'].includes(lower)) {
      await sendMarkets(chatId);
      return;
    }
    if (isOwner(chatId) && lower.startsWith('/set ')) {
      await handleCustomSymbol(chatId, text.slice(5).trim());
      return;
    }
    if (isOwner(chatId) && text.includes(':') && !lower.startsWith('/')) {
      await handleCustomSymbol(chatId, text);
      return;
    }
  } catch (e) {
    logger.warn({ error: e.message }, 'telegram message handler error');
  }
});

bot.on('callback_query', async (query) => {
  const data = String(query.data || '');
  const chatId = query.message?.chat?.id;
  try {
    if (data.startsWith('copy_')) {
      const key = data.replace(/^copy_/, '');
      const labels = { entry: 'ENTRY', sl: 'STOP LOSS', tp1: 'TP1', tp2: 'TP2', tp3: 'TP3' };
      if (latestSignal[key]) {
        await bot.sendMessage(chatId, `${labels[key]}\n\n\`${latestSignal[key]}\``, { parse_mode: 'Markdown' });
        await answer(query, `${labels[key]} sent`);
      } else {
        await answer(query, 'Value not available');
      }
      return;
    }
    if (data === 'close') {
      pendingPair = null;
      await answer(query, 'Closed');
      try {
        await bot.deleteMessage(chatId, query.message.message_id);
      } catch {}
      return;
    }
    if (!isOwner(chatId)) {
      await answer(query, 'Owner only');
      return;
    }
    if (data === 'bk') {
      await answer(query, 'Markets');
      await bot.sendMessage(chatId, '🧭 Select a market to analyze:', { reply_markup: marketsKeyboard() });
      return;
    }
    if (data.startsWith('mkt_')) {
      const market = findMarket(data.replace(/^mkt_/, ''));
      if (!market) return await answer(query, 'Market not found');
      await answer(query, market.label);
      await bot.sendMessage(chatId, `🧭 ${market.label}\nSelect a pair:`, { reply_markup: pairsKeyboard(market.id) });
      return;
    }
    if (data.startsWith('sel_')) {
      const pairId = data.replace(/^sel_/, '');
      const found = findPair(pairId);
      if (!found) return await answer(query, 'Pair not found');
      await answer(query, `${found.entry.name} selected`);
      pendingPair = { market: found.market, entry: found.entry };
      await promptMode(chatId, found.market.label, found.entry.name);
      return;
    }
    if (data.startsWith('mode_')) {
      const mode = data.replace(/^mode_/, '');
      if (!pendingPair) return await answer(query, 'Select a pair first');
      const { market, entry } = pendingPair;
      pendingPair = null;
      await answer(query, mode === 'scalping' ? 'Scalping mode' : mode === 'swing' ? 'Swing mode' : 'Intraday mode');
      await runWithMode(chatId, { market, entry }, mode);
      return;
    }
    await answer(query, 'Unknown action');
  } catch (e) {
    logger.warn({ error: e.message }, 'telegram callback error');
    await answer(query, 'Error');
  }
});

export function start(opts = {}) {
  onPairSelected = opts.onPairSelected || null;
  getCurrentPair = opts.getCurrentPair || null;
  bot.on('polling_error', (err) => logger.warn({ error: err.message }, 'telegram polling error'));
  if (!bot.isPolling()) {
    try {
      bot.startPolling();
    } catch (err) {
      logger.warn({ error: err.message }, 'telegram polling start failed');
    }
  }
  logger.info({ subscribers: subscribers.length }, 'telegram bot started');
}

export function stop() {
  try {
    bot.stopPolling();
    logger.info('telegram bot stopped');
  } catch (err) {
    logger.warn({ error: err.message }, 'telegram stop error');
  }
}

export function isRunning() {
  return bot.isPolling();
}

export function refreshBotCredentials() {
  const next = config.telegram.token || '';
  if (bot.token === next) return;
  bot.token = next;
  if (!next && bot.isPolling()) {
    try {
      bot.stopPolling({ cancel: true });
    } catch (err) {
      logger.warn({ error: err.message }, 'telegram stop after token clear failed');
    }
  }
  logger.info('telegram bot credentials refreshed');
}

export function formatSignal(signal) {
  return [
    '🚨 TRADE SIGNAL ALERT 🚨',
    '',
    `💱 Pair: ${signal.pair}`,
    `📊 Direction: ${signal.direction}`,
    signal.bias ? `🧭 Bias: ${signal.bias}` : null,
    signal.execute_tf ? `⏱️ Execute TF: ${signal.execute_tf}` : null,
    signal.fundamental_bias ? `📰 Fundamental: ${signal.fundamental_bias}${signal.fundamental_confirmed === true ? ' (confirmed)' : signal.fundamental_confirmed === false ? ' (unconfirmed)' : ''}` : null,
    signal.fundamental_note ? `📌 News: ${signal.fundamental_note}` : null,
    signal.entryModel ? `📌 Entry Model: ${signal.entryModel}` : null,
    `🎯 Entry: ${signal.entry}`,
    `🛑 Stop Loss: ${signal.sl}`,
    `🎯 TP1: ${signal.tp1 ?? '-'}`,
    `🎯 TP2: ${signal.tp2 ?? '-'}`,
    `🎯 TP3: ${signal.tp3 ?? '-'}`,
    `⚖️ Risk Reward: ${signal.riskReward || 'n/a'}`,
    `🔥 Confidence: ${signal.confidence}%`,
    `📈 Grade: ${signal.grade}`,
    signal.reason ? `📝 Reason: ${signal.reason}` : null,
    '',
    `⏰ ${new Date().toISOString()}`,
  ]
    .filter((l) => l !== null)
    .join('\n');
}

export async function sendSignal(signal) {
  const text = formatSignal(signal);

  latestSignal.entry = signal.entry;
  latestSignal.sl = signal.sl;
  latestSignal.tp1 = signal.tp1 ?? '-';
  latestSignal.tp2 = signal.tp2 ?? '-';
  latestSignal.tp3 = signal.tp3 ?? '-';

  const opts = { parse_mode: 'Markdown', reply_markup: copyKeyboard() };
  const results = await broadcast(text, opts);
  const okCount = results.filter((r) => r.ok).length;
  logger.info({ sent: okCount, total: results.length }, 'signal broadcast');
  return okCount;
}

export async function sendInfo(text) {
  return broadcast(text);
}
