import fs from 'fs';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';

function toImageParts(images) {
  return (images || [])
    .filter((img) => img && img.buffer)
    .map((img) => ({
      inlineData: {
        mimeType: 'image/jpeg',
        data: img.buffer.toString('base64'),
      },
    }));
}

function getGeminiKey(geminiKeys) {
  if (!geminiKeys || geminiKeys.length === 0) return null;
  // Round-robin; modulo keeps the index valid if the key list shrinks at runtime.
  if (!getGeminiKey.index) getGeminiKey.index = 0;
  const index = getGeminiKey.index % geminiKeys.length;
  const key = geminiKeys[index];
  getGeminiKey.index = (index + 1) % geminiKeys.length;
  return key;
}

function buildGeminiUrl(model) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=`;
}

function getFallbackModels(primary) {
  const fromEnv = (process.env.AI_FALLBACK_MODELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (fromEnv.length) return [primary, ...fromEnv.filter((m) => m !== primary)];
  // Free-tier only (Google AI Studio, no billing): Flash-family only, no Pro.
  const defaults = ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-flash-lite-latest', 'gemini-flash-latest', 'gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.1-flash-lite'];
  return [primary, ...defaults.filter((m) => m !== primary)];
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function chat(model, prompt, images = [], options = {}) {
  const geminiKeys = config.ai.geminiKeys || [];
  const apiKey = getGeminiKey(geminiKeys);
  if (!apiKey) throw new Error('No Gemini API keys configured');

  const timeout = options.timeout ?? config.ai.timeoutMs;
  const maxRetries = config.ai.maxRetries;

  const parts = [];
  parts.push({ text: prompt });
  parts.push(...toImageParts(images));

  // Google Search grounding: lets the model do live online research.
  // Disable with GROUNDING=0. Prompt must still explicitly ask it to search.
  const groundingOn = process.env.GROUNDING !== '0' && options.grounding !== false;
  const body = {
    contents: [{ role: 'user', parts }],
    ...(groundingOn ? { tools: [{ google_search: {} }] } : {}),
  };
  const generationConfig = {};
  const maxTokens = Number(config.ai.maxTokens);
  if (Number.isFinite(maxTokens) && maxTokens > 0) generationConfig.maxOutputTokens = Math.round(maxTokens);
  const temperature = Number(options.temperature ?? config.ai.temperature);
  if (Number.isFinite(temperature)) generationConfig.temperature = temperature;
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;

  let lastError = null;

  const models = getFallbackModels(model);
  // Fast failover: no point hammering the same model+key on 429 quota errors.
  // Tries per model = number of keys (1 key = 1 try, then next model immediately).
  const triesForModel = Math.max(1, Math.min(maxRetries + 1, geminiKeys.length));
  for (const currentModel of models) {
    for (let attempt = 0; attempt < triesForModel; attempt++) {
      if (attempt > 0) {
        const delay = Math.min(2000 * 2 ** attempt, 15000);
        logger.warn({ model: currentModel, attempt: attempt + 1, delay, error: lastError }, 'retrying AI request, trying next key');
        await sleep(delay);
      }

      const keyIndex = attempt % geminiKeys.length;
      const key = geminiKeys[keyIndex];

      const started = Date.now();
      try {
        const url = buildGeminiUrl(currentModel) + encodeURIComponent(key);
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
      const ms = Date.now() - started;
      const text = await response.text();

      if (!response.ok) {
        const errBody = text.slice(0, 200);
        logger.info(
          { model: currentModel, attempt: attempt + 1, status: response.status, ms, res: errBody },
          'AI request rejected'
        );
        // 429/403/500/503 -> retryable: rotate key, then fall through to next model
        if (response.status === 429 || response.status === 403 || response.status === 500 || response.status === 503) {
          lastError = `${response.status}: ${errBody} (model=${currentModel})`;
          continue; // try next key/index
        }
        lastError = `${response.status}: ${errBody}`;
        throw new Error(`Gemini API returned ${lastError}`);
      }

      const data = JSON.parse(text);
      const resultText = extractText(data);
      const tokens = data.usage || {};
      logger.info(
        { model: currentModel, attempt: attempt + 1, ms, bytes: JSON.stringify(body).length, imgs: images.length, tokens },
        'AI response ok'
      );
      if (options.saveRaw) saveRaw(currentModel, resultText, true);
      return { ok: true, text: resultText, ms, usage: tokens, model: currentModel };
    } catch (err) {
      const ms = Date.now() - started;
      if (err.message && err.message.startsWith('Gemini API returned')) throw err;
      const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError';
      const isNetwork = err instanceof TypeError && /fetch failed/i.test(err.message || '');
      lastError = isTimeout ? 'timeout' : isNetwork ? `network error: ${err.cause?.code || err.cause?.message || err.message}` : err.message;
      logger.warn({ model: currentModel, attempt: attempt + 1, ms, error: lastError }, 'AI request failed');
      if (isTimeout || isNetwork) throw err;
      if (attempt + 1 < triesForModel) continue;
      break; // exhausted tries for this model -> try next fallback model
    }
    }
    logger.warn({ model: currentModel, error: lastError }, 'model exhausted, trying fallback');
  }

  throw new Error(`Gemini API failed after trying [${models.join(', ')}]: ${lastError}`);
}

function extractText(data) {
  if (!data || !data.candidates) return '';
  const candidate = data.candidates[0];
  if (candidate.content && candidate.content.parts) {
    return candidate.content.parts
      .filter((p) => p.text)
      .map((p) => p.text)
      .join('\n');
  }
  if (candidate.text) return candidate.text;
  return '';
}

function saveRaw(model, text, ok) {
  try {
    const file = `${config.dirs.logs}/raw_${Date.now()}_${String(model).replace(/[/.]/g, '-')}.txt`;
    fs.mkdirSync(config.dirs.logs, { recursive: true });
    fs.writeFileSync(file, `${ok ? 'OK' : 'ERROR'}\n${text}`);
    logger.info({ file }, 'raw response saved');
  } catch {}
}