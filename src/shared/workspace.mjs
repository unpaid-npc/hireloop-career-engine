/**
 * api/workspace.mjs — Ephemeral per-request workspace manager.
 *
 * Guarantees that candidate resumes, CVs, profiles, portals, and rendered PDFs
 * are materialized ONLY under an isolated temp directory (`hl-cops-<uuid>`)
 * inside `os.tmpdir()` and ALWAYS deleted recursively in `finally`.
 *
 * Never writes a `.env` file into a temp workspace so untrusted payloads can
 * never influence `dotenv` or browser executable resolution.
 */

import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import { SCAN_HISTORY_COLUMNS } from '../features/job-discovery/scanner/scan-history-columns.mjs';
import { escapeFormulaCell } from '../features/job-discovery/scanner/tsv-formula-escape.mjs';
import { localToday } from './utils/local-today.mjs';
import { config } from './config.mjs';

export const WORKSPACE_PREFIX = 'hl-cops-';

/** @type {Set<string>} */
const activeWorkspaces = new Set();

function toYamlString(value) {
  if (typeof value === 'string') return value;
  return yaml.dump(value, { lineWidth: 120, noRefs: true });
}

function sanitizeTsvCell(value) {
  const flat = String(value ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  return escapeFormulaCell(flat);
}

/**
 * Serialize `prior_scan_history` JSON objects into the exact TSV schema read
 * by `scan.mjs` and `detect-reposts.mjs` (`lib/scan-history-columns.mjs`).
 *
 * @param {Array<Record<string, unknown>>} rows
 * @returns {string}
 */
export function formatScanHistoryTsv(rows) {
  const header = SCAN_HISTORY_COLUMNS.join('\t');
  const lines = [header];
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const cells = SCAN_HISTORY_COLUMNS.map((col) => {
        const val = row[col];
        if (Array.isArray(val)) return sanitizeTsvCell(val.join(','));
        return sanitizeTsvCell(val);
      });
      lines.push(cells.join('\t'));
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Serialize `blacklist` JSON objects into `data/blacklist.md` matching
 * `templates/blacklist.example.md`.
 *
 * @param {Array<{ value: string, scope?: string, reason?: string, since?: string }>} entries
 * @returns {string}
 */
export function formatBlacklistMarkdown(entries) {
  const today = localToday();
  const lines = [
    '# Company Blacklist',
    '',
    '| Company | Since | Scope | Reason |',
    '|---------|-------|-------|--------|',
  ];
  for (const entry of entries) {
    if (!entry || typeof entry.value !== 'string' || !entry.value.trim()) continue;
    const company = entry.value.replace(/\|/g, ' ').replace(/[\r\n]+/g, ' ').trim();
    const since = typeof entry.since === 'string' && entry.since.trim() ? entry.since.trim() : today;
    const scope = entry.scope === 'domain' ? 'domain' : 'company';
    const reason = String(entry.reason || '').replace(/\|/g, ' ').replace(/[\r\n]+/g, ' ').trim();
    lines.push(`| ${company} | ${since} | ${scope} | ${reason} |`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Create a unique ephemeral workspace (`hl-cops-<uuid>`), materialize request-scoped
 * candidate/portal files, invoke `fn(tempDir, paths)`, and guarantee recursive cleanup
 * in `finally` on both success and failure.
 *
 * @template T
 * @param {{
 *   cv_markdown?: string | null,
 *   article_digest_markdown?: string | null,
 *   voice_dna_markdown?: string | null,
 *   profile?: Record<string, unknown> | string | null,
 *   cv_facts_config?: Record<string, unknown> | null,
 *   profile_mode_markdown?: string | null,
 *   custom_rules_markdown?: string | null,
 *   portals_config?: Record<string, unknown> | string | null,
 *   prior_scan_history?: Array<Record<string, unknown>> | null,
 *   blacklist?: Array<{ value: string, scope?: string, reason?: string }> | null,
 * }} candidatePayload
 * @param {(tempDir: string, paths: Record<string, string | null>) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTempWorkspace(candidatePayload, fn) {
  const baseRoot = config.tempWorkspaceRoot || tmpdir();
  const tempDir = join(baseRoot, `${WORKSPACE_PREFIX}${randomUUID()}`);
  await mkdir(tempDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(tempDir, 0o700).catch(() => {});
  }
  activeWorkspaces.add(tempDir);

  const payload = candidatePayload && typeof candidatePayload === 'object' ? candidatePayload : {};

  const paths = {
    root: tempDir,
    cvPath: null,
    articleDigestPath: null,
    voiceDnaPath: null,
    profilePath: null,
    cvFactsConfigPath: null,
    profileModePath: null,
    customRulesPath: null,
    portalsPath: null,
    scanHistoryPath: null,
    blacklistPath: null,
    dataDir: join(tempDir, 'data'),
    outputDir: join(tempDir, 'output'),
    configDir: join(tempDir, 'config'),
    modesDir: join(tempDir, 'modes'),
  };

  try {
    await Promise.all([
      mkdir(paths.dataDir, { recursive: true, mode: 0o700 }),
      mkdir(paths.outputDir, { recursive: true, mode: 0o700 }),
      mkdir(paths.configDir, { recursive: true, mode: 0o700 }),
      mkdir(paths.modesDir, { recursive: true, mode: 0o700 }),
    ]);

    const writes = [];

    if (typeof payload.cv_markdown === 'string' && payload.cv_markdown.trim()) {
      paths.cvPath = join(tempDir, 'cv.md');
      writes.push(writeFile(paths.cvPath, payload.cv_markdown, 'utf-8'));
    }

    if (typeof payload.article_digest_markdown === 'string' && payload.article_digest_markdown.trim()) {
      paths.articleDigestPath = join(tempDir, 'article-digest.md');
      writes.push(writeFile(paths.articleDigestPath, payload.article_digest_markdown, 'utf-8'));
    }

    if (typeof payload.voice_dna_markdown === 'string' && payload.voice_dna_markdown.trim()) {
      paths.voiceDnaPath = join(tempDir, 'voice-dna.md');
      writes.push(writeFile(paths.voiceDnaPath, payload.voice_dna_markdown, 'utf-8'));
    }

    if (payload.profile && (typeof payload.profile === 'object' || typeof payload.profile === 'string')) {
      paths.profilePath = join(paths.configDir, 'profile.yml');
      writes.push(writeFile(paths.profilePath, toYamlString(payload.profile), 'utf-8'));
    }

    if (payload.cv_facts_config && typeof payload.cv_facts_config === 'object') {
      paths.cvFactsConfigPath = join(paths.configDir, 'cv-facts.json');
      writes.push(writeFile(paths.cvFactsConfigPath, JSON.stringify(payload.cv_facts_config, null, 2), 'utf-8'));
    } else if (paths.cvPath) {
      // Seed an empty fact-gate config when omitted so verify-cv-facts.mjs runs
      // cleanly without emitting a local temp-path "config not found" warning.
      paths.cvFactsConfigPath = join(paths.configDir, 'cv-facts.json');
      writes.push(
        writeFile(
          paths.cvFactsConfigPath,
          JSON.stringify(
            {
              allow_metrics: [],
              allow_facts: [],
              allow_swaps: [],
              forbidden_phrases: [],
              warn_phrases: [],
            },
            null,
            2,
          ),
          'utf-8',
        ),
      );
    }

    if (typeof payload.profile_mode_markdown === 'string' && payload.profile_mode_markdown.trim()) {
      paths.profileModePath = join(paths.modesDir, '_profile.md');
      writes.push(writeFile(paths.profileModePath, payload.profile_mode_markdown, 'utf-8'));
    }

    if (typeof payload.custom_rules_markdown === 'string' && payload.custom_rules_markdown.trim()) {
      paths.customRulesPath = join(paths.modesDir, '_custom.md');
      writes.push(writeFile(paths.customRulesPath, payload.custom_rules_markdown, 'utf-8'));
    }

    if (payload.portals_config && (typeof payload.portals_config === 'object' || typeof payload.portals_config === 'string')) {
      paths.portalsPath = join(tempDir, 'portals.yml');
      writes.push(writeFile(paths.portalsPath, toYamlString(payload.portals_config), 'utf-8'));
    }

    if (Array.isArray(payload.prior_scan_history) && payload.prior_scan_history.length > 0) {
      paths.scanHistoryPath = join(paths.dataDir, 'scan-history.tsv');
      writes.push(writeFile(paths.scanHistoryPath, formatScanHistoryTsv(payload.prior_scan_history), 'utf-8'));
    }

    if (Array.isArray(payload.blacklist) && payload.blacklist.length > 0) {
      paths.blacklistPath = join(paths.dataDir, 'blacklist.md');
      writes.push(writeFile(paths.blacklistPath, formatBlacklistMarkdown(payload.blacklist), 'utf-8'));
    }

    await Promise.all(writes);
    return await fn(tempDir, paths);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    activeWorkspaces.delete(tempDir);
  }
}

/**
 * Remove orphaned `hl-cops-*` directories left behind by a hard crash (SIGKILL/OOM).
 *
 * @param {number} [maxAgeMs]
 * @returns {Promise<number>} Number of orphaned directories removed.
 */
export async function sweepOrphanWorkspaces(maxAgeMs = config.orphanMaxAgeMs) {
  const baseRoot = config.tempWorkspaceRoot || tmpdir();
  let removed = 0;
  try {
    const entries = await readdir(baseRoot, { withFileTypes: true });
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(WORKSPACE_PREFIX)) continue;
      const fullPath = join(baseRoot, entry.name);
      if (activeWorkspaces.has(fullPath)) continue;
      try {
        const info = await stat(fullPath);
        if (now - info.mtimeMs >= maxAgeMs) {
          await rm(fullPath, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        // Ignore entries concurrently deleted by another process.
      }
    }
  } catch {
    // Ignore unreadable temp root; /internal/health reports tmpdir writability.
  }
  return removed;
}

/**
 * Best-effort cleanup of all currently tracked workspaces during graceful shutdown.
 */
export async function cleanupActiveWorkspaces() {
  const targets = [...activeWorkspaces];
  await Promise.all(
    targets.map((dir) =>
      rm(dir, { recursive: true, force: true })
        .catch(() => {})
        .finally(() => activeWorkspaces.delete(dir)),
    ),
  );
}
