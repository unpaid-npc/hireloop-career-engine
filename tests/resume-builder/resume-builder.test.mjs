import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyFacts } from '../../src/features/resume-builder/verifier/verify-cv-facts.mjs';
import { verifyStructure } from '../../src/features/resume-builder/verifier/verify-cv-structure.mjs';

const SOURCE_CV_MD = `# Aarav Sharma

## Work Experience

### FinTech Corp — Bengaluru, India · Series C payments platform
**Senior Software Engineer** · Jan 2023 – Present
- Led development of microservices serving 40% of daily transactions.
- Implemented real-time fraud detection reducing losses by 15%.

### CloudStack Systems — Pune, India · B2B SaaS infrastructure
**Software Engineer** · Jun 2020 – Dec 2022
- Built event-driven ingestion pipelines processing 120 requests per second.

## Education
- B.Tech Computer Science, NIT Surathkal (2020)
`;

describe('Resume Builder Feature Suite', () => {
  test('verify-cv-facts passes grounded claims and blocks fabricated metrics', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'hl-rb-test-'));
    try {
      const cvPath = join(tempDir, 'cv.md');
      const cfgPath = join(tempDir, 'cv-facts.json');
      await writeFile(cvPath, SOURCE_CV_MD, 'utf-8');
      await writeFile(
        cfgPath,
        JSON.stringify({ allow_metrics: [], allow_facts: [], allow_swaps: [], forbidden_phrases: [], warn_phrases: [] }),
        'utf-8',
      );

      const grounded = verifyFacts(
        '<ul><li>Led development of microservices serving 40% of daily transactions.</li><li>Reduced losses by 15%.</li></ul>',
        { sourcePaths: [cvPath], configPath: cfgPath, cwd: tempDir },
      );
      assert.equal(grounded.verdict, 'pass');
      assert.deepEqual(grounded.invented, []);

      const fabricated = verifyFacts(
        '<ul><li>Scaled payment gateway to 50k users and cut cloud spend by 85%.</li></ul>',
        { sourcePaths: [cvPath], configPath: cfgPath, cwd: tempDir },
      );
      assert.equal(fabricated.verdict, 'block');
      assert.ok(fabricated.invented.length > 0, 'Expected fabricated metrics (50k users / 85%) to be flagged');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('verify-cv-structure passes preserved order/descriptors and warns on swapped order or dropped descriptors', () => {
    const validStructure = verifyStructure(
      {
        experience: [
          { company: 'FinTech Corp', location: 'Bengaluru, India · Series C payments platform' },
          { company: 'CloudStack Systems', location: 'Pune, India · B2B SaaS infrastructure' },
        ],
      },
      SOURCE_CV_MD,
    );
    assert.equal(validStructure.verdict, 'pass');
    assert.deepEqual(validStructure.orderViolations, []);
    assert.deepEqual(validStructure.descriptorViolations, []);

    const regressedStructure = verifyStructure(
      {
        experience: [
          { company: 'CloudStack Systems', location: 'Pune, India' },
          { company: 'FinTech Corp', location: 'Bengaluru, India · Series C payments platform' },
        ],
      },
      SOURCE_CV_MD,
    );
    assert.equal(regressedStructure.verdict, 'warn');
    assert.equal(regressedStructure.orderViolations.length, 1);
    assert.equal(regressedStructure.descriptorViolations.length, 1);
  });
});
