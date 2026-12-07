import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { emptyConfig } from '../dist/config.js';
import { parseSpecFile } from '../dist/inventory/parse.js';
import { collectFindings } from '../dist/rules/index.js';
import { lineAndColumn } from './support.mjs';

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

function findingsIn(file) {
  const inventory = parseSpecFile(file, emptyConfig());
  return collectFindings(inventory.tests, inventory.skippedDescribes);
}

function titlesFor(findings, ruleId) {
  return findings.filter((finding) => finding.ruleId === ruleId).map((finding) => finding.testTitle).sort();
}

const cases = [
  {
    dir: 'w002',
    ruleId: 'QCV-W002',
    severity: 'error',
    relatedLintRule: 'no-unnecessary-assertions',
    titles: ['inline locator', 'not falsy', 'not null', 'not undefined', 'variable locator'],
    needle: 'expect(button).toBeDefined()',
    evidence: 'expect(button).toBeDefined()',
  },
  {
    dir: 'w003',
    ruleId: 'QCV-W003',
    severity: 'error',
    relatedLintRule: 'missing-playwright-await',
    titles: [
      'alias not awaited',
      'closure call',
      'contain class',
      'fixture locator',
      'match aria snapshot',
      'not awaited',
      'page url',
      'poll',
      'response ok',
      'soft text',
      'to pass',
      'unawaited imported helper',
      'unawaited local helper',
      'unawaited rejects',
      'unawaited resolves',
      'unawaited step block',
    ],
    needle: 'expect(page).toHaveURL',
    evidence: 'expect(page).toHaveURL(\'/inventory.html\')',
  },
  {
    dir: 'w004',
    ruleId: 'QCV-W004',
    severity: 'error',
    titles: ['one to one', 'same source', 'same text different quotes', 'true to true'],
    needle: 'expect(true).toBe(true)',
    evidence: 'expect(true).toBe(true)',
  },
  {
    dir: 'w005',
    ruleId: 'QCV-W005',
    severity: 'warn',
    titles: ['attribute', 'count at least zero', 'inner text variable', 'input value', 'text content'],
    needle: 'expect(text).toBeDefined()',
    evidence: 'expect(text).toBeDefined()',
  },
  {
    dir: 'w006',
    ruleId: 'QCV-W006',
    severity: 'warn',
    titles: ['attached and in viewport', 'presence after the last click', 'visible after click', 'visible after click then goto'],
    needle: 'await expect(page.getByTestId(\'inventory-list\')).toBeVisible()',
    evidence: 'await expect(page.getByTestId(\'inventory-list\')).toBeVisible()',
  },
  {
    dir: 'w007',
    ruleId: 'QCV-W007',
    severity: 'warn',
    relatedLintRule: 'no-conditional-expect',
    titles: ['and', 'catch', 'for each', 'for of', 'if', 'nullish', 'or', 'switch', 'ternary', 'ternary', 'while'],
    needle: 'await expect(page.getByTestId(\'title\')).toHaveText(\'Products\')',
    evidence: 'await expect(page.getByTestId(\'title\')).toHaveText(\'Products\')',
  },
  {
    dir: 'w008',
    ruleId: 'QCV-W008',
    severity: 'error',
    titles: ['empty catch', 'logs and continues', 'rethrows only inside if'],
    needle: 'await expect(page.locator(\'#login-error-banner\')).toBeVisible()',
    evidence: 'await expect(page.locator(\'#login-error-banner\')).toBeVisible()',
  },
  {
    dir: 'w009',
    ruleId: 'QCV-W009',
    severity: 'info',
    titles: [
      'empty skipped suite',
      'fixme',
      'fixme suite > inside fixme',
      'focused',
      'focused suite > inside only',
      'skipped',
      'skipped suite',
    ],
    needle: 'test.skip(\'skipped\'',
    evidence: 'test.skip',
  },
  {
    dir: 'w010',
    ruleId: 'QCV-W010',
    severity: 'info',
    relatedLintRule: 'no-wait-for-timeout',
    titles: ['text then wait', 'wait then end'],
    needle: 'await page.waitForTimeout(1000)',
    evidence: 'page.waitForTimeout(1000)',
    extra: { 'wait then end': ['QCV-W001'] },
  },
];

