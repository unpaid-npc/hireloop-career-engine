/**
 * src/features/job-discovery/orchestrator.mjs — Stateless request orchestrator
 * for `POST /internal/jobs/scan`.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError } from '../../api/errors.mjs';
import {
  buildSafeChildEnv,
  CODE_ROOT,
  config,
  redactSecrets,
  resolveTimeoutMs,
} from '../../shared/config.mjs';
import {
  assertSafeExternalUrl,
  isPlainObject,
  runNodeScript,
} from '../../shared/utils/runtime-helpers.mjs';
import { withTempWorkspace } from '../../shared/workspace.mjs';
import { detectReposts, loadAggregatorCompanies, parseScanHistory } from './deduplication/detect-reposts.mjs';
import { findCrossListings } from './deduplication/fingerprint-core.mjs';
import { canonicalJobKey } from './deduplication/url-key.mjs';
import { parsedScanHistory } from './scanner/scan-history-columns.mjs';
import { portalTopLevelTypos } from './scanner/validate-portals.mjs';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validateScanRequest(payload) {
  if (!isPlainObject(payload)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Request body must be a JSON object.');
  }
  const portals = payload.portals_config;
  if (!isPlainObject(portals)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'portals_config is required and must be an object.');
  }

  const typos = portalTopLevelTypos(portals);
  if (typos.length > 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', `Unknown portals_config top-level key(s): ${typos.map((t) => t.key).join(', ')}.`, {
      details: { typos },
    });
  }

  const companies = Array.isArray(portals.tracked_companies) ? portals.tracked_companies : [];
  const boards = Array.isArray(portals.job_boards) ? portals.job_boards : [];
  const enabledCompanies = companies.filter((e) => e && typeof e === 'object' && e.enabled !== false);
  const enabledBoards = boards.filter((e) => e && typeof e === 'object' && e.enabled !== false);

  if (enabledCompanies.length + enabledBoards.length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'portals_config must contain at least one enabled entry in tracked_companies or job_boards.');
  }

  for (const entry of [...enabledCompanies, ...enabledBoards]) {
    for (const urlKey of ['careers_url', 'api', 'url']) {
      if (typeof entry[urlKey] === 'string' && entry[urlKey].trim()) {
        assertSafeExternalUrl(entry[urlKey], `portals_config.${entry.name || 'entry'}.${urlKey}`);
      }
    }
  }

  const priorHistory = payload.prior_scan_history ?? [];
  if (!Array.isArray(priorHistory)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'prior_scan_history must be an array.');
  }

  const blacklist = payload.blacklist ?? [];
  if (!Array.isArray(blacklist)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'blacklist must be an array.');
  }
  for (const item of blacklist) {
    if (!isPlainObject(item) || typeof item.value !== 'string' || !item.value.trim()) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Each blacklist item must have a non-empty string "value".');
    }
    if (item.scope !== undefined && item.scope !== 'company' && item.scope !== 'domain') {
      throw new ApiError(400, 'VALIDATION_ERROR', 'blacklist[].scope must be "company" or "domain".');
    }
  }

  const opts = isPlainObject(payload.options) ? payload.options : {};
  if (opts.posted_after != null && !ISO_DATE_RE.test(String(opts.posted_after))) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'options.posted_after must be YYYY-MM-DD.');
  }
  if (opts.posted_before != null && !ISO_DATE_RE.test(String(opts.posted_before))) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'options.posted_before must be YYYY-MM-DD.');
  }
  if (opts.since_days != null) {
    const s = Number(opts.since_days);
    if (!Number.isSafeInteger(s) || s < 1) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'options.since_days must be a positive integer.');
    }
  }
  if (opts.posted_after && opts.posted_before && String(opts.posted_after) > String(opts.posted_before)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'options.posted_after must be <= options.posted_before.');
  }
  const repostWindow = opts.repost_window_days ?? 90;
  if (!Number.isSafeInteger(repostWindow) || repostWindow < 1 || repostWindow > 365) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'options.repost_window_days must be an integer between 1 and 365.');
  }
  const repostMinSpan = opts.repost_min_span_days ?? 1;
  if (!Number.isSafeInteger(repostMinSpan) || repostMinSpan < 1 || repostMinSpan > 90) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'options.repost_min_span_days must be an integer between 1 and 90.');
  }
  const concurrency = opts.concurrency ?? 10;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 20) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'options.concurrency must be an integer between 1 and 20.');
  }
  const hostConcurrency = opts.host_concurrency ?? 10;
  if (!Number.isSafeInteger(hostConcurrency) || hostConcurrency < 1 || hostConcurrency > 20) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'options.host_concurrency must be an integer between 1 and 20.');
  }

  return {
    portals,
    priorHistory,
    blacklist,
    candidateProfile: isPlainObject(payload.candidate_profile) ? payload.candidate_profile : null,
    enabledCompaniesCount: enabledCompanies.length,
    enabledBoardsCount: enabledBoards.length,
    options: {
      company: typeof opts.company === 'string' && opts.company.trim() ? opts.company.trim() : null,
      since_days: opts.since_days ?? null,
      posted_after: opts.posted_after ?? null,
      posted_before: opts.posted_before ?? null,
      verify_liveness: opts.verify_liveness === true,
      rediscover_404: opts.rediscover_404 === true,
      throttle_ms: Number.isSafeInteger(opts.throttle_ms) && opts.throttle_ms > 0 ? opts.throttle_ms : 0,
      include_blacklisted: opts.include_blacklisted === true,
      run_repost_detector: opts.run_repost_detector !== false,
      repost_window_days: repostWindow,
      repost_min_span_days: repostMinSpan,
      concurrency,
      host_concurrency: hostConcurrency,
      timeout_ms: resolveTimeoutMs(
        opts.timeout_ms,
        opts.verify_liveness === true ? config.timeouts.scanVerifyDefaultMs : config.timeouts.scanDefaultMs,
        config.timeouts.scanMaxMs,
      ),
    },
  };
}

function parseJsonReceipt(stdout) {
  const lines = String(stdout || '').trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        // Keep scanning.
      }
    }
  }
  return null;
}

function parseScanRunsRow(tsvText) {
  const lines = String(tsvText || '').trim().split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return null;
  const headers = lines[0].split('\t');
  const values = lines.at(-1).split('\t');
  const row = {};
  headers.forEach((h, i) => { row[h] = values[i] ?? ''; });
  return row;
}

function parsePortalHealthRows(tsvText) {
  const lines = String(tsvText || '').trim().split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return [];
  const start = lines[0].startsWith('timestamp\t') ? 1 : 0;
  const out = [];
  for (let i = start; i < lines.length; i += 1) {
    const [timestamp, company, status] = lines[i].split('\t');
    if (company) {
      out.push({ timestamp, company, status: status || 'unknown' });
    }
  }
  return out;
}

function trustLevelForScore(score) {
  if (score == null || !Number.isFinite(score)) return 'high';
  if (score >= 80) return 'high';
  if (score >= 50) return 'medium';
  return 'low';
}

/**
 * Execute `POST /internal/jobs/scan`.
 */
