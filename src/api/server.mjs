#!/usr/bin/env node
/**
 * api/server.mjs — Stateless internal HTTP microservice for HireLoop Career Engine
 * (Repo 2, strictly bound to 127.0.0.1:8001).
 *
 * Implements the 4 routes specified in `phase-b-docs/INTERNAL_API_CONTRACT.md`:
 *   GET  /internal/health
 *   POST /internal/jobs/scan
 *   POST /internal/jobs/evaluate
 *   POST /internal/resumes/tailor
 *
 * Security & privacy invariants:
 * - Constant-time `X-Internal-Api-Key` verification via `crypto.timingSafeEqual`
 *   on every `/internal/*` route except `GET /internal/health`.
 * - No CORS headers, no cookies, no persistent candidate PII on disk.
 * - Structured JSON access logs contain zero request bodies, CVs, JDs, PDFs, or keys.
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { runJobScan } from '../features/job-discovery/orchestrator.mjs';
import { runJobEvaluation } from '../features/job-evaluation/orchestrator.mjs';
import { runResumeTailor } from '../features/resume-builder/orchestrator.mjs';
import { config, isGeminiConfigured, loadConfig, redactSecrets } from '../shared/config.mjs';
import { checkHealth, closeSharedBrowser } from '../shared/monitoring/health.mjs';
import { isMainModule } from '../shared/utils/is-main-module.mjs';
import { cleanupActiveWorkspaces, sweepOrphanWorkspaces } from '../shared/workspace.mjs';
import { ApiError } from './errors.mjs';

function sha256Digest(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf-8').digest();
}

/**
 * Constant-time comparison of `X-Internal-Api-Key` against the configured secret
 * using equal-length SHA-256 digests (`crypto.timingSafeEqual`).
 *
 * @param {string | undefined} providedHeader
 * @param {string} expectedSecret
 * @returns {boolean}
 */
export function verifyInternalApiKey(providedHeader, expectedSecret) {
  if (typeof expectedSecret !== 'string' || !expectedSecret.trim()) return false;
  if (typeof providedHeader !== 'string' || !providedHeader.trim()) return false;
  const a = sha256Digest(providedHeader.trim());
  const b = sha256Digest(expectedSecret.trim());
  return timingSafeEqual(a, b);
}

function logEvent(level, fields) {
  const payload = {
    ts: new Date().toISOString(),
    level,
    service: config.serviceName,
    ...fields,
  };
  const line = `${JSON.stringify(payload)}\n`;
  if (level === 'error') process.stderr.write(line);
  else process.stdout.write(line);
}

function sendJson(res, statusCode, body, { requestId, extraHeaders = {} }) {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json, 'utf-8'),
    'X-Request-Id': requestId,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(json);
}

function sendError(res, err, { requestId, extraHeaders = {} }) {
  const status = err instanceof ApiError ? err.status : 500;
  const code = err instanceof ApiError ? err.code : 'INTERNAL_ERROR';
  const retryable = err instanceof ApiError ? Boolean(err.retryable) : false;
  const details = err instanceof ApiError && err.details ? err.details : {};
  const message = redactSecrets(
    err instanceof ApiError ? err.message : 'An unexpected internal error occurred.',
  );

  sendJson(
    res,
    status,
    {
      error: {
        code,
        message,
        retryable,
        details,
        request_id: requestId,
      },
    },
    { requestId, extraHeaders },
  );
  return { status, code };
}

/**
 * Read and strictly parse a UTF-8 JSON body with a hard byte-size cap.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Record<string, unknown>>}
 */
function readJsonBody(req, maxBytes) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.pause();
        fail(
          new ApiError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Request body exceeded the maximum allowed size of ${maxBytes} bytes.`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      fail(new ApiError(400, 'INVALID_JSON', 'Failed to read request body stream.'));
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        rejectPromise(new ApiError(400, 'INVALID_JSON', 'Request body must be non-empty JSON.'));
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectPromise(new ApiError(400, 'VALIDATION_ERROR', 'Request body must be a JSON object.'));
          return;
        }
        resolvePromise(parsed);
      } catch {
        rejectPromise(new ApiError(400, 'INVALID_JSON', 'Request body contains malformed JSON.'));
      }
    });
  });
}

function resolveRequestId(req) {
  const incoming = req.headers['x-request-id'];
  if (typeof incoming === 'string' && incoming.trim()) {
    // Strip control chars to prevent log injection.
    return incoming.trim().replace(/[\r\n\t\x00-\x1f\x7f]/g, '').slice(0, 128) || randomUUID();
  }
  return randomUUID();
}

/**
 * Create the configured internal HTTP server.
 *
 * @param {ReturnType<typeof loadConfig>} [runtimeConfig]
 */
export function createAppServer(runtimeConfig = loadConfig()) {
  let inFlight = 0;

  const server = createServer(async (req, res) => {
    const startedAt = Date.now();
    const requestId = resolveRequestId(req);
    const method = (req.method || 'GET').toUpperCase();
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://${runtimeConfig.host}:${runtimeConfig.port}`);
    } catch {
      const { status, code } = sendError(
        res,
        new ApiError(400, 'INVALID_URL', 'Malformed request URL.'),
        { requestId },
      );
      logEvent('warn', { request_id: requestId, method, path: '/', status, error_code: code, duration_ms: Date.now() - startedAt });
      return;
    }

    const pathname = parsedUrl.pathname;
    let countedInFlight = false;

    try {
      // 1. GET /internal/health (exempt from X-Internal-Api-Key per service contract)
      if (pathname === '/internal/health') {
        if (method !== 'GET') {
          throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'GET is required for /internal/health.');
        }
        const probe = parsedUrl.searchParams.get('probe') || 'fast';
        const { httpStatus, body } = await checkHealth({
          probe,
          requestId,
          capacity: { in_flight: inFlight, max_in_flight: runtimeConfig.maxInFlight },
        });
        sendJson(res, httpStatus, body, { requestId });
        logEvent(httpStatus === 200 ? 'info' : 'warn', {
          request_id: requestId,
          method,
          path: pathname,
          status: httpStatus,
          health_status: body.status,
          probe,
          duration_ms: Date.now() - startedAt,
        });
        return;
      }

      // Known authenticated routes
      const isScan = pathname === '/internal/jobs/scan';
      const isEvaluate = pathname === '/internal/jobs/evaluate';
      const isTailor = pathname === '/internal/resumes/tailor';

      if (!isScan && !isEvaluate && !isTailor) {
        throw new ApiError(404, 'NOT_FOUND', `Unknown route: ${pathname}`);
      }

      // Enforce constant-time X-Internal-Api-Key auth on every other /internal/* route
      const providedKey = typeof req.headers['x-internal-api-key'] === 'string'
        ? req.headers['x-internal-api-key']
        : '';
      if (!verifyInternalApiKey(providedKey, runtimeConfig.internalApiKey)) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Missing or invalid X-Internal-Api-Key header.');
      }

      if (method !== 'POST') {
        throw new ApiError(405, 'METHOD_NOT_ALLOWED', `POST is required for ${pathname}.`);
      }

      // Concurrency cap to avoid Chromium / scan memory saturation
      if (inFlight >= runtimeConfig.maxInFlight) {
        const overloadErr = new ApiError(
          503,
          'SERVICE_OVERLOADED',
          `Microservice concurrency limit reached (${runtimeConfig.maxInFlight} in-flight requests). Retry shortly.`,
          { retryable: true, details: { in_flight: inFlight, max_in_flight: runtimeConfig.maxInFlight } },
        );
        const { status, code } = sendError(res, overloadErr, {
          requestId,
          extraHeaders: { 'Retry-After': '5' },
        });
        logEvent('warn', { request_id: requestId, method, path: pathname, status, error_code: code, duration_ms: Date.now() - startedAt });
        return;
      }

      inFlight += 1;
      countedInFlight = true;

      const body = await readJsonBody(req, runtimeConfig.maxBodyBytes);

      if (isScan) {
        const result = await runJobScan(body, { requestId });
        sendJson(res, 200, result, { requestId });
        logEvent('info', {
          request_id: requestId,
          method,
          path: pathname,
          status: 200,
          jobs_found: result.summary?.total_found ?? 0,
          new_offers: result.summary?.new_offers_count ?? 0,
          repost_clusters: result.repost_clusters?.length ?? 0,
          partial_failure: result.partial_failure,
          duration_ms: Date.now() - startedAt,
        });
        return;
      }

      if (isEvaluate) {
        const result = await runJobEvaluation(body, { requestId });
        sendJson(res, 200, result, { requestId });
        logEvent('info', {
          request_id: requestId,
          method,
          path: pathname,
          status: 200,
          eval_status: result.status,
          score: result.score,
          final_decision: result.final_decision,
          provider: result.token_usage?.provider ?? null,
          duration_ms: Date.now() - startedAt,
        });
        return;
      }

      if (isTailor) {
        const result = await runResumeTailor(body, { requestId });
        sendJson(res, 200, result, { requestId });
        logEvent('info', {
          request_id: requestId,
          method,
          path: pathname,
          status: 200,
          page_count: result.page_count,
          fact_check_verdict: result.fact_check?.verdict ?? null,
          template: result.template_used,
          duration_ms: Date.now() - startedAt,
        });
      }
    } catch (err) {
      const { status, code } = sendError(res, err, { requestId });
      logEvent(status >= 500 ? 'error' : 'warn', {
        request_id: requestId,
        method,
        path: pathname,
        status,
        error_code: code,
        duration_ms: Date.now() - startedAt,
      });
    } finally {
      if (countedInFlight) inFlight = Math.max(0, inFlight - 1);
    }
  });

  // Disable Keep-Alive slowloris exposure & align header timeouts
  server.headersTimeout = 15_000;
  server.requestTimeout = runtimeConfig.timeouts.scanMaxMs + 10_000;

  return server;
}

async function startMain() {
  const runtimeConfig = loadConfig();

  // Sweep any orphaned temp workspaces left behind by a prior crash
  const swept = await sweepOrphanWorkspaces(runtimeConfig.orphanMaxAgeMs);
  if (swept > 0) {
    logEvent('info', { event: 'orphan_sweep_startup', removed: swept });
  }

  const sweepTimer = setInterval(() => {
    sweepOrphanWorkspaces(runtimeConfig.orphanMaxAgeMs).catch(() => {});
  }, runtimeConfig.orphanSweepIntervalMs);
  sweepTimer.unref?.();

  const server = createAppServer(runtimeConfig);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(sweepTimer);
    logEvent('info', { event: 'shutdown_start', signal });
    server.close(async () => {
      await Promise.allSettled([closeSharedBrowser(), cleanupActiveWorkspaces()]);
      logEvent('info', { event: 'shutdown_complete', signal });
      process.exit(0);
    });
    // Force exit if connections hang beyond 5s
    setTimeout(async () => {
      await Promise.allSettled([closeSharedBrowser(), cleanupActiveWorkspaces()]);
      process.exit(0);
    }, 5_000).unref?.();
  };

  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('SIGINT', () => { shutdown('SIGINT'); });

  server.listen(runtimeConfig.port, runtimeConfig.host, () => {
    logEvent('info', {
      event: 'server_started',
      host: runtimeConfig.host,
      port: runtimeConfig.port,
      version: runtimeConfig.serviceVersion,
      auth_configured: Boolean(runtimeConfig.internalApiKey),
      gemini_configured: isGeminiConfigured(runtimeConfig),
    });
  });
}

if (isMainModule(import.meta.url)) {
  startMain().catch((err) => {
    logEvent('error', { event: 'startup_failed', message: redactSecrets(err?.message || String(err)) });
    process.exit(1);
  });
}
