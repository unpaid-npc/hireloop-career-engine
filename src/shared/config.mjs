/**
 * api/config.mjs — Service configuration, timeout budgets, and secret redaction
 * for the HireLoop Career Engine stateless microservice (Repo 2, :8001).
 */

import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const CODE_ROOT = resolve(__dirname, '../..');

// Load service-level .env from the code checkout only (never from ephemeral workspaces).
dotenv.config({ path: join(CODE_ROOT, '.env'), quiet: true });

function readPackageMeta() {
  try {
    const raw = readFileSync(join(CODE_ROOT, 'package.json'), 'utf-8');
    return JSON.parse(raw);
  } catch {
    return { name: 'hireloop-career-engine', version: '1.40.0', dependencies: {} };
  }
}

const pkg = readPackageMeta();

function parsePositiveInt(raw, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) return fallback;
  return n;
}

export const SERVICE_NAME = 'career-ops-engine';
export const SERVICE_VERSION = pkg.version || '1.40.0';
export const PACKAGE_DEPENDENCIES = pkg.dependencies || {};
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export function loadConfig(env = process.env) {
  const host = String(env.HOST || '127.0.0.1').trim() || '127.0.0.1';
  const port = parsePositiveInt(env.PORT, 8001, { min: 1, max: 65535 });
  const internalApiKey = String(env.INTERNAL_API_KEY || '').trim();
  const geminiApiKey = String(env.GEMINI_API_KEY || '').trim();
  const geminiModel = String(env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;
  const openaiApiKey = String(env.OPENAI_API_KEY || '').trim();
  const openaiBaseUrl = String(env.OPENAI_BASE_URL || '').trim();
  const openaiModel = String(env.OPENAI_MODEL || 'gpt-4o-mini').trim() || 'gpt-4o-mini';
  const tempWorkspaceRoot = String(env.TEMP_WORKSPACE_ROOT || '').trim() || tmpdir();

  const maxBodyBytes = parsePositiveInt(env.MAX_BODY_BYTES, 10 * 1024 * 1024, {
    min: 1024,
    max: 50 * 1024 * 1024,
  });
  const maxInFlight = parsePositiveInt(env.MAX_IN_FLIGHT, 4, { min: 1, max: 64 });
  const orphanMaxAgeMs = parsePositiveInt(env.ORPHAN_MAX_AGE_MS, 15 * 60 * 1000, { min: 60_000 });
  const orphanSweepIntervalMs = parsePositiveInt(env.ORPHAN_SWEEP_INTERVAL_MS, 10 * 60 * 1000, {
    min: 60_000,
  });

  return Object.freeze({
    serviceName: SERVICE_NAME,
    serviceVersion: SERVICE_VERSION,
    codeRoot: CODE_ROOT,
    host,
    port,
    internalApiKey,
    geminiApiKey,
    geminiModel,
    openaiApiKey,
    openaiBaseUrl,
    openaiModel,
    tempWorkspaceRoot,
    maxBodyBytes,
    maxInFlight,
    orphanMaxAgeMs,
    orphanSweepIntervalMs,
    timeouts: Object.freeze({
      healthFastMs: parsePositiveInt(env.TIMEOUT_HEALTH_FAST_MS, 5_000, { min: 1_000, max: 15_000 }),
      healthDeepMs: parsePositiveInt(env.TIMEOUT_HEALTH_DEEP_MS, 15_000, { min: 1_000, max: 15_000 }),
      healthMaxMs: 15_000,
      scanDefaultMs: parsePositiveInt(env.TIMEOUT_SCAN_DEFAULT_MS, 60_000, { min: 5_000, max: 240_000 }),
      scanVerifyDefaultMs: parsePositiveInt(env.TIMEOUT_SCAN_VERIFY_MS, 180_000, { min: 10_000, max: 240_000 }),
      scanMaxMs: 240_000,
      evaluateDefaultMs: parsePositiveInt(env.TIMEOUT_EVALUATE_MS, 90_000, { min: 5_000, max: 180_000 }),
      evaluateMaxMs: 180_000,
      tailorRenderDefaultMs: parsePositiveInt(env.TIMEOUT_TAILOR_RENDER_MS, 30_000, { min: 5_000, max: 180_000 }),
      tailorLlmDefaultMs: parsePositiveInt(env.TIMEOUT_TAILOR_LLM_MS, 120_000, { min: 10_000, max: 180_000 }),
      tailorMaxMs: 180_000,
    }),
  });
}

export const config = loadConfig();

/**
 * Return `true` only when `geminiApiKey` is a non-empty string that does not
 * start with a `replace_with_` placeholder prefix (case-insensitive).
 *
 * @param {{ geminiApiKey?: unknown }} [runtimeConfig]
 * @returns {boolean}
 */
export function isGeminiConfigured(runtimeConfig = config) {
  const key = typeof runtimeConfig?.geminiApiKey === 'string' ? runtimeConfig.geminiApiKey.trim() : '';
  if (!key) return false;
  return !key.toLowerCase().startsWith('replace_with_');
}

/**
 * Clamp a caller-requested timeout into the endpoint's allowed budget.
 *
 * @param {unknown} requested
 * @param {number} fallbackMs
 * @param {number} maxMs
 * @returns {number}
 */
export function resolveTimeoutMs(requested, fallbackMs, maxMs) {
  if (requested === undefined || requested === null) return fallbackMs;
  const n = Number(requested);
  if (!Number.isFinite(n) || n <= 0) return fallbackMs;
  return Math.min(Math.max(Math.round(n), 1_000), maxMs);
}

/**
 * Scrub configured secrets and common API-key/token shapes from strings
 * before logging or returning upstream error diagnostics.
 *
 * @param {unknown} input
 * @param {string[]} [extraSecrets]
 * @returns {string}
 */
export function redactSecrets(input, extraSecrets = []) {
  let out = String(input ?? '');
  const secrets = [
    config.internalApiKey,
    config.geminiApiKey,
    config.openaiApiKey,
    ...(Array.isArray(extraSecrets) ? extraSecrets : []),
  ].filter((s) => typeof s === 'string' && s.trim().length >= 6);

  for (const secret of secrets) {
    out = out.split(secret).join('[REDACTED]');
  }

  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replace(/(x-internal-api-key\s*[:=]\s*)\S+/gi, '$1[REDACTED]');

  return out;
}

/**
 * Build a minimal, secret-stripped environment for isolated child-process
 * execution of root CLI scripts (`scan.mjs`, `build-cv-html.mjs`, `generate-pdf.mjs`).
 *
 * Never passes parent LLM/API secrets or external lane overrides so concurrent
 * multi-tenant requests stay strictly scoped to `tempDir`.
 *
 * @param {string} tempDir
 * @param {Record<string, string>} [extraEnv]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildSafeChildEnv(tempDir, extraEnv = {}) {
  const allowList = [
    'PATH',
    'Path',
    'PATHEXT',
    'SYSTEMROOT',
    'SystemRoot',
    'COMSPEC',
    'ComSpec',
    'WINDIR',
    'TEMP',
    'TMP',
    'HOME',
    'USERPROFILE',
    'LOCALAPPDATA',
    'APPDATA',
    'LANG',
    'LC_ALL',
    'TZ',
    'PLAYWRIGHT_BROWSERS_PATH',
    'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH',
    'CAREER_OPS_BROWSER_AUTODETECT',
    'CAREER_OPS_BROWSER_SANDBOX',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'NODE_EXTRA_CA_CERTS',
  ];

  /** @type {Record<string, string>} */
  const env = {};
  for (const key of allowList) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }

  env.CAREER_OPS_DATA_DIR = tempDir;
  env.CAREER_OPS_ROOT = tempDir;
  env.CAREER_OPS_HTTP_CACHE = '0';

  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v !== undefined && v !== null) env[k] = String(v);
  }

  return env;
}
