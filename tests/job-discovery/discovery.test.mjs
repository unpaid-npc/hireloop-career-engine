import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectReposts,
  parseScanHistory,
} from '../../src/features/job-discovery/deduplication/detect-reposts.mjs';
import {
  DEFAULT_ADAPTERS_DIR,
  loadProviders,
  resolveProvider,
} from '../../src/features/job-discovery/providers/shared/_registry.mjs';
import {
  companySimilarity,
  normalizeCompanyName,
} from '../../src/features/job-discovery/scanner/company-normalizer.mjs';
import { formatScanHistoryTsv } from '../../src/shared/workspace.mjs';

describe('Job Discovery Feature Suite', () => {
  test('providers/shared/_registry.mjs loads all adapter modules from ../adapters cleanly', async () => {
    const providers = await loadProviders();
    assert.ok(DEFAULT_ADAPTERS_DIR.replace(/\\/g, '/').endsWith('src/features/job-discovery/providers/adapters'));
    assert.ok(providers instanceof Map);
    assert.equal(providers.size, 160, `Expected all 160 provider adapters to load cleanly, got ${providers.size}`);

    for (const expectedId of ['ashby', 'greenhouse', 'lever', 'workday', 'local-parser']) {
      assert.equal(providers.has(expectedId), true, `Expected provider "${expectedId}" to be registered`);
    }

    const resolved = resolveProvider({ name: 'Acme', provider: 'greenhouse' }, providers);
    assert.equal(resolved?.provider?.id, 'greenhouse');
  });

  test('company-normalizer strips corporate suffixes and computes token similarity', () => {
    assert.equal(normalizeCompanyName('Razorpay Software Pvt. Ltd.'), 'razorpay software');
    assert.equal(normalizeCompanyName('Acme Technologies, Inc.'), 'acme');
    assert.equal(companySimilarity('razorpay payments', 'razorpay payments'), 1);
    assert.ok(companySimilarity('razorpay', 'razorpay fintech') > 0.5);
  });

  test('detect-reposts clusters repeated postings across distinct URLs within window', () => {
    const tsv = formatScanHistoryTsv([
      {
        url: 'https://boards.greenhouse.io/fintech/jobs/1001',
        first_seen: '2026-11-01',
        portal: 'greenhouse',
        title: 'Senior Backend Engineer',
        company: 'FinTech Corp Pvt. Ltd.',
        status: 'added',
      },
      {
        url: 'https://boards.greenhouse.io/fintech/jobs/1045',
        first_seen: '2026-11-18',
        portal: 'greenhouse',
        title: 'Senior Backend Engineer',
        company: 'FinTech Corp',
        status: 'added',
      },
      {
        url: 'https://boards.greenhouse.io/otherco/jobs/2001',
        first_seen: '2026-11-20',
        portal: 'greenhouse',
        title: 'Staff Data Engineer',
        company: 'OtherCo',
        status: 'added',
      },
    ]);

    const parsedRows = parseScanHistory(tsv);
    assert.equal(parsedRows.length, 3);

    const clusters = detectReposts(parsedRows, 90, 1, new Set());
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].repostCount, 2);
    assert.equal(clusters[0].daysSpan, 17);
    assert.equal(clusters[0].appearances.length, 2);
  });
});
