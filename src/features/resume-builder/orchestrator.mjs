/**
 * src/features/resume-builder/orchestrator.mjs — Stateless request orchestrator
 * for `POST /internal/resumes/tailor` with mandatory anti-fabrication verification.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import { ApiError } from '../../api/errors.mjs';
import {
  buildSafeChildEnv,
  CODE_ROOT,
  config,
  redactSecrets,
  resolveTimeoutMs,
} from '../../shared/config.mjs';
import { estimateCost } from '../../shared/monitoring/token-tracker.mjs';
import { redactCandidatePII, restoreCandidatePII } from '../../shared/security/privacy-filter.mjs';
import { isPlainObject, runNodeScript } from '../../shared/utils/runtime-helpers.mjs';
import { withTempWorkspace } from '../../shared/workspace.mjs';
import {
  assertValidLlmConfig,
  callLlmText,
  resolveEffectiveLlmConfig,
} from '../job-evaluation/llm/llm-client.mjs';
import { validatePayload } from './composer/cv-payload-schema.mjs';
import { pageFormatForCountry } from './composer/page-format.mjs';
import {
  validateCvSectionOrder,
  validateLockedSections,
  warnLongPortalFields,
} from './renderer/generate-pdf.mjs';
import { validateCvExperienceOrder } from './verifier/cv-experience-order.mjs';
import { candidateOwnWords, voiceIssues } from './verifier/cv-voice.mjs';
import { verifyFacts } from './verifier/verify-cv-facts.mjs';
import { verifyStructure } from './verifier/verify-cv-structure.mjs';

export const TEMPLATE_FILES = Object.freeze({
  default: join(CODE_ROOT, 'assets', 'templates', 'cv-template.html'),
  ats: join(CODE_ROOT, 'assets', 'templates', 'ats', 'cv-template.ats.html'),
  compact: join(CODE_ROOT, 'assets', 'templates', 'cv-template.compact.html'),
  executive: join(CODE_ROOT, 'assets', 'templates', 'cv-template.executive.html'),
  jake: join(CODE_ROOT, 'assets', 'templates', 'cv-template.jake.html'),
  leadership: join(CODE_ROOT, 'assets', 'templates', 'cv-template.leadership.html'),
  modern: join(CODE_ROOT, 'assets', 'templates', 'cv-template.modern.html'),
  'zh-minimal': join(CODE_ROOT, 'assets', 'templates', 'cv-template.zh-minimal.html'),
});

const ALLOWED_TEMPLATES = Object.keys(TEMPLATE_FILES);
const ALLOWED_FORMATS = ['letter', 'a4', 'auto'];

/**
 * Deterministically convert `cv.md` + `profile` into a schema-valid CV JSON
 * payload for offline `tailor_and_render` without inventing a single fact.
 */
export function parseCvMarkdownToPayload(cvMarkdown, profile) {
  const lines = String(cvMarkdown || '').split(/\r?\n/);
  const candProfile = profile?.candidate || {};
  let name = candProfile.full_name || '';
  let currentSection = '';
  const experience = [];
  const education = [];
  const skills = [];
  const summaryLines = [];
  let currentJob = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#\s+/.test(line) && !name) {
      name = line.replace(/^#\s+/, '').trim();
      continue;
    }
    if (/^##\s+/.test(line)) {
      currentSection = line.replace(/^##\s+/, '').trim().toLowerCase();
      currentJob = null;
      continue;
    }
    if (currentSection.includes('experience') || currentSection.includes('employment') || currentSection.includes('work history')) {
      if (/^###\s+/.test(line)) {
        const heading = line.replace(/^###\s+/, '').trim();
        const parts = heading.split(/\s*(?:\u2014|\u2013|--|\s-\s)\s*/);
        currentJob = {
          company: (parts[0] || heading).trim(),
          role: 'Contributor',
          location: parts.slice(1).join(' - ').trim() || undefined,
          period: undefined,
          bullets: [],
        };
        experience.push(currentJob);
      } else if (currentJob && /^\*\*[^*]+\*\*/.test(line) && currentJob.role === 'Contributor') {
        const m = /^\*\*([^*]+)\*\*(?:\s*[·|—–-]\s*(.+))?$/.exec(line);
        if (m) {
          currentJob.role = m[1].trim();
          if (m[2]) currentJob.period = m[2].trim();
        }
      } else if (currentJob && /^[-*]\s+/.test(line)) {
        currentJob.bullets.push(line.replace(/^[-*]\s+/, '').trim());
      } else if (currentJob && !currentJob.period && /\b(?:19|20)\d{2}\b/.test(line)) {
        currentJob.period = line;
      }
      continue;
    }
    if (currentSection.includes('education')) {
      const cleaned = line.replace(/^[-*#]+\s+/, '').trim();
      const yearMatch = cleaned.match(/\b((?:19|20)\d{2})\b/);
      education.push({
        title: cleaned.replace(/\s*\(?(?:19|20)\d{2}\)?\s*$/, '').trim() || cleaned,
        ...(yearMatch ? { year: yearMatch[1] } : {}),
      });
      continue;
    }
    if (currentSection.includes('skill')) {
      const cleaned = line.replace(/^[-*]\s+/, '').trim();
      const colonIdx = cleaned.indexOf(':');
      if (colonIdx > 0) {
        const category = cleaned.slice(0, colonIdx).replace(/\*\*/g, '').trim();
        const items = cleaned.slice(colonIdx + 1).split(/[,;|]/).map((s) => s.trim()).filter(Boolean);
        if (items.length > 0) skills.push({ category, items });
      } else {
        const items = cleaned.split(/[,;|]/).map((s) => s.trim()).filter(Boolean);
        if (items.length > 0) skills.push({ items });
      }
      continue;
    }
    if (currentSection.includes('summary') || currentSection.includes('profile')) {
      summaryLines.push(line);
    }
  }

  return {
    candidate: {
      name: name || 'Candidate',
      title: experience[0]?.role || profile?.target_roles?.primary?.[0] || 'Professional',
      ...(candProfile.email ? { email: candProfile.email } : {}),
      ...(candProfile.phone ? { phone: candProfile.phone } : {}),
      ...(candProfile.location ? { location: candProfile.location } : {}),
      ...(candProfile.linkedin ? { linkedin: candProfile.linkedin } : {}),
      ...(candProfile.github ? { github: candProfile.github } : {}),
      ...(candProfile.portfolio_url ? { portfolio: candProfile.portfolio_url } : {}),
    },
    ...(summaryLines.length ? { summary: summaryLines.join(' ') } : {}),
    ...(experience.length ? { experience } : {}),
    ...(education.length ? { education } : {}),
    ...(skills.length ? { skills } : {}),
  };
}

function extractJsonObject(text) {
  const raw = String(text || '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced ? fenced[1].trim() : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

function parseAtsNormalizationFromLogs(logs) {
  const match = /ATS normalization:\s*(\d+)\s*replacements?\s*\(([^)]+)\)/i.exec(String(logs || ''));
  if (!match) return { total_replacements: 0, replacements_by_type: {} };
  const total = Number(match[1]) || 0;
  const byType = {};
  for (const part of match[2].split(',')) {
    const [k, v] = part.split('=').map((s) => s.trim());
    if (k && Number.isFinite(Number(v))) byType[k] = Number(v);
  }
  return { total_replacements: total, replacements_by_type: byType };
}

function parsePageCountFromLogs(logs) {
  const match = /Pages:\s*(\d+)/i.exec(String(logs || ''));
  return match ? Number(match[1]) : null;
}

function mapFactCheckToContract(raw) {
  return {
    verdict: raw.verdict,
    invented: raw.invented || [],
    unsupported_facts: (raw.unsupportedFacts || []).map((f) => ({
      kind: f.kind || 'fact',
      value: f.value || '',
      line: f.line ?? null,
      source_line: f.sourceLine ?? null,
    })),
    advisory_facts: (raw.advisoryFacts || []).map((f) => ({
      kind: f.kind || 'advisory',
      value: f.value || '',
      line: f.line ?? null,
      source_line: f.sourceLine ?? null,
    })),
    forbidden: raw.forbidden || [],
    warnings: raw.warnings || [],
    coverage: raw.coverage ?? null,
    evidence: (raw.evidence || []).map((e) => ({
      kind: e.kind || 'metric',
      value: e.value || '',
      source: e.source || 'cv.md',
      line: e.line ?? null,
      text: e.text || '',
    })),
  };
}

/**
 * Execute `POST /internal/resumes/tailor`.
 *
 * Non-negotiable: `verify-cv-facts.mjs` is ALWAYS enforced and NEVER bypassed.
 */
export async function runResumeTailor(payload, { requestId }) {
  const startedAt = Date.now();
  if (!isPlainObject(payload)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Request body must be a JSON object.');
  }

  const renderOpts = isPlainObject(payload.render_options) ? payload.render_options : {};

  // Hard guardrail: skip_fact_check does NOT exist and MUST be rejected.
  if ('skip_fact_check' in payload || 'skip_fact_check' in renderOpts) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'skip_fact_check is not permitted; mandatory anti-fabrication fact verification cannot be bypassed.',
    );
  }

  const mode = payload.mode;
  if (mode !== 'tailor_and_render' && mode !== 'render_payload') {
    throw new ApiError(400, 'VALIDATION_ERROR', 'mode must be "tailor_and_render" or "render_payload".');
  }

  const candidate = isPlainObject(payload.candidate) ? payload.candidate : null;
  if (!candidate || typeof candidate.cv_markdown !== 'string' || !candidate.cv_markdown.trim()) {
    throw new ApiError(400, 'MISSING_SOURCE_CV', 'candidate.cv_markdown is required and must be a non-empty string.');
  }

  if (mode === 'render_payload' && !isPlainObject(payload.tailored_payload)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'tailored_payload object is required when mode is "render_payload".');
  }
  if (mode === 'tailor_and_render' && (!isPlainObject(payload.job) || typeof payload.job.jd_text !== 'string' || !payload.job.jd_text.trim())) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'job.jd_text is required when mode is "tailor_and_render".');
  }

  const validatedLlm = assertValidLlmConfig(payload.llm_config);

  const templateName = renderOpts.template || 'default';
  if (!ALLOWED_TEMPLATES.includes(templateName)) {
    throw new ApiError(400, 'VALIDATION_ERROR', `render_options.template must be one of: ${ALLOWED_TEMPLATES.join(', ')}.`);
  }

  const formatOpt = renderOpts.format || 'auto';
  if (!ALLOWED_FORMATS.includes(formatOpt)) {
    throw new ApiError(400, 'VALIDATION_ERROR', `render_options.format must be one of: ${ALLOWED_FORMATS.join(', ')}.`);
  }

  const maxPages = renderOpts.max_pages ?? candidate.profile?.cv?.max_pages ?? 2;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 5) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'render_options.max_pages must be an integer between 1 and 5.');
  }

  const strictPages = renderOpts.strict_pages ?? candidate.profile?.cv?.strict_pages ?? true;
  const strictFactCheck = renderOpts.strict_fact_check === true;
  const allowReorder = renderOpts.allow_reorder === true;
  const allowNonchronological = renderOpts.allow_nonchronological === true;
  const includeHtml = renderOpts.include_html === true;
  const country = typeof renderOpts.country === 'string' && renderOpts.country.trim() ? renderOpts.country.trim().toUpperCase() : null;
  const resolvedFormat = formatOpt === 'auto'
    ? (country ? pageFormatForCountry(country) : 'letter')
    : formatOpt;

  const timeoutMs = resolveTimeoutMs(
    renderOpts.timeout_ms,
    mode === 'render_payload' ? config.timeouts.tailorRenderDefaultMs : config.timeouts.tailorLlmDefaultMs,
    config.timeouts.tailorMaxMs,
  );

  return withTempWorkspace(
    {
      cv_markdown: candidate.cv_markdown,
      article_digest_markdown: candidate.article_digest_markdown,
      profile: candidate.profile,
      cv_facts_config: candidate.cv_facts_config,
      voice_dna_markdown: candidate.voice_dna_markdown,
    },
    async (tempDir, paths) => {
      let tailoredPayload = payload.tailored_payload;
      let tokenUsage = {
        prompt_tokens: 0,
        completion_tokens: 0,
        cached_tokens: 0,
        total_tokens: 0,
        estimated_cost_usd: 0,
        model: null,
        provider: null,
      };

      if (mode === 'tailor_and_render') {
        const effectiveLlm = resolveEffectiveLlmConfig(validatedLlm);
        if (effectiveLlm) {
          const profileYamlText = candidate.profile ? yaml.dump(candidate.profile) : '';
          const cvForLlm = effectiveLlm.redact_pii
            ? redactCandidatePII(candidate.cv_markdown, profileYamlText)
            : candidate.cv_markdown;

          const systemPrompt = [
            'You are the HireLoop Career Engine ATS CV tailor.',
            'Output ONLY a single valid JSON object matching the HTML CV payload schema:',
            '{ candidate: { name, title, email?, phone?, location?, linkedin?, github?, portfolio? }, summary?, competencies?: string[], experience: [{ company, role, location?, period?, bullets: string[] }], projects?: [{ name, description?, bullets?, tech?, url? }], education?: [{ title, org?, location?, year?, description? }], certifications?: [{ title, org?, year? }], awards?: [{ title, org?, year? }], skills?: [{ category?, items: string[] }] }.',
            'STRICT ANTI-FABRICATION RULES: NEVER invent any number, percentage, currency amount, date, graduation year, employer, title, or tool absent from the source CV. Preserve chronological order and company descriptors verbatim. Do not use banned clichés (synergy, spearheaded, leveraged, passionate about, proven track record, cutting-edge).',
          ].join('\n\n');

          const userPrompt = [
            `TARGET COMPANY: ${payload.job.target_company || 'Target Company'}`,
            `TARGET ROLE: ${payload.job.target_role || 'Target Role'}`,
            `JOB DESCRIPTION:\n${payload.job.jd_text}`,
            payload.job.evaluation_report_markdown ? `EVALUATION NOTES:\n${payload.job.evaluation_report_markdown}` : '',
            `SOURCE CV (GROUND TRUTH — DO NOT FABRICATE):\n${cvForLlm}`,
          ].filter(Boolean).join('\n\n');

          const { text, usage } = await callLlmText({
            llmConfig: effectiveLlm,
            systemPrompt,
            userPrompt,
            timeoutMs: Math.max(10_000, timeoutMs - 15_000),
            maxOutputTokens: 4096,
          });

          const restoredText = effectiveLlm.redact_pii ? restoreCandidatePII(text, profileYamlText) : text;
          const parsed = extractJsonObject(restoredText);
          if (!parsed) {
            throw new ApiError(502, 'UPSTREAM_LLM_ERROR', 'LLM did not return a valid CV JSON payload.');
          }
          tailoredPayload = parsed;
          const cost = estimateCost(effectiveLlm.model, usage);
          tokenUsage = {
            ...usage,
            estimated_cost_usd: Number.isFinite(cost) ? Number(cost.toFixed(6)) : 0,
            model: effectiveLlm.model,
            provider: effectiveLlm.provider,
          };
        } else {
          tailoredPayload = parseCvMarkdownToPayload(candidate.cv_markdown, candidate.profile);
        }
      }

      // 1. Schema validation (cv-payload-schema.mjs)
      const schemaCheck = validatePayload(tailoredPayload, 'html');
      if (schemaCheck.errors.length > 0) {
        throw new ApiError(422, 'INVALID_CV_PAYLOAD', `CV payload failed schema validation: ${schemaCheck.errors[0]}`, {
          details: { errors: schemaCheck.errors, warnings: schemaCheck.warnings },
        });
      }

      // 2. Structural verification (verify-cv-structure.mjs)
      const structRes = verifyStructure(tailoredPayload, candidate.cv_markdown);
      const structureCheck = {
        verdict: structRes.verdict,
        order_violations: structRes.orderViolations || [],
        descriptor_violations: structRes.descriptorViolations || [],
      };

      // 3. Deterministic HTML generation (build-cv-html.mjs in isolated child process)
      const payloadJsonPath = join(tempDir, 'payload.json');
      const htmlOutputPath = join(paths.outputDir, 'cv.html');
      const pdfOutputPath = join(paths.outputDir, 'cv.pdf');
      await writeFile(payloadJsonPath, JSON.stringify(tailoredPayload, null, 2), 'utf-8');

      const childEnv = buildSafeChildEnv(tempDir);
      const templatePath = TEMPLATE_FILES[templateName];
      const buildScriptPath = join(CODE_ROOT, 'src', 'features', 'resume-builder', 'composer', 'build-cv-html.mjs');
      const buildRes = await runNodeScript(
        buildScriptPath,
        [payloadJsonPath, htmlOutputPath, templatePath],
        { env: childEnv, timeoutMs: Math.min(timeoutMs, 15_000) },
      );
      if (buildRes.exitCode !== 0 || !existsSync(htmlOutputPath)) {
        const msg = redactSecrets((buildRes.stderr || buildRes.stdout || 'HTML builder failed').trim().slice(0, 400));
        throw new ApiError(422, 'INVALID_CV_PAYLOAD', `build-cv-html.mjs failed: ${msg}`);
      }

      const renderedHtml = await readFile(htmlOutputPath, 'utf-8');

      // 4. Section order, reverse-chronology, locked sections, and voice check
      try {
        validateCvSectionOrder(renderedHtml, candidate.cv_markdown, { allowReorder });
      } catch (err) {
        throw new ApiError(422, 'SECTION_ORDER_VIOLATION', err.message);
      }

      try {
        validateCvExperienceOrder(renderedHtml, { allowNonChronological: allowNonchronological });
      } catch (err) {
        throw new ApiError(422, 'EXPERIENCE_ORDER_VIOLATION', err.message);
      }

      const lockedSections = Array.isArray(candidate.profile?.cv?.locked_sections)
        ? candidate.profile.cv.locked_sections
        : [];
      if (lockedSections.length > 0) {
        try {
          validateLockedSections(renderedHtml, candidate.cv_markdown, lockedSections);
        } catch (err) {
          throw new ApiError(422, 'LOCKED_SECTION_MODIFIED', err.message);
        }
      }

      const combinedVoiceSource = [
        candidate.cv_markdown,
        candidate.article_digest_markdown || '',
        candidateOwnWords(tempDir),
      ].filter(Boolean).join('\n\n');
      const voiceFindings = voiceIssues(renderedHtml, combinedVoiceSource);
      const bannedPhrases = voiceFindings
        .filter((f) => f.kind === 'banned-phrase')
        .map((f) => f.value);
      if (bannedPhrases.length > 0) {
        throw new ApiError(422, 'VOICE_CHECK_BLOCKED', `Tailored CV contains banned AI-tell phrasing: ${bannedPhrases.join(', ')}.`, {
          details: { banned_phrases: bannedPhrases },
        });
      }

      // 5. MANDATORY anti-fabrication fact verification (verify-cv-facts.mjs) — NEVER bypassed!
      const sourcePaths = [paths.cvPath, ...(paths.articleDigestPath ? [paths.articleDigestPath] : [])];
      const factConfigPath = paths.cvFactsConfigPath || join(paths.configDir, 'cv-facts.json');
      const rawFacts = verifyFacts(renderedHtml, {
        sourcePaths,
        configPath: factConfigPath,
        cwd: tempDir,
        evidence: true,
      });
      const factCheck = mapFactCheckToContract(rawFacts);

      if (factCheck.verdict === 'block' || (strictFactCheck && factCheck.verdict === 'warn')) {
        throw new ApiError(
          422,
          'FACT_CHECK_BLOCKED',
          'Tailored CV contains unverified claims absent from cv.md/article-digest.md. PDF generation blocked.',
          {
            details: {
              verdict: factCheck.verdict,
              invented: factCheck.invented,
              unsupported_facts: factCheck.unsupported_facts,
              forbidden: factCheck.forbidden,
              advisory_facts: factCheck.advisory_facts,
              warnings: factCheck.warnings,
              coverage: factCheck.coverage,
              tailored_payload: tailoredPayload,
            },
          },
        );
      }

      const portalFieldWarnings = warnLongPortalFields(renderedHtml, pdfOutputPath);

      // 6. Sandboxed headless Chromium PDF rendering via generate-pdf.mjs (NEVER passes --skip-fact-check!)
      const pdfArgs = [
        htmlOutputPath,
        pdfOutputPath,
        `--format=${resolvedFormat}`,
        `--max-pages=${maxPages}`,
        '--kind=cv',
      ];
      if (country) pdfArgs.push(`--country=${country}`);
      if (strictPages) pdfArgs.push('--strict-pages');
      if (strictFactCheck) pdfArgs.push('--strict-fact-check');
      if (allowReorder) pdfArgs.push('--allow-reorder');
      if (allowNonchronological) pdfArgs.push('--allow-nonchronological');

      const generatePdfScriptPath = join(CODE_ROOT, 'src', 'features', 'resume-builder', 'renderer', 'generate-pdf.mjs');
      const pdfRes = await runNodeScript(generatePdfScriptPath, pdfArgs, {
        env: childEnv,
        timeoutMs,
      });

      const combinedLogs = `${pdfRes.stdout}\n${pdfRes.stderr}`;
      if (pdfRes.exitCode !== 0) {
        if (/page budget|exceeded|overflow/i.test(combinedLogs)) {
          const actualMatch = /(\d+)\s*pages?\b/i.exec(combinedLogs);
          const actualPages = actualMatch ? Number(actualMatch[1]) : maxPages + 1;
          throw new ApiError(
            422,
            'PAGE_BUDGET_EXCEEDED',
            `Rendered CV exceeded the page budget (${actualPages} pages > max_pages ${maxPages}).`,
            {
              details: {
                actual_pages: actualPages,
                max_pages: maxPages,
                format_used: resolvedFormat,
              },
            },
          );
        }
        if (/fact|invented|unsupported|blocked/i.test(combinedLogs)) {
          throw new ApiError(
            422,
            'FACT_CHECK_BLOCKED',
            'Tailored CV failed mandatory anti-fabrication verification during PDF rendering.',
            {
              details: {
                verdict: 'block',
                invented: factCheck.invented,
                unsupported_facts: factCheck.unsupported_facts,
                forbidden: factCheck.forbidden,
                advisory_facts: factCheck.advisory_facts,
                warnings: factCheck.warnings,
                coverage: factCheck.coverage,
                tailored_payload: tailoredPayload,
              },
            },
          );
        }
        if (/chromium|playwright|browser|executable/i.test(combinedLogs)) {
          throw new ApiError(503, 'CHROMIUM_UNAVAILABLE', redactSecrets(combinedLogs.trim().slice(0, 300)), {
            retryable: true,
          });
        }
        throw new ApiError(500, 'INTERNAL_ERROR', `PDF rendering failed: ${redactSecrets(combinedLogs.trim().slice(0, 300))}`);
      }

      if (!existsSync(pdfOutputPath)) {
        // Non-strict overflow wrote a draft file instead of outputPath
        const actualPages = parsePageCountFromLogs(combinedLogs) || maxPages + 1;
        throw new ApiError(
          422,
          'PAGE_BUDGET_EXCEEDED',
          `Rendered CV exceeded the page budget (${actualPages} pages > max_pages ${maxPages}).`,
          {
            details: {
              actual_pages: actualPages,
              max_pages: maxPages,
              format_used: resolvedFormat,
            },
          },
        );
      }

      const pdfBuffer = await readFile(pdfOutputPath);
      const pdfSha256 = createHash('sha256').update(pdfBuffer).digest('hex');
      const pageCount = parsePageCountFromLogs(combinedLogs) || 1;
      const atsNormalization = parseAtsNormalizationFromLogs(combinedLogs);

      return {
        request_id: requestId,
        pdf_base64: pdfBuffer.toString('base64'),
        pdf_sha256: pdfSha256,
        pdf_size_bytes: pdfBuffer.length,
        page_count: pageCount,
        format_used: resolvedFormat,
        template_used: templateName,
        tailored_payload: tailoredPayload,
        tailored_html: includeHtml ? renderedHtml : null,
        fact_check: factCheck,
        structure_check: structureCheck,
        ats_normalization: atsNormalization,
        portal_field_warnings: portalFieldWarnings,
        token_usage: tokenUsage,
        duration_ms: Date.now() - startedAt,
      };
    },
  );
}
