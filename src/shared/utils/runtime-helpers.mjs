/**
 * src/shared/utils/runtime-helpers.mjs — Shared input validation, SSRF URL check,
 * bounded child-process execution, and timeout helpers for API orchestrators.
 */

import { execFile } from 'node:child_process';
import { ApiError } from '../../api/errors.mjs';
import { isBlockedAddress } from '../../features/job-discovery/providers/shared/_ip-guard.mjs';
import { CODE_ROOT } from '../config.mjs';

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0';
}

export function assertSafeExternalUrl(rawUrl, fieldName = 'url') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new ApiError(400, 'INVALID_URL', `${fieldName} must be a non-empty http(s) URL.`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ApiError(400, 'INVALID_URL', `${fieldName} is not a valid URL.`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new ApiError(400, 'INVALID_URL', `${fieldName} must use http:// or https://.`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host === 'metadata.google.internal'
    || (/^[\d.]+$/.test(host) && isBlockedAddress(host))
    || (host.includes(':') && isBlockedAddress(host))
  ) {
    throw new ApiError(400, 'SSRF_BLOCKED', `${fieldName} targets a private, loopback, or metadata host.`);
  }
  return parsed.toString();
}

export function runNodeScript(scriptPath, args, { env, timeoutMs }) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [scriptPath, ...args],
      {
        cwd: CODE_ROOT,
        env,
        timeout: timeoutMs,
        maxBuffer: 20 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          if (err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT') {
            rejectPromise(
              new ApiError(504, 'REQUEST_TIMEOUT', `Operation exceeded timeout budget (${timeoutMs} ms).`, {
                retryable: true,
              }),
            );
            return;
          }
          resolvePromise({
            exitCode: typeof err.code === 'number' ? err.code : 1,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            error: err,
          });
          return;
        }
        resolvePromise({
          exitCode: 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: null,
        });
      },
    );
  });
}

export function withTimeout(promise, timeoutMs, label = 'Request') {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new ApiError(504, 'REQUEST_TIMEOUT', `${label} exceeded timeout budget (${timeoutMs} ms).`, {
            retryable: true,
          }),
        );
      }, timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
