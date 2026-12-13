// Offline local-parser fixture mode invoked by `scan.mjs` during `POST /internal/jobs/scan` tests.
if (process.argv.includes('--emit-mock-scan-jobs')) {
  const longDescription = `${'Build high-throughput UPI and IMPS payment microservices in Bengaluru using Node.js, TypeScript, AWS, and PostgreSQL. '.repeat(5)}End of JD.`;
  process.stdout.write(
    JSON.stringify([
      {
        title: 'Senior Backend Engineer — UPI Payments',
        url: 'https://careers.example.com/jobs/india-upi-001',
        company: 'FinTech India Synthetic',
        location: 'Bengaluru, Karnataka, India',
        workplaceType: 'hybrid',
        employmentType: 'full_time',
        postedAt: '2026-12-08T09:00:00Z',
        salary: { min: 2800000, max: 4200000, currency: 'INR' },
        description: longDescription,
      },
      {
        title: 'Platform Engineer',
        url: 'https://careers.example.com/jobs/india-platform-002',
        company: 'FinTech India Synthetic',
        location: 'Hyderabad, India',
      },
    ]),
  );
  process.exit(0);
}

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { readdir } from 'node:fs/promises';
import { ApiError } from '../../src/api/errors.mjs';
import {
  computeRateLimitDelayMs,
  withLlmRateLimitRetry,
} from '../../src/features/job-evaluation/llm/llm-client.mjs';
import { applyRateLimitEvaluationFallback } from '../../src/features/job-evaluation/orchestrator.mjs';
import { DEFAULT_GEMINI_MODEL, isGeminiConfigured, loadConfig } from '../../src/shared/config.mjs';

const TEST_PORT = 8099;
const TEST_HOST = '127.0.0.1';
const TEST_API_KEY = 'test-secret-key-32-chars-minimum-001';
const BASE_URL = `http://${TEST_HOST}:${TEST_PORT}`;

const AARAV_CV_MARKDOWN = `# Aarav Sharma

## Work Experience
### FinTech Corp — Bengaluru, India
**Senior Software Engineer** · Jan 2023 – Present
- Led development of microservices serving 40% of daily transactions.
- Implemented real-time fraud detection reducing losses by 15%.
- Mentored 5 junior developers on Node.js and cloud architecture.

## Education
- B.Tech Computer Science, NIT Surathkal (Synthetic) (2018)

## Skills
Node.js, TypeScript, AWS, Docker, PostgreSQL
`;

const FAKE_TAILORED_PAYLOAD = {
  mode: 'render_payload',
  candidate: {
    cv_markdown: AARAV_CV_MARKDOWN,
  },
  tailored_payload: {
    candidate: {
      name: 'Aarav Sharma',
      title: 'Senior Software Engineer',
      email: 'aarav.sharma.synthetic@example.com',
    },
    summary: 'Senior Software Engineer specializing in FinTech microservices.',
    experience: [
      {
        company: 'FinTech Corp',
        role: 'Senior Software Engineer',
        period: 'Jan 2023 - Present',
        bullets: [
          'Served 50k users daily across payment gateways.',
          'Led development of microservices serving 40% of daily transactions.',
          'Implemented real-time fraud detection reducing losses by 15%.',
        ],
      },
    ],
    education: [
      {
        title: 'B.Tech Computer Science',
        org: 'NIT Surathkal (Synthetic)',
        year: '2018',
      },
    ],
    skills: [
      {
        category: 'Backend & Cloud',
        items: ['Node.js', 'TypeScript', 'AWS', 'Docker', 'PostgreSQL'],
      },
    ],
  },
};

let serverProcess;
let stderrBuffer = '';

async function startTestServer() {
  const env = { ...process.env };
  delete env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete env.CAREER_OPS_BROWSER_SANDBOX;
  env.PORT = String(TEST_PORT);
  env.HOST = TEST_HOST;
  env.INTERNAL_API_KEY = TEST_API_KEY;
  env.GEMINI_API_KEY = 'replace_with_local_key';

  serverProcess = spawn('node', ['src/api/server.mjs'], {
    env,
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProcess.stderr.on('data', (chunk) => {
    stderrBuffer += chunk.toString();
  });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (serverProcess.exitCode !== null) {
      throw new Error(`Server exited early (${serverProcess.exitCode}): ${stderrBuffer}`);
    }
    try {
      const res = await fetch(`${BASE_URL}/internal/health`);
      if (res.status === 200 || res.status === 503) return;
    } catch {
      // Server still booting
    }
    await setTimeout(250);
  }
  throw new Error(`Timed out waiting for test server on ${BASE_URL}. stderr: ${stderrBuffer}`);
}

async function stopTestServer() {
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill('SIGTERM');
    await Promise.race([once(serverProcess, 'exit'), setTimeout(3000)]);
    if (serverProcess.exitCode === null) serverProcess.kill('SIGKILL');
  }
}