export async function runJobScan(payload, { requestId }) {
  const startedAt = Date.now();
  const validated = validateScanRequest(payload);
  const { portals, priorHistory, blacklist, candidateProfile, options } = validated;

  return withTempWorkspace(
    {
      portals_config: portals,
      profile: candidateProfile,
      prior_scan_history: priorHistory,
      blacklist,
    },
    async (tempDir, paths) => {
      const args = ['--json', '--quiet'];
      if (options.company) args.push('--company', options.company);
      if (options.since_days) args.push('--since', String(options.since_days));
      if (options.posted_after) args.push('--posted-after', options.posted_after);
      if (options.posted_before) args.push('--posted-before', options.posted_before);
      if (options.verify_liveness) {
        args.push('--verify');
        if (options.rediscover_404) args.push('--rediscover-404');
        if (options.throttle_ms > 0) args.push(`--throttle=${options.throttle_ms}`);
      }
      if (options.include_blacklisted) args.push('--include-blacklisted');

      const childEnv = buildSafeChildEnv(tempDir, {
        CAREER_OPS_SCAN_CONCURRENCY: String(options.concurrency),
        CAREER_OPS_SCAN_HOST_CONCURRENCY: String(options.host_concurrency),
        CAREER_OPS_WRITE_OFFERS_SIDECAR: '1',
      });

      const scanScriptPath = join(CODE_ROOT, 'src', 'features', 'job-discovery', 'scanner', 'scan.mjs');
      const res = await runNodeScript(scanScriptPath, args, {
        env: childEnv,
        timeoutMs: options.timeout_ms,
      });

      const receipt = parseJsonReceipt(res.stdout);
      if (!receipt) {
        const stderrHint = redactSecrets(res.stderr.trim().slice(0, 400));
        throw new ApiError(502, 'ALL_SCAN_TARGETS_FAILED', `Scanner did not emit a valid JSON receipt.${stderrHint ? ` ${stderrHint}` : ''}`);
      }

      const errors = Array.isArray(receipt.errors) ? receipt.errors : [];
      const scannedCount = Number(receipt.scanned || 0);
      if (scannedCount > 0 && errors.length >= scannedCount && Number(receipt.found || 0) === 0) {
        throw new ApiError(502, 'ALL_SCAN_TARGETS_FAILED', 'All configured scan targets failed.', {
          retryable: true,
          details: { errors },
        });
      }

      // Read workspace TSV and ephemeral sidecar outputs before `finally` deletes tempDir.
      const historyFile = join(paths.dataDir, 'scan-history.tsv');
      const healthFile = join(paths.dataDir, 'portal-health.tsv');
      const runsFile = join(paths.dataDir, 'scan-runs.tsv');
      const offersSidecarFile = join(paths.dataDir, 'scan-offers.json');

      const historyText = existsSync(historyFile) ? await readFile(historyFile, 'utf-8') : '';
      const healthText = existsSync(healthFile) ? await readFile(healthFile, 'utf-8') : '';
      const runsText = existsSync(runsFile) ? await readFile(runsFile, 'utf-8') : '';
      const offersSidecarText = existsSync(offersSidecarFile) ? await readFile(offersSidecarFile, 'utf-8') : '';

      const sidecarByUrl = new Map();
      if (offersSidecarText.trim()) {
        try {
          const parsedSidecar = JSON.parse(offersSidecarText);
          if (Array.isArray(parsedSidecar)) {
            for (const item of parsedSidecar) {
              if (!isPlainObject(item) || typeof item.url !== 'string' || !item.url.trim()) continue;
              const rawItemUrl = item.url.trim();
              sidecarByUrl.set(rawItemUrl, item);
              const canonKey = canonicalJobKey(rawItemUrl);
              if (canonKey && !sidecarByUrl.has(canonKey)) {
                sidecarByUrl.set(canonKey, item);
              }
            }
          }
        } catch {
          // Best-effort enrichment: fall back cleanly to scan-history.tsv fields.
        }
      }

      const allHistoryRows = parsedScanHistory(historyText);
      const addedUrlSet = new Set(Array.isArray(receipt.added_urls) ? receipt.added_urls : []);
      const newHistoryRows = allHistoryRows.slice(priorHistory.length);

      const newOffersByUrl = new Map();
      for (const row of newHistoryRows) {
        if (row.status === 'added' && row.url) {
          newOffersByUrl.set(row.url, row);
        }
      }

      const jobs = (Array.isArray(receipt.added_urls) ? receipt.added_urls : []).map((url) => {
        const row = newOffersByUrl.get(url) || {};
        const canonicalKey = canonicalJobKey(url) || url;
        const sidecar = sidecarByUrl.get(url) || sidecarByUrl.get(canonicalKey) || null;
        const parsedTrust = row.trust_score !== '' && row.trust_score !== undefined ? Number(row.trust_score) : 100;
        const trustScore = Number.isFinite(parsedTrust) ? parsedTrust : 100;
        const trustFlags = row.trust_flags ? String(row.trust_flags).split(',').map((s) => s.trim()).filter(Boolean) : [];
        const workplaceType = typeof sidecar?.workplace_type === 'string' && sidecar.workplace_type.trim()
          ? sidecar.workplace_type.trim()
          : null;
        const salary = typeof sidecar?.salary === 'string' && sidecar.salary.trim()
          ? sidecar.salary.trim()
          : (isPlainObject(sidecar?.salary) ? sidecar.salary : null);
        const description = typeof sidecar?.description_excerpt === 'string' && sidecar.description_excerpt.trim()
          ? sidecar.description_excerpt.trim().slice(0, 400)
          : null;
        const postedAt = row.posted_at
          || (typeof sidecar?.posted_at === 'string' && sidecar.posted_at.trim() ? sidecar.posted_at.trim() : null);
        return {
          url,
          canonical_key: canonicalKey,
          company: row.company || '',
          normalized_company: row.normalized_company || String(row.company || '').toLowerCase(),
          title: row.title || '',
          location: row.location || '',
          workplace_type: workplaceType,
          employment_type: row.employment_type || null,
          posted_at: postedAt,
          salary,
          description,
          source_provider: row.portal || null,
          fingerprint: row.fingerprint || null,
          trust_score: trustScore,
          trust_level: trustLevelForScore(trustScore),
          trust_flags: trustFlags,
          liveness_status: options.verify_liveness ? 'active' : 'unchecked',
          blacklisted: false,
          aggregator_warning: null,
        };
      });

      // Repost clustering (pure in-process call on combined prior + new history).
      let repostClusters = [];
      if (options.run_repost_detector && historyText.trim()) {
        const aggregators = paths.portalsPath ? loadAggregatorCompanies(paths.portalsPath) : new Set();
        const parsedForReposts = parseScanHistory(historyText);
        const clusters = detectReposts(
          parsedForReposts,
          options.repost_window_days,
          options.repost_min_span_days,
          aggregators,
        );
        repostClusters = clusters.map((c) => ({
          company: c.company,
          role: c.role,
          repost_count: c.repostCount,
          first_seen: c.firstSeen,
          last_seen: c.lastSeen,
          days_span: c.daysSpan,
          appearances: (c.appearances || []).map((a) => ({
            url: a.url,
            date: a.date,
            title: a.title,
          })),
        }));
      }

      // Cross-listing detection on new offers that have fingerprints.
      let crossListings = [];
      try {
        const priorFpMap = new Map();
        for (const r of allHistoryRows.slice(0, priorHistory.length)) {
          if (r.fingerprint && r.url) {
            priorFpMap.set(r.url, { fingerprint: r.fingerprint, company: r.company, title: r.title });
          }
        }
        const candidatesWithFp = jobs.filter((j) => j.fingerprint);
        if (candidatesWithFp.length > 0 && priorFpMap.size > 0) {
          const rawCross = findCrossListings(
            candidatesWithFp.map((j) => ({ url: j.url, company: j.company, title: j.title, fingerprint: j.fingerprint })),
            priorFpMap,
          );
          if (Array.isArray(rawCross)) {
            crossListings = rawCross.map((x) => ({
              offer_url: x.offer?.url || x.offerUrl || '',
              offer_company: x.offer?.company || x.offerCompany || '',
              matched_url: x.matched?.url || x.matchedUrl || '',
              matched_company: x.matched?.company || x.matchedCompany || '',
              similarity_score: x.similarity ?? 1,
            }));
          }
        }
      } catch {
        crossListings = [];
      }

      const healthRows = parsePortalHealthRows(healthText);
      const passedByCompany = new Map();
      for (const j of jobs) {
        passedByCompany.set(j.company, (passedByCompany.get(j.company) || 0) + 1);
      }
      const portalHealth = healthRows.map((h) => ({
        company: h.company,
        status: h.status,
        fetched: null,
        passed: passedByCompany.get(h.company) || 0,
      }));

      const runRow = parseScanRunsRow(runsText) || {};
      const num = (k) => {
        const v = Number(runRow[k]);
        return Number.isFinite(v) ? v : 0;
      };

      const filteredBreakdown = {
        title: num('filtered_title'),
        location: num('filtered_location'),
        age: num('filtered_age'),
        posted_date: num('filtered_posted_date'),
        tier: num('filtered_tier'),
        salary: num('filtered_salary'),
        workplace: num('filtered_workplace'),
        employment_type: 0,
        content: num('filtered_content'),
        country_eligibility: num('filtered_country_eligibility'),
        visa: num('filtered_visa'),
        blacklist: num('filtered_blacklist'),
        cooldown: num('filtered_cooldown'),
        experience: 0,
      };

      return {
        receipt_version: receipt.version || 'careerops.scan.receipt@1',
        request_id: requestId,
        scanned_at: new Date().toISOString(),
        partial_failure: errors.length > 0,
        summary: {
          companies_scanned: num('companies') || validated.enabledCompaniesCount,
          boards_scanned: num('boards') || validated.enabledBoardsCount,
          total_found: Number(receipt.found || 0),
          filtered_total: Number(receipt.filtered || 0),
          filtered_breakdown: filteredBreakdown,
          duplicates_skipped: Number(receipt.duplicates || 0),
          expired_dropped: newHistoryRows.filter((r) => r.status === 'skipped_expired').length,
          new_offers_count: addedUrlSet.size,
          errors_count: errors.length,
        },
        jobs,
        repost_clusters: repostClusters,
        cross_listings: crossListings,
        portal_health: portalHealth,
        partial_boards: Array.isArray(receipt.partial) ? receipt.partial : [],
        errors,
        duration_ms: Date.now() - startedAt,
      };
    },
  );
}