for (const entry of cases) {
  test(`${entry.ruleId} fires on every bad case and on nothing in the good file`, () => {
    const badFile = path.join(fixtures, entry.dir, 'bad.spec.ts');
    const goodFile = path.join(fixtures, entry.dir, 'good.spec.ts');
    const bad = findingsIn(badFile);
    const good = findingsIn(goodFile);
    assert.deepEqual(titlesFor(bad, entry.ruleId), entry.titles);
    assert.deepEqual(good, []);
    const sample = bad.find((finding) => finding.evidence === entry.evidence);
    assert.ok(sample, bad.map((finding) => finding.evidence).join('\n'));
    assert.equal(sample.ruleId, entry.ruleId);
    assert.equal(sample.check, 'weak-assertion');
    assert.equal(sample.severity, entry.severity);
    assert.equal(sample.file, path.resolve(badFile));
    const expected = lineAndColumn(badFile, entry.needle);
    assert.equal(sample.line, expected.line);
    assert.equal(sample.fixHint.length > 0, true);
    if (entry.relatedLintRule) assert.equal(sample.relatedLintRule, entry.relatedLintRule);
    const extras = entry.extra ?? {};
    for (const finding of bad) {
      if (finding.ruleId === entry.ruleId) continue;
      const allowed = extras[finding.testTitle] ?? [];
      assert.equal(allowed.includes(finding.ruleId), true, `${finding.testTitle} ${finding.ruleId}`);
    }
  });
}

test('QCV-W003 does not flag an assertion returned from the test', () => {
  const findings = findingsIn(path.join(fixtures, 'w003/good.spec.ts'));
  assert.deepEqual(findings, []);
});

test('QCV-W003 message says the async assertion is not awaited', () => {
  const findings = findingsIn(path.join(fixtures, 'w003/bad.spec.ts'));
  assert.equal(findings.every((finding) => finding.message === 'Async assertion is not awaited.'), true);
  const step = findings.find((finding) => finding.testTitle === 'unawaited step block');
  assert.match(step.evidence, /test\.step/);
  const helper = findings.find((finding) => finding.testTitle === 'unawaited imported helper');
  assert.equal(helper.evidence, 'checkTitle(page)');
  const resolves = findings.find((finding) => finding.testTitle === 'unawaited resolves');
  assert.match(resolves.evidence, /\.resolves\.toBe/);
});

test('a const alias of expect counts, and a let alias does not', () => {
  const file = path.join(fixtures, 'w003/alias.spec.ts');
  const findings = findingsIn(file);
  assert.deepEqual(
    findings.map((finding) => `${finding.ruleId} ${finding.testTitle}`).sort(),
    [
      'QCV-W001 let alias is not seen',
      'QCV-W001 let soft alias is not seen',
      'QCV-W001 var soft alias is not seen',
      'QCV-W003 alias not awaited',
    ],
  );
});

test('a const alias of expect.soft is a soft assertion', () => {
  const file = path.join(fixtures, 'w003/alias.spec.ts');
  const inventory = parseSpecFile(file, emptyConfig());
  for (const title of ['file soft alias', 'describe soft alias', 'chained soft alias', 'test soft alias']) {
    const entry = inventory.tests.find((item) => item.title === title);
    assert.ok(entry, title);
    assert.equal(entry.expects.length, 1, title);
    assert.equal(entry.expects[0].soft, true, title);
    assert.equal(entry.expects[0].matcher, 'toBeVisible', title);
  }
});

test('QCV-W003 uses the same fix hint for an assertion and a call', () => {
  const findings = findingsIn(path.join(fixtures, 'w003/bad.spec.ts'));
  const hint = 'Await the assertion, or return its promise from the test.';
  const w003 = findings.filter((finding) => finding.ruleId === 'QCV-W003');
  assert.equal(w003.length > 0, true);
  assert.equal(w003.every((finding) => finding.fixHint === hint), true);
  assert.equal(w003.some((finding) => finding.evidence === 'checkTitle(page)'), true);
  assert.equal(findings.some((finding) => finding.fixHint.includes('Await the call')), false);
});

test('QCV-W009 uses the focused lint rule for test.only and the skipped lint rule for test.skip', () => {
  const findings = findingsIn(path.join(fixtures, 'w009/bad.spec.ts'));
  const focused = findings.find((finding) => finding.testTitle === 'focused');
  const skipped = findings.find((finding) => finding.testTitle === 'skipped suite');
  assert.equal(focused.relatedLintRule, 'no-focused-test');
  assert.equal(focused.evidence, 'test.only');
  assert.equal(skipped.relatedLintRule, 'no-skipped-test');
  assert.equal(skipped.evidence, 'test.describe.skip');
  assert.equal(skipped.message, 'Describe block is skipped.');
  assert.equal(findings.filter((finding) => finding.testTitle === 'skipped suite').length, 1);
  assert.equal(findings.some((finding) => finding.testTitle === 'skipped suite > inside skip'), false);
  assert.equal(findings.some((finding) => finding.testTitle === 'skipped suite > also inside skip'), false);
});

test('a helper imported one level counts as the test assertion', () => {
  const findings = findingsIn(path.join(fixtures, 'helpers-resolve/one-level.spec.ts'));
  assert.deepEqual(findings, []);
});

test('a locator helper imported one level is still a locator for QCV-W002', () => {
  const findings = findingsIn(path.join(fixtures, 'helpers-resolve/locator-one.spec.ts'));
  assert.deepEqual(titlesFor(findings, 'QCV-W002'), ['truthy helper locator']);
  assert.equal(findings.length, 1);
  assert.match(findings[0].evidence, /loginButton\(page\)/);
  assert.match(findings[0].fixHint, /toBeVisible/);
});

test('a second import level is followed and counts as the test assertion', () => {
  const findings = findingsIn(path.join(fixtures, 'helpers-resolve/two-level.spec.ts'));
  assert.deepEqual(findings, []);
});

test('a third import level is followed and counts as the test assertion', () => {
  const findings = findingsIn(path.join(fixtures, 'helpers-resolve/three-level.spec.ts'));
  assert.deepEqual(findings, []);
});

test('a re-export is followed to the helper that contains the assertion', () => {
  const findings = findingsIn(path.join(fixtures, 'helpers-resolve/reexport.spec.ts'));
  assert.deepEqual(findings, []);
});

test('an import cycle is unresolved and is not treated as a missing assertion', () => {
  const findings = findingsIn(path.join(fixtures, 'helpers-resolve/cycle.spec.ts'));
  assert.equal(findings.length > 0, true);
  assert.equal(findings.every((finding) => finding.ruleId === 'QCV-W000'), true);
  assert.equal(titlesFor(findings, 'QCV-W001').length, 0);
});

test('a locator returned through a second import is still a locator for QCV-W002', () => {
  const findings = findingsIn(path.join(fixtures, 'helpers-resolve/locator-two.spec.ts'));
  assert.deepEqual(titlesFor(findings, 'QCV-W002'), ['two level locator']);
  assert.equal(titlesFor(findings, 'QCV-W000').length, 0);
  assert.match(findings[0].evidence, /wrappedTitle\(page\)/);
});

test('a page object class imported one level is resolved', () => {
  const findings = findingsIn(path.join(fixtures, 'helpers-resolve/class-page.spec.ts'));
  assert.deepEqual(
    findings.map((finding) => `${finding.ruleId} ${finding.testTitle}`),
    ['QCV-W002 page object locator is truthy'],
  );
});

test('page object fields and getters keep their locator or page read kind', () => {
  const bad = findingsIn(path.join(fixtures, 'helpers-resolve/field-locators.spec.ts'));
  assert.deepEqual(
    bad.map((finding) => `${finding.ruleId} ${finding.testTitle}`).sort(),
    [
      'QCV-W002 constructor field is truthy',
      'QCV-W002 getter field is truthy',
      'QCV-W002 initializer field is truthy',
      'QCV-W003 constructor field is not awaited',
      'QCV-W005 page read field is truthy',
    ],
  );
  assert.deepEqual(findingsIn(path.join(fixtures, 'helpers-resolve/field-locators-good.spec.ts')), []);
});

test('a helper chain longer than 32 imports is unresolved and does not hang', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qcv-hops-'));
  const spec = path.join(root, 'chain.spec.ts');
  fs.writeFileSync(
    spec,
    `import { test } from '@playwright/test';\nimport { open0 } from './link-0.ts';\ntest('long chain', async ({ page }) => {\n  await open0(page);\n});\n`,
  );
  for (let index = 0; index < 40; index += 1) {
    const next = index + 1 < 40 ? `import { open${index + 1} } from './link-${index + 1}.ts';\n` : `import { expect, type Page } from '@playwright/test';\n`;
    const body = index + 1 < 40 ? `  await open${index + 1}(page);\n` : `  await expect(page).toHaveTitle('end');\n`;
    const pageImport = index + 1 < 40 ? `import type { Page } from '@playwright/test';\n` : '';
    fs.writeFileSync(
      path.join(root, `link-${index}.ts`),
      `${pageImport}${next}export async function open${index}(page: Page): Promise<void> {\n${body}}\n`,
    );
  }
  const findings = findingsIn(spec);
  assert.equal(findings.some((finding) => finding.ruleId === 'QCV-W000'), true);
  assert.equal(findings.some((finding) => finding.ruleId === 'QCV-W001'), false);
  fs.rmSync(root, { recursive: true, force: true });
});
