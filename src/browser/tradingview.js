import { chromium } from 'playwright';
import path from 'path';
import fs from 'fs';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';

const PROFILE_DIR = process.env.PLAYWRIGHT_PROFILE_DIR || path.join(config.dataRoot, 'user-data');
const NAV_TIMEOUT = Number(process.env.BROWSER_NAV_TIMEOUT_MS || 90000);
const START_RETRIES = Number(process.env.BROWSER_START_RETRIES || 3);

let browser = null;
let context = null;
let page = null;
let navigatedTo = null;
let starting = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getPage() {
  return page;
}

export function isRunning() {
  try {
    return !!(browser && browser.isConnected() && page && !page.isClosed());
  } catch {
    return false;
  }
}

function reset() {
  browser = null;
  context = null;
  page = null;
  navigatedTo = null;
}

export function buildChartUrl(symbol) {
  const url = new URL(config.tradingview.url);
  url.searchParams.set('symbol', symbol);
  return url.toString();
}

function resolveSystemChromePath() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  if (process.env.CHROME_EXECUTABLE_PATH && fs.existsSync(process.env.CHROME_EXECUTABLE_PATH))
    return process.env.CHROME_EXECUTABLE_PATH;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch {}
  }
  return null;
}

async function launchWithFallbacks(attempt) {
  const headless = process.env.HEADLESS === '1' || process.env.BROWSER_HEADLESS === '1';
  const baseArgs = ['--start-maximized', '--disable-blink-features=AutomationControlled'];
  const systemChrome = resolveSystemChromePath();

  // Order matters: try bundled Playwright chromium first, then system browsers.
  const strategies = [
    { name: 'playwright-chromium', opts: {} },
    { name: 'system-chrome', opts: { channel: 'chrome' } },
    { name: 'system-edge', opts: { channel: 'msedge' } },
  ];
  if (systemChrome) {
    strategies.push({ name: `executable:${systemChrome}`, opts: { executablePath: systemChrome } });
  }

  let lastErr = null;
  for (const s of strategies) {
    try {
      logger.info({ profile: PROFILE_DIR, attempt, strategy: s.name }, 'launching persistent browser');
      const b = await chromium.launch({
        headless,
        args: baseArgs,
        ...s.opts,
      });
      logger.info({ strategy: s.name }, 'browser launched');
      return b;
    } catch (err) {
      lastErr = err;
      // Only fall through to the next strategy on missing executable / channel not found.
      // Any other error (e.g. sandbox, GPU) should still try the next strategy too,
      // since system Chrome often works where bundled chromium does not.
      logger.warn({ attempt, strategy: s.name, error: err.message }, 'browser strategy failed, trying next');
    }
  }
  throw lastErr;
}

async function doStart() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  let lastErr = null;
  for (let attempt = 1; attempt <= START_RETRIES; attempt++) {
    try {
      const b = await launchWithFallbacks(attempt);
      const ctx = await b.newContext({
        viewport: null,
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        locale: 'en-US',
      });
      await ctx.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => false });
      });
      const p = await ctx.newPage();
      p.setDefaultTimeout(30000);
      p.setDefaultNavigationTimeout(NAV_TIMEOUT);
      p.on('pageerror', (err) => logger.warn({ error: err.message }, 'page error'));
      browser = b;
      context = ctx;
      page = p;
      navigatedTo = null;
      return page;
    } catch (err) {
      lastErr = err;
      logger.warn({ attempt, error: err.message }, 'browser launch failed, retrying');
      try {
        if (browser) await browser.close();
      } catch {}
      reset();
      await sleep(3000 * attempt);
    }
  }
  throw new Error(
    `browser launch failed after ${START_RETRIES} attempts: ${lastErr ? lastErr.message : 'unknown'}. ` +
      `Fix: run "npm run install:playwright" (downloads Playwright chromium) or install Google Chrome. ` +
      `You can also set CHROME_PATH to your chrome.exe.`
  );
}

export async function start() {
  if (isRunning()) {
    logger.info('browser already running');
    return page;
  }
  if (starting) return starting;
  starting = doStart();
  try {
    return await starting;
  } finally {
    starting = null;
  }
}

export async function ensureBrowser() {
  if (isRunning()) return page;
  logger.warn('browser not running, restarting');
  reset();
  return start();
}

async function navigate(url) {
  await ensureBrowser();
  let lastErr = null;
  for (let attempt = 1; attempt <= START_RETRIES; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
      return page;
    } catch (err) {
      lastErr = err;
      logger.warn({ attempt, error: err.message, url }, 'page navigation failed, retrying');
      try {
        if (browser) await browser.close();
      } catch {}
      reset();
      await sleep(2000 * attempt);
      await start();
    }
  }
  throw new Error(`page navigation failed: ${lastErr ? lastErr.message : 'unknown'}`);
}

export async function gotoChart(symbol) {
  const url = symbol ? buildChartUrl(symbol) : config.tradingview.url;
  navigatedTo = symbol || navigatedTo;
  await navigate(url);
  try {
    await page.waitForSelector('canvas', { timeout: 60000 });
  } catch {
    logger.warn('no canvas found on TradingView load');
  }
  await page.waitForTimeout(2000);
  return page;
}

export function setSymbol(symbol) {
  if (symbol === navigatedTo && isRunning()) return Promise.resolve(page);
  navigatedTo = symbol;
  return navigate(buildChartUrl(symbol));
}

export async function setTimeframe(interval) {
  await ensureBrowser();
  const url = new URL(page.url());
  url.searchParams.set('interval', String(interval));
  return navigate(url.toString());
}

export async function stop() {
  try {
    if (browser) await browser.close();
  } catch {}
  reset();
}
