/**
 * src/shared/monitoring/health.mjs — Health diagnostics (`GET /internal/health`),
 * warm Playwright Chromium probe, dependency/provider/asset readiness, and tmpdir check.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '../../api/errors.mjs';
import { browserLaunchOptions, resolveBrowserExecutable } from '../browser/browser-launch.mjs';
import { classifyChromiumLaunchError } from '../browser/chromium-launch-error.mjs';
import {
  CODE_ROOT,
  config,
  isGeminiConfigured,
  PACKAGE_DEPENDENCIES,
  redactSecrets,
} from '../config.mjs';
import { NODE_ENGINES, nodeFloor } from '../utils/node-floor.mjs';
import { withTimeout } from '../utils/runtime-helpers.mjs';
import { WORKSPACE_PREFIX } from '../workspace.mjs';

let warmBrowser = null;
let warmBrowserLaunchLatencyMs = null;

async function launchProbeChromium(timeoutMs) {
  const { chromium } = await import('playwright');
  const start = Date.now();
  const launchOpts = browserLaunchOptions(
    { headless: true, timeout: timeoutMs },
    { projectRoot: CODE_ROOT, localContentOnly: true },
  );
  const browser = await chromium.launch(launchOpts);
  return { browser, latencyMs: Date.now() - start };
}

export async function closeSharedBrowser() {
  if (!warmBrowser) return;
  const b = warmBrowser;
  warmBrowser = null;
  warmBrowserLaunchLatencyMs = null;
  await b.close().catch(() => {});
}

function findMissingDependencies() {
  const missing = [];
  for (const name of Object.keys(PACKAGE_DEPENDENCIES)) {
    if (!existsSync(join(CODE_ROOT, 'node_modules', name, 'package.json'))) {
      missing.push(name);
    }
  }
  return missing;
}

function countProviders() {
  const dir = join(CODE_ROOT, 'src', 'features', 'job-discovery', 'providers', 'adapters');
  if (!existsSync(dir)) return 0;
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.startsWith('_')).length;
  } catch {
    return 0;
  }
}

function checkAssets() {
  const templatesReady = existsSync(join(CODE_ROOT, 'assets', 'templates', 'cv-template.html'));
  let fontsReady = false;
  try {
    const fontsDir = join(CODE_ROOT, 'assets', 'fonts');
    fontsReady = existsSync(fontsDir) && readdirSync(fontsDir).some((f) => f.endsWith('.woff2'));
  } catch {
    fontsReady = false;
  }
  const modesReady = existsSync(join(CODE_ROOT, 'assets', 'modes', '_shared.md'))
    && existsSync(join(CODE_ROOT, 'assets', 'modes', 'oferta.md'));
  return {
    ok: templatesReady && fontsReady && modesReady,
    templates_ready: templatesReady,
    fonts_ready: fontsReady,
    modes_ready: modesReady,
  };
}

async function checkTmpdirWritable() {
  const probeDir = join(config.tempWorkspaceRoot || tmpdir(), `${WORKSPACE_PREFIX}probe-${randomUUID()}`);
  try {
    await mkdir(probeDir, { recursive: true, mode: 0o700 });
    await writeFile(join(probeDir, '.probe'), 'ok', 'utf-8');
    return { ok: true, writable: true };
  } catch {
    return { ok: false, writable: false };
  } finally {
    await rm(probeDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function checkPlaywrightChromium(probe, timeoutMs) {
  let playwrightVersion = String(PACKAGE_DEPENDENCIES.playwright || 'unknown');
  try {
    const pwPkg = JSON.parse(readFileSync(join(CODE_ROOT, 'node_modules', 'playwright', 'package.json'), 'utf-8'));
    if (pwPkg.version) playwrightVersion = pwPkg.version;
  } catch {
    // Keep manifest fallback.
  }

  const override = resolveBrowserExecutable({ projectRoot: CODE_ROOT });
  const browserSource = override ? override.source : 'bundled';

  if (probe === 'fast' && warmBrowser && warmBrowser.isConnected()) {
    return {
      ok: true,
      playwright_version: playwrightVersion,
      browser_source: browserSource,
      launch_probe: 'fast',
      launch_latency_ms: warmBrowserLaunchLatencyMs ?? 0,
      error: null,
    };
  }

  let probedBrowser = null;
  try {
    const { browser, latencyMs } = await withTimeout(
      launchProbeChromium(timeoutMs),
      timeoutMs,
      'Playwright Chromium health probe',
    );
    probedBrowser = browser;
    if (probe === 'deep') {
      const ctx = await browser.newContext({ javaScriptEnabled: false });
      await ctx.close();
      await browser.close();
      probedBrowser = null;
    } else {
      await closeSharedBrowser();
      warmBrowser = browser;
      warmBrowserLaunchLatencyMs = latencyMs;
      probedBrowser = null;
    }
    return {
      ok: true,
      playwright_version: playwrightVersion,
      browser_source: browserSource,
      launch_probe: probe,
      launch_latency_ms: latencyMs,
      error: null,
    };
  } catch (err) {
    if (probedBrowser) {
      await probedBrowser.close().catch(() => {});
    }
    const cause = classifyChromiumLaunchError(err);
    const detail = cause?.kind
      ? `Playwright chromium check failed (${cause.kind}): ${cause.detail || err.message}`
      : redactSecrets(err?.message || 'Playwright chromium launch failed');
    return {
      ok: false,
      playwright_version: playwrightVersion,
      browser_source: browserSource,
      launch_probe: probe,
      launch_latency_ms: null,
      error: detail,
    };
  }
}

/**
 * Execute `GET /internal/health`.
 *
 * @param {{ probe?: string, requestId: string, capacity: { in_flight: number, max_in_flight: number } }} opts
 */
export async function checkHealth({ probe = 'fast', requestId, capacity }) {
  const mode = String(probe || 'fast').toLowerCase();
  if (mode !== 'fast' && mode !== 'deep') {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Query parameter "probe" must be "fast" or "deep".');
  }

  const timeoutMs = mode === 'deep' ? config.timeouts.healthDeepMs : config.timeouts.healthFastMs;
  const nodeCheck = nodeFloor(process.versions.node);
  const missingDeps = findMissingDependencies();
  const providerCount = countProviders();
  const assets = checkAssets();
  const [tmpdirCheck, playwrightCheck] = await Promise.all([
    checkTmpdirWritable(),
    checkPlaywrightChromium(mode, timeoutMs),
  ]);

  const checks = {
    node: {
      ok: nodeCheck.pass === true,
      version: process.versions.node,
      required: NODE_ENGINES,
    },
    playwright_chromium: playwrightCheck,
    dependencies: {
      ok: missingDeps.length === 0,
      missing: missingDeps,
    },
    providers: {
      ok: providerCount > 0,
      loaded_count: providerCount,
    },
    assets,
    tmpdir: tmpdirCheck,
  };

  const allOk = Object.values(checks).every((c) => c.ok === true);

  return {
    httpStatus: allOk ? 200 : 503,
    body: {
      status: allOk ? 'ok' : 'degraded',
      service: config.serviceName,
      version: config.serviceVersion,
      request_id: requestId,
      timestamp: new Date().toISOString(),
      uptime_seconds: Math.floor(process.uptime()),
      gemini_configured: isGeminiConfigured(config),
      checks,
      capacity,
    },
  };
}
