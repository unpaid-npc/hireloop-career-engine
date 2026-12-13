/**
 * src/api/errors.mjs — Structured API error mapped directly to the canonical
 * error envelope in `docs/INTERNAL_API_CONTRACT.md`.
 */

export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {{ retryable?: boolean, details?: Record<string, unknown> }} [opts]
   */
  constructor(status, code, message, { retryable = false, details = {} } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}
