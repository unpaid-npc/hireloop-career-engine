/**
 * src/features/job-evaluation/llm/llm-client.mjs — Multi-provider LLM client
 * (`gemini`, `openai_compatible`, `ollama`) with bounded 2-retry jittered
 * backoff on transient `429 UPSTREAM_RATE_LIMITED` errors.
 */

import { GoogleGenerativeAI } from '@google/generative-ai';
import { ApiError } from '../../../api/errors.mjs';
import { config, isGeminiConfigured, redactSecrets } from '../../../shared/config.mjs';
import { isLoopbackHost, isPlainObject, withTimeout } from '../../../shared/utils/runtime-helpers.mjs';

export const ALLOWED_LLM_PROVIDERS = ['openai_compatible', 'gemini', 'ollama'];
export const LLM_RATE_LIMIT_BASE_DELAYS_MS = Object.freeze([1_500, 3_500]);
export const MIN_LLM_ATTEMPT_BUDGET_MS = 500;

export function assertValidLlmConfig(llmConfig) {
  if (llmConfig === undefined || llmConfig === null) return null;
  if (!isPlainObject(llmConfig)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'llm_config must be an object.');
  }
  if (llmConfig.provider !== undefined && !ALLOWED_LLM_PROVIDERS.includes(llmConfig.provider)) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `llm_config.provider must be one of: ${ALLOWED_LLM_PROVIDERS.join(', ')}.`,
    );
  }
  if (typeof llmConfig.base_url === 'string' && llmConfig.base_url.trim()) {
    let parsed;
    try {
      parsed = new URL(llmConfig.base_url.trim());
    } catch {
      throw new ApiError(400, 'INVALID_URL', 'llm_config.base_url is not a valid URL.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new ApiError(400, 'INVALID_URL', 'llm_config.base_url must use http:// or https://.');
    }
    if (parsed.protocol !== 'https:' && !isLoopbackHost(parsed.hostname)) {
      throw new ApiError(400, 'INVALID_URL', 'Remote llm_config.base_url must use https://.');
    }
  }
  return llmConfig;
}

/**
 * Compute jittered exponential backoff delay (~1.5s then ~3.5s, ±15% jitter)
 * for transient 429 UPSTREAM_RATE_LIMITED retries.
 *
 * @param {number} attemptIndex - 0-based retry index (0 => ~1.5s, 1 => ~3.5s)
 * @param {() => number} [randomFn]
 * @returns {number}
 */
export function computeRateLimitDelayMs(attemptIndex, randomFn = Math.random) {
  const idx = Math.max(0, Math.min(attemptIndex, LLM_RATE_LIMIT_BASE_DELAYS_MS.length - 1));
  const baseMs = LLM_RATE_LIMIT_BASE_DELAYS_MS[idx];
  const r = Number(randomFn());
  const clampedRandom = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  const jitterFactor = 0.85 + clampedRandom * 0.3;
  return Math.max(1, Math.round(baseMs * jitterFactor));
}

function defaultSleep(ms) {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}

export function isUpstreamRateLimitError(err) {
  return err instanceof ApiError && (err.status === 429 || err.code === 'UPSTREAM_RATE_LIMITED');
}

/**
 * Execute an LLM operation with bounded retries (max 2 retries: ~1.5s then ~3.5s)
 * on transient `429 UPSTREAM_RATE_LIMITED` errors while strictly respecting the
 * remaining `timeoutMs` budget.
 *
 * @template T
 * @param {(attemptTimeoutMs: number, attempt: number) => Promise<T>} operation
 * @param {{
 *   timeoutMs: number,
 *   maxRetries?: number,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   randomFn?: () => number,
 *   nowFn?: () => number,
 * }} opts
 * @returns {Promise<T>}
 */
export async function withLlmRateLimitRetry(
  operation,
  {
    timeoutMs,
    maxRetries = 2,
    sleepFn = defaultSleep,
    randomFn = Math.random,
    nowFn = Date.now,
  },
) {
  const deadline = nowFn() + timeoutMs;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const remainingMs = deadline - nowFn();
    if (remainingMs <= 0) {
      throw new ApiError(504, 'REQUEST_TIMEOUT', `LLM request exceeded timeout budget (${timeoutMs} ms).`, {
        retryable: true,
      });
    }

    try {
      return await operation(remainingMs, attempt);
    } catch (err) {
      if (!isUpstreamRateLimitError(err) || attempt >= maxRetries) {
        throw err;
      }
      const delayMs = computeRateLimitDelayMs(attempt, randomFn);
      const remainingAfterSleep = deadline - nowFn() - delayMs;
      if (remainingAfterSleep < MIN_LLM_ATTEMPT_BUDGET_MS) {
        throw err;
      }
      await sleepFn(delayMs);
    }
  }

  throw new ApiError(429, 'UPSTREAM_RATE_LIMITED', 'Upstream LLM rate-limited the request.', { retryable: true });
}