async function getTempDirs() {
  const dirs = await readdir(tmpdir());
  return dirs.filter((d) => d.startsWith('career-ops-req-') || d.startsWith('hl-cops-'));
}

describe('Internal API Contract Tests', () => {
  let beforeTempDirs = [];

  before(async () => {
    beforeTempDirs = await getTempDirs();
    await startTestServer();
  });

  after(async () => {
    await stopTestServer();
    await setTimeout(300);
  });

  describe('GET /internal/health', () => {
    test('returns 200 with ok status and playwright chromium check', async () => {
      const response = await fetch(`${BASE_URL}/internal/health`, {
        method: 'GET',
        headers: { 'X-Request-Id': 'test-health-1' },
      });

      assert.equal(response.status, 200, 'Should return HTTP 200');
      const body = await response.json();
      assert.equal(body.status, 'ok', 'Status should be "ok"');
      assert.equal(typeof body.gemini_configured, 'boolean', 'gemini_configured should be a boolean');
      assert.equal(body.checks?.playwright_chromium?.ok, true, 'Playwright Chromium check should pass');

      const serialized = JSON.stringify(body);
      assert.equal('geminiApiKey' in body, false, 'Must not expose geminiApiKey field');
      assert.equal('gemini_api_key' in body, false, 'Must not expose gemini_api_key field');
      const rawGeminiKey = (process.env.GEMINI_API_KEY || '').trim();
      if (rawGeminiKey) {
        assert.equal(serialized.includes(rawGeminiKey), false, 'Health response must never expose GEMINI_API_KEY');
      }
    });
  });

  describe('isGeminiConfigured() & loadConfig() defaults', () => {
    test('returns false for empty strings and replace_with_* placeholders, true for non-placeholder key', () => {
      assert.equal(isGeminiConfigured({ geminiApiKey: '' }), false);
      assert.equal(isGeminiConfigured({ geminiApiKey: '   ' }), false);
      assert.equal(isGeminiConfigured({}), false);
      assert.equal(isGeminiConfigured({ geminiApiKey: 'replace_with_local_key' }), false);
      assert.equal(isGeminiConfigured({ geminiApiKey: 'replace_with_your_gemini_key' }), false);
      assert.equal(isGeminiConfigured({ geminiApiKey: 'REPLACE_WITH_API_KEY' }), false);
      assert.equal(isGeminiConfigured({ geminiApiKey: 'Replace_With_Custom' }), false);
      assert.equal(isGeminiConfigured({ geminiApiKey: 'AIzaSyTestNonPlaceholderKey12345' }), true);
    });

    test('loadConfig({}) defaults geminiModel to gemini-3.5-flash-lite and respects overrides', () => {
      assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite');
      assert.equal(loadConfig({}).geminiModel, 'gemini-3.5-flash-lite');
      assert.equal(loadConfig({ GEMINI_MODEL: '   ' }).geminiModel, 'gemini-3.5-flash-lite');
      assert.equal(loadConfig({ GEMINI_MODEL: 'gemini-2.5-pro' }).geminiModel, 'gemini-2.5-pro');
    });
  });

  describe('Authentication Enforcement', () => {
    describe('POST /internal/jobs/evaluate', () => {
      test('returns 401 with missing X-Internal-Api-Key', async () => {
        const response = await fetch(`${BASE_URL}/internal/jobs/evaluate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'test-auth-1' },
          body: JSON.stringify({ job: { jd_text: 'test' } }),
        });

        assert.equal(response.status, 401);
        const body = await response.json();
        assert.equal(body.error.code, 'UNAUTHORIZED');
      });

      test('returns 401 with wrong X-Internal-Api-Key', async () => {
        const response = await fetch(`${BASE_URL}/internal/jobs/evaluate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Api-Key': 'wrong-key',
            'X-Request-Id': 'test-auth-2',
          },
          body: JSON.stringify({ job: { jd_text: 'test' } }),
        });

        assert.equal(response.status, 401);
        const body = await response.json();
        assert.equal(body.error.code, 'UNAUTHORIZED');
      });
    });

    describe('POST /internal/resumes/tailor', () => {
      test('returns 401 with missing X-Internal-Api-Key', async () => {
        const response = await fetch(`${BASE_URL}/internal/resumes/tailor`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'test-auth-3' },
          body: JSON.stringify({ candidate: { cv_markdown: 'test' } }),
        });

        assert.equal(response.status, 401);
        const body = await response.json();
        assert.equal(body.error.code, 'UNAUTHORIZED');
      });

      test('returns 401 with wrong X-Internal-Api-Key', async () => {
        const response = await fetch(`${BASE_URL}/internal/resumes/tailor`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Api-Key': 'wrong-key',
            'X-Request-Id': 'test-auth-4',
          },
          body: JSON.stringify({ candidate: { cv_markdown: 'test' } }),
        });

        assert.equal(response.status, 401);
        const body = await response.json();
        assert.equal(body.error.code, 'UNAUTHORIZED');
      });
    });
  });

  describe('Validation', () => {
    describe('POST /internal/resumes/tailor', () => {
      test('returns 400 with malformed JSON body', async () => {
        const response = await fetch(`${BASE_URL}/internal/resumes/tailor`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Api-Key': TEST_API_KEY,
            'X-Request-Id': 'test-val-1',
          },
          body: '{"invalid": json}',
        });

        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.error.code, 'INVALID_JSON');
      });

      test('returns 400 with missing required fields', async () => {
        const response = await fetch(`${BASE_URL}/internal/resumes/tailor`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Api-Key': TEST_API_KEY,
            'X-Request-Id': 'test-val-2',
          },
          body: JSON.stringify({}),
        });

        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.error.code, 'VALIDATION_ERROR');
      });
    });
  });

  describe('Anti-fabrication Gate', () => {
    test('POST /internal/resumes/tailor with fabricated metric returns 422 FACT_CHECK_BLOCKED', async () => {
      const response = await fetch(`${BASE_URL}/internal/resumes/tailor`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Api-Key': TEST_API_KEY,
          'X-Request-Id': 'test-fact-1',
        },
        body: JSON.stringify(FAKE_TAILORED_PAYLOAD),
      });

      assert.equal(response.status, 422);
      const body = await response.json();
      assert.equal(body.error.code, 'FACT_CHECK_BLOCKED');
      assert.equal(body.pdf_base64, undefined, 'PDF must not be returned when blocked');
      assert.ok(
        Array.isArray(body.error.details?.invented) && body.error.details.invented.length > 0,
        'details.invented should list the fabricated metric'
      );
    });
  });

  describe('POST /internal/jobs/evaluate', () => {
    test('returns all required contract keys and clean plain-text verdict_lead without raw ** markers', async () => {
      const response = await fetch(`${BASE_URL}/internal/jobs/evaluate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Api-Key': TEST_API_KEY,
          'X-Request-Id': 'test-eval-contract-1',
        },
        body: JSON.stringify({
          job: {
            role_hint: 'Senior Backend Engineer',
            company_hint: 'FinTech Corp',
            jd_text: 'We are seeking a Senior Backend Engineer with strong Node.js, TypeScript, AWS, Docker, and PostgreSQL experience to build scalable microservices.',
          },
          candidate: {
            cv_markdown: AARAV_CV_MARKDOWN,
          },
        }),
      });

      assert.equal(response.status, 200);
      const body = await response.json();
      const requiredKeys = [
        'status',
        'score',
        'score_band',
        'final_decision',
        'ethical_advisory',
        'verdict_lead',
        'machine_summary',
        'blocks',
        'keywords_extracted',
        'keyword_coverage',
        'report_markdown',
        'token_usage',
      ];
      for (const key of requiredKeys) {
        assert.ok(key in body, `Response must contain required key "${key}"`);
      }
      assert.equal(body.status, 'evaluated');
      assert.equal(typeof body.verdict_lead, 'string');
      assert.ok(body.verdict_lead.length > 0, 'verdict_lead should be non-empty');
      assert.equal(body.verdict_lead.includes('**'), false, 'verdict_lead must not contain raw ** markdown asterisks');
    });
  });

  describe('POST /internal/jobs/scan sidecar enrichment', () => {
    test('preserves workplace_type, salary, description (<=400 chars), and posted_at from ephemeral sidecar without leaving temp dirs', async () => {
      const preScanDirs = await getTempDirs();

      const response = await fetch(`${BASE_URL}/internal/jobs/scan`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Api-Key': TEST_API_KEY,
          'X-Request-Id': 'test-scan-sidecar-1',
        },
        body: JSON.stringify({
          portals_config: {
            tracked_companies: [
              {
                name: 'FinTech India Synthetic',
                careers_url: 'https://careers.example.com/jobs',
                parser: {
                  command: 'node',
                  script: 'tests/api/internal-api.test.mjs',
                  args: ['--emit-mock-scan-jobs'],
                },
                enabled: true,
              },
            ],
          },
          options: {
            run_repost_detector: false,
          },
        }),
      });

      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(Array.isArray(body.jobs), true);
      assert.equal(body.jobs.length, 2);

      const enriched = body.jobs.find((j) => j.url === 'https://careers.example.com/jobs/india-upi-001');
      assert.ok(enriched, 'Expected enriched job in scan response');
      assert.equal(enriched.workplace_type, 'hybrid');
      assert.equal(enriched.employment_type, 'full_time');
      assert.equal(enriched.salary, '2800000-4200000 INR');
      assert.equal(enriched.posted_at, '2026-12-08');
      assert.equal(typeof enriched.description, 'string');
      assert.ok(enriched.description.length > 0 && enriched.description.length <= 400, 'description excerpt must be <= 400 chars');
      assert.ok(enriched.description.includes('UPI'), 'description should preserve JD content');

      const minimal = body.jobs.find((j) => j.url === 'https://careers.example.com/jobs/india-platform-002');
      assert.ok(minimal, 'Expected minimal job in scan response');
      assert.equal(minimal.workplace_type, null);
      assert.equal(minimal.salary, null);
      assert.equal(minimal.description, null);
      assert.equal(minimal.posted_at, null);

      const postScanDirs = await getTempDirs();
      const leaked = postScanDirs.filter((d) => !preScanDirs.includes(d));
      assert.equal(leaked.length, 0, `Scan sidecar leaked temp dirs: ${leaked.join(', ')}`);
    });
  });

  describe('429 Rate-Limit Retry & Graceful Evaluation Fallback', () => {
    test('computeRateLimitDelayMs and withLlmRateLimitRetry enforce bounded 2-retry backoff and timeout budget', async () => {
      assert.equal(computeRateLimitDelayMs(0, () => 0.5), 1500);
      assert.equal(computeRateLimitDelayMs(1, () => 0.5), 3500);

      // 1) Recovers on 3rd attempt after 2 transient 429s
      const sleeps = [];
      let clock = 1000;
      let calls = 0;
      const recovered = await withLlmRateLimitRetry(
        async () => {
          calls += 1;
          if (calls <= 2) {
            throw new ApiError(429, 'UPSTREAM_RATE_LIMITED', 'Rate limited', { retryable: true });
          }
          return 'ok-after-retries';
        },
        {
          timeoutMs: 20_000,
          maxRetries: 2,
          randomFn: () => 0.5,
          nowFn: () => clock,
          sleepFn: async (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
        },
      );
      assert.equal(recovered, 'ok-after-retries');
      assert.equal(calls, 3);
      assert.deepEqual(sleeps, [1500, 3500]);

      // 2) Aborts retry immediately when remaining timeoutMs cannot fit backoff + attempt budget
      let tightCalls = 0;
      const tightSleeps = [];
      await assert.rejects(
        () =>
          withLlmRateLimitRetry(
            async () => {
              tightCalls += 1;
              throw new ApiError(429, 'UPSTREAM_RATE_LIMITED', 'Rate limited', { retryable: true });
            },
            {
              timeoutMs: 1800,
              maxRetries: 2,
              randomFn: () => 0.5,
              nowFn: () => 5000,
              sleepFn: async (ms) => {
                tightSleeps.push(ms);
              },
            },
          ),
        (err) => err instanceof ApiError && err.status === 429 && err.code === 'UPSTREAM_RATE_LIMITED',
      );
      assert.equal(tightCalls, 1, 'Should not sleep/retry when remaining budget is < delay + 500ms');
      assert.equal(tightSleeps.length, 0);

      // 3) Gemini fallback tagger produces clean plain-text note and heuristic-rate-limit-fallback provider
      const tagged = applyRateLimitEvaluationFallback(
        {
          score: 4.1,
          verdictLead: 'Apply — Heuristic score 4.1/5.0 with 80% keyword coverage and High Confidence legitimacy.',
          tokenUsage: { provider: 'heuristic', model: 'heuristic-prescore', total_tokens: 0 },
        },
        'gemini',
      );
      assert.equal(tagged.tokenUsage.provider, 'heuristic-rate-limit-fallback');
      assert.ok(tagged.verdictLead.includes('[Fast heuristic fallback — Gemini rate-limited]'));
      assert.equal(tagged.verdictLead.includes('**'), false);
    });

    test('evaluate falls back deterministically on persistent 429 while tailor preserves explicit 429', async () => {
      let mockHits = 0;
      const mockLlmServer = createServer((_req, res) => {
        mockHits += 1;
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Quota exceeded' } }));
      });
      await new Promise((resolvePromise) => mockLlmServer.listen(0, '127.0.0.1', resolvePromise));
      const { port } = mockLlmServer.address();
      const mockBaseUrl = `http://127.0.0.1:${port}/v1`;

      try {
        // Use a tight 1500ms timeout on HTTP route tests so 429 triggers immediate budget-aware fallback/error without 5s test delay,
        // then test full 2-retry HTTP round-trip on evaluate with a 10s budget.
        mockHits = 0;
        const evalResp = await fetch(`${BASE_URL}/internal/jobs/evaluate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Api-Key': TEST_API_KEY,
            'X-Request-Id': 'test-eval-429-fallback',
          },
          body: JSON.stringify({
            job: {
              role_hint: 'Senior Backend Engineer',
              company_hint: 'FinTech Corp',
              jd_text: 'Looking for Senior Backend Engineer skilled in Node.js, TypeScript, AWS, Docker, PostgreSQL.',
            },
            candidate: {
              cv_markdown: AARAV_CV_MARKDOWN,
            },
            llm_config: {
              provider: 'openai_compatible',
              base_url: mockBaseUrl,
              api_key: 'mock-test-key',
              model: 'mock-model',
            },
            options: {
              timeout_ms: 15_000,
            },
          }),
        });

        assert.equal(evalResp.status, 200, 'Evaluate must gracefully fall back to 200 OK on persistent 429');
        assert.equal(mockHits, 3, 'callLlmText should attempt 1 initial + 2 retries on 429');
        const evalBody = await evalResp.json();
        assert.equal(evalBody.status, 'evaluated');
        assert.equal(evalBody.token_usage?.provider, 'heuristic-rate-limit-fallback');
        assert.ok(
          evalBody.verdict_lead.includes('[Fast heuristic fallback'),
          `Expected fallback note in verdict_lead, got: ${evalBody.verdict_lead}`,
        );

        // /internal/resumes/tailor in tailor_and_render mode keeps 429 explicit
        mockHits = 0;
        const tailorResp = await fetch(`${BASE_URL}/internal/resumes/tailor`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Api-Key': TEST_API_KEY,
            'X-Request-Id': 'test-tailor-429-explicit',
          },
          body: JSON.stringify({
            mode: 'tailor_and_render',
            job: {
              target_company: 'FinTech Corp',
              target_role: 'Senior Backend Engineer',
              jd_text: 'Senior Backend Engineer with Node.js and PostgreSQL.',
            },
            candidate: {
              cv_markdown: AARAV_CV_MARKDOWN,
            },
            llm_config: {
              provider: 'openai_compatible',
              base_url: mockBaseUrl,
              api_key: 'mock-test-key',
              model: 'mock-model',
            },
          }),
        });

        assert.equal(tailorResp.status, 429, 'Tailor must keep 429 explicit when LLM synthesis is rate-limited');
        assert.equal(mockHits, 3, 'Tailor should also benefit from 2 retries before returning 429');
        const tailorBody = await tailorResp.json();
        assert.equal(tailorBody.error?.code, 'UPSTREAM_RATE_LIMITED');
        assert.equal(tailorBody.error?.retryable, true);
      } finally {
        await new Promise((resolvePromise) => mockLlmServer.close(resolvePromise));
      }
    });
  });

  describe('Ephemeral Workspace Cleanup', () => {
    test('no new temp directories remain after requests', async () => {
      const afterTempDirs = await getTempDirs();
      const newDirs = afterTempDirs.filter((dir) => !beforeTempDirs.includes(dir));
      assert.equal(newDirs.length, 0, `Leftover temp dirs found: ${newDirs.join(', ')}`);
    });
  });
});