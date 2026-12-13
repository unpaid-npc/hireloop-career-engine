#!/usr/bin/env node
/**
 * src/shared/monitoring/doctor.mjs — HireLoop Career Engine API diagnostic check.
 * Validates Node floor, package.json dependencies, provider adapters, runtime assets,
 * and Playwright Chromium resolution. Supports `--json` and exits 0 when healthy.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserLaunchOptions, resolveBrowserExecutable } from '../browser/browser-launch.mjs';
import { NODE_ENGINES, nodeFloor } from '../utils/node-floor.mjs';

const CODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const JSON_MODE = process.argv.slice(2).includes('--json');

function checkDependencies() {
  const pkg = JSON.parse(readFileSync(join(CODE_ROOT, 'package.json'), 'utf-8'));
  const declared = Object.keys(pkg.dependencies || {});
  const missing = declared.filter((name) => !existsSync(join(CODE_ROOT, 'node_modules', name, 'package.json')));
  return { ok: missing.length === 0, total: declared.length, missing };
}

function checkProviders() {
  const dir = join(CODE_ROOT, 'src', 'features', 'job-discovery', 'providers', 'adapters');
  const count = existsSync(dir)
    ? readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.startsWith('_')).length
    : 0;
  return { ok: count > 0, loaded_count: count };
}

function checkAssets() {
  const templateOk = existsSync(join(CODE_ROOT, 'assets', 'templates', 'cv-template.html'));
  const fontsDir = join(CODE_ROOT, 'assets', 'fonts');
  const woff2Count = existsSync(fontsDir) ? readdirSync(fontsDir).filter((f) => f.endsWith('.woff2')).length : 0;
  const sharedModeOk = existsSync(join(CODE_ROOT, 'assets', 'modes', '_shared.md'));
  const ofertaModeOk = existsSync(join(CODE_ROOT, 'assets', 'modes', 'oferta.md'));
  return {
    ok: templateOk && woff2Count > 0 && sharedModeOk && ofertaModeOk,
    cv_template: templateOk,
    woff2_fonts: woff2Count,
    modes_shared: sharedModeOk,
    modes_oferta: ofertaModeOk,
  };
}

async function checkPlaywrightChromium() {
  const override = resolveBrowserExecutable({ projectRoot: CODE_ROOT });
  const source = override ? override.source : 'bundled';
  let browser = null;
  try {
    const { chromium } = await import('playwright');
    const executablePath = override?.path || chromium.executablePath();
    const launchOpts = browserLaunchOptions(
      { headless: true, timeout: 10_000 },
      { projectRoot: CODE_ROOT, localContentOnly: true },
    );
    browser = await chromium.launch(launchOpts);
    return { ok: true, source, executable_path: executablePath, error: null };
  } catch (err) {
    return { ok: false, source, executable_path: override?.path ?? null, error: String(err?.message || err).split('\n')[0] };
  } finally {
    await browser?.close().catch(() => {});
  }
}

const nodeVerdict = nodeFloor(process.versions.node);
const checks = {
  node: { ok: nodeVerdict.pass === true, version: process.versions.node, required: NODE_ENGINES, label: nodeVerdict.label },
  dependencies: checkDependencies(),
  providers: checkProviders(),
  assets: checkAssets(),
  playwright_chromium: await checkPlaywrightChromium(),
};
const healthy = Object.values(checks).every((c) => c.ok === true);

if (JSON_MODE) {
  process.stdout.write(`${JSON.stringify({ status: healthy ? 'ok' : 'degraded', healthy, checks }, null, 2)}\n`);
} else {
  const mark = (ok) => (ok ? 'PASS' : 'FAIL');
  console.log(`HireLoop Career Engine Doctor — ${healthy ? 'HEALTHY' : 'DEGRADED'}`);
  console.log(`[${mark(checks.node.ok)}] Node: ${checks.node.label} (requires ${checks.node.required})`);
  console.log(`[${mark(checks.dependencies.ok)}] Dependencies: ${checks.dependencies.total - checks.dependencies.missing.length}/${checks.dependencies.total} installed`);
  console.log(`[${mark(checks.providers.ok)}] Provider adapters: ${checks.providers.loaded_count}`);
  console.log(`[${mark(checks.assets.ok)}] Assets: template=${checks.assets.cv_template}, fonts=${checks.assets.woff2_fonts}, modes=${checks.assets.modes_shared && checks.assets.modes_oferta}`);
  console.log(`[${mark(checks.playwright_chromium.ok)}] Playwright Chromium (${checks.playwright_chromium.source}): ${checks.playwright_chromium.executable_path || checks.playwright_chromium.error}`);
}
process.exit(healthy ? 0 : 1);