async function callSingleLlmAttempt({ llmConfig, systemPrompt, userPrompt, timeoutMs, maxOutputTokens = 8192 }) {
  const provider = llmConfig.provider;
  const apiKey = llmConfig.api_key || '';
  const modelName = llmConfig.model;

  if (provider === 'gemini') {
    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({
      model: modelName,
      systemInstruction: systemPrompt,
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens,
      },
    });
    try {
      const result = await withTimeout(model.generateContent(userPrompt), timeoutMs, 'Gemini API call');
      const text = result.response.text();
      const meta = result.response.usageMetadata || {};
      const usage = {
        prompt_tokens: meta.promptTokenCount ?? 0,
        completion_tokens: meta.candidatesTokenCount ?? 0,
        cached_tokens: meta.cachedContentTokenCount ?? 0,
        total_tokens: meta.totalTokenCount ?? ((meta.promptTokenCount ?? 0) + (meta.candidatesTokenCount ?? 0)),
      };
      return { text, usage, finishReason: 'stop' };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const msg = redactSecrets(err?.message || 'Gemini request failed', [apiKey]);
      if (err?.status === 429 || /429|quota|rate|resource_exhausted/i.test(msg)) {
        throw new ApiError(429, 'UPSTREAM_RATE_LIMITED', `Gemini rate limit: ${msg}`, { retryable: true });
      }
      throw new ApiError(502, 'UPSTREAM_LLM_ERROR', `Gemini error: ${msg}`, { retryable: true });
    }
  }

  // OpenAI-compatible / Ollama chat completions
  const baseUrl = (llmConfig.base_url || (provider === 'ollama' ? 'http://127.0.0.1:11434/v1' : 'https://api.openai.com/v1')).replace(/\/+$/, '');
  const url = `${baseUrl}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const resp = await fetch(url, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: modelName,
        temperature: 0.3,
        max_tokens: maxOutputTokens,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });

    if (resp.status === 429) {
      throw new ApiError(429, 'UPSTREAM_RATE_LIMITED', 'Upstream LLM rate-limited the request.', { retryable: true });
    }
    if (!resp.ok) {
      const bodySnippet = redactSecrets((await resp.text().catch(() => '')).slice(0, 300), [apiKey]);
      throw new ApiError(502, 'UPSTREAM_LLM_ERROR', `Upstream LLM HTTP ${resp.status}: ${bodySnippet}`, { retryable: resp.status >= 500 });
    }

    const data = await resp.json();
    const choice = data?.choices?.[0];
    const finishReason = choice?.finish_reason || 'stop';
    if (finishReason === 'length') {
      throw new ApiError(502, 'UPSTREAM_LLM_TRUNCATED', 'Upstream LLM output was truncated (finish_reason=length).', { retryable: true });
    }
    const text = String(choice?.message?.content || '');
    const u = data?.usage || {};
    const promptTokens = u.prompt_tokens ?? 0;
    const completionTokens = u.completion_tokens ?? 0;
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      cached_tokens: u.prompt_tokens_details?.cached_tokens ?? 0,
      total_tokens: u.total_tokens ?? (promptTokens + completionTokens),
    };
    return { text, usage, finishReason };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err?.name === 'AbortError') {
      throw new ApiError(504, 'REQUEST_TIMEOUT', `LLM request exceeded timeout budget (${timeoutMs} ms).`, { retryable: true });
    }
    throw new ApiError(502, 'UPSTREAM_LLM_ERROR', redactSecrets(err?.message || 'LLM request failed', [apiKey]), { retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

export async function callLlmText({ llmConfig, systemPrompt, userPrompt, timeoutMs, maxOutputTokens = 8192 }) {
  return withLlmRateLimitRetry(
    (attemptTimeoutMs) =>
      callSingleLlmAttempt({
        llmConfig,
        systemPrompt,
        userPrompt,
        timeoutMs: attemptTimeoutMs,
        maxOutputTokens,
      }),
    { timeoutMs, maxRetries: 2 },
  );
}

export function resolveEffectiveLlmConfig(requestLlmConfig) {
  if (requestLlmConfig) {
    const provider = requestLlmConfig.provider || 'openai_compatible';
    const apiKey = requestLlmConfig.api_key
      || (provider === 'gemini' ? config.geminiApiKey : provider === 'openai_compatible' ? config.openaiApiKey : '');
    const model = requestLlmConfig.model
      || (provider === 'gemini' ? config.geminiModel : config.openaiModel);
    const baseUrl = requestLlmConfig.base_url
      || (provider === 'openai_compatible' ? config.openaiBaseUrl : '');

    if (provider === 'ollama' || apiKey) {
      return {
        provider,
        api_key: apiKey,
        model,
        base_url: baseUrl,
        max_tokens: requestLlmConfig.max_tokens || 16384,
        redact_pii: requestLlmConfig.redact_pii !== false,
      };
    }
    return null;
  }

  // Fallback to server-configured GEMINI_API_KEY when present.
  if (isGeminiConfigured(config)) {
    return {
      provider: 'gemini',
      api_key: config.geminiApiKey,
      model: config.geminiModel,
      base_url: '',
      max_tokens: 16384,
      redact_pii: true,
    };
  }
  return null;
}
