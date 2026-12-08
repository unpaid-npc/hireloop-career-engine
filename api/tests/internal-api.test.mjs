import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { readdir } from 'node:fs/promises';
import { isGeminiConfigured } from '../config.mjs';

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

  serverProcess = spawn('node', ['api/server.mjs'], {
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

  describe('isGeminiConfigured()', () => {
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

  describe('Ephemeral Workspace Cleanup', () => {
    test('no new temp directories remain after requests', async () => {
      const afterTempDirs = await getTempDirs();
      const newDirs = afterTempDirs.filter((dir) => !beforeTempDirs.includes(dir));
      assert.equal(newDirs.length, 0, `Leftover temp dirs found: ${newDirs.join(', ')}`);
    });
  });
});