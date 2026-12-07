import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectCoverage, MAX_IMPORT_HOPS } from '../dist/coverage/collect.js';
import { run } from '../dist/cli.js';
import { validateSchema } from './schema-validate.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schema = JSON.parse(fs.readFileSync(path.join(repoRoot, 'schema/report.schema.json'), 'utf8'));
const suite = path.join(repoRoot, 'tests/fixtures/coverage/suite');
const clean = path.join(repoRoot, 'tests/fixtures/coverage/clean');
const badCatalog = path.join(repoRoot, 'tests/fixtures/coverage/bad-catalog');

function names(coverage, kind, tested) {
  return coverage.surfaces
    .filter((surface) => surface.kind === kind && surface.tested === tested)
    .map((surface) => surface.name)
    .sort();
}

test('a route, page, or feature the suite can see and no running test reaches is a gap', () => {
  const coverage = collectCoverage(suite, [
    path.join(suite, 'tests/home.spec.ts'),
    path.join(suite, 'tests/barrel.spec.ts'),
  ], path.join(suite, 'playwright.config.ts'));
  assert.equal(coverage.importWalkStopped, false);
  assert.equal(coverage.dynamicRoutes, 1);
  assert.deepEqual(names(coverage, 'route', true), ['/', '/about', '/cart', '/from-const', '/inventory']);
  assert.deepEqual(names(coverage, 'route', false), [
    '/admin',
    '/catalog-only',
    '/cycle',
    '/cycle-back',
    '/helper-only-from-skip',
    '/home',
    '/only-skipped',
  ]);
  assert.deepEqual(names(coverage, 'page', true), ['CartPage']);
  assert.deepEqual(names(coverage, 'page', false), ['MissingPage', 'Shop', 'UnusedPage']);
  assert.deepEqual(names(coverage, 'feature', true), ['home', 'sort products']);
  assert.deepEqual(names(coverage, 'feature', false), ['not named']);
  assert.equal(coverage.gaps.length, coverage.routes.gaps + coverage.pages.gaps + coverage.features.gaps);
  assert.equal(coverage.gaps.every((gap) => gap.ruleId === 'QCV-C001' && gap.severity === 'warn'), true);
  assert.equal(coverage.surfaces.some((surface) => surface.name.includes('http')), false);
  assert.equal(coverage.gaps.some((gap) => gap.evidence.includes('http') || gap.fixHint.includes('http')), false);
});

test('a covered route is not a gap, including a query string and the same path on the base URL', () => {
  const coverage = collectCoverage(clean, [path.join(clean, 'tests/ok.spec.ts')], path.join(clean, 'playwright.config.ts'));
  assert.deepEqual(names(coverage, 'route', true), ['/home']);
  assert.deepEqual(coverage.gaps, []);
  assert.equal(coverage.dynamicRoutes, 0);
  assert.deepEqual(coverage.routes, { seen: 1, tested: 1, gaps: 0 });
});

test('coverage gaps do not change a test verdict, and --fail-on warn exits 1', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'qcv-coverage-'));
  const trusted = run([suite, '--out', out, '--fail-on', 'error'], repoRoot, () => new Date('2026-12-07T00:00:00Z'));
  assert.equal(trusted, 0);
  const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  assert.deepEqual(validateSchema(schema, report), []);
  const home = report.tests.find((entry) => entry.titlePath[0] === 'home');
  assert.equal(home.verdict, 'trusted');
  assert.equal(home.findings.length, 0);
  assert.equal(report.checksRun.includes('coverage'), true);
  assert.equal(report.checksRun.includes('weak-assertion'), true);
  assert.equal(report.summary.severity.warn, 0);
  assert.equal(report.coverage.gaps.length > 0, true);
  const html = fs.readFileSync(path.join(out, 'report.html'), 'utf8');
  assert.equal(html.includes('http'), false);
  assert.equal(html.includes('QCV-C001'), true);
  const markdown = fs.readFileSync(path.join(out, 'report.md'), 'utf8');
  assert.equal(markdown.includes('## Coverage'), true);
  assert.equal(markdown.includes('QCV-C001'), true);
  const warned = run([suite, '--format', 'console', '--fail-on', 'warn'], repoRoot, () => new Date('2026-12-07T00:00:00Z'));
  assert.equal(warned, 1);
  fs.rmSync(out, { recursive: true, force: true });
});

test('the SauceDemo static scan sees three tested routes and no gaps', () => {
  const project = path.join(repoRoot, 'example-project/saucedemo');
  const specs = [
    'tests/ai-style/cannot-fail.spec.ts',
    'tests/ai-style/locators.spec.ts',
    'tests/ai-style/weak-assertions.spec.ts',
    'tests/good/shopping.spec.ts',
  ].map((file) => path.join(project, file));
  const coverage = collectCoverage(project, specs, path.join(project, 'playwright.config.ts'));
  assert.deepEqual(names(coverage, 'route', true), ['/', '/checkout-step-two.html', '/inventory.html']);
  assert.deepEqual(coverage.gaps, []);
  assert.equal(coverage.dynamicRoutes, 0);
  assert.equal(coverage.importWalkStopped, false);
});

test('a clean suite exits 0 and reports no gaps', () => {
  assert.equal(run([clean, '--format', 'console'], repoRoot, () => new Date('2026-12-07T00:00:00Z')), 0);
});

test('an unknown catalog key exits 2', () => {
  const result = spawnSync(process.execPath, ['dist/cli.js', badCatalog, '--format', 'console'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown key "extra"/);
});

test('an import cycle finishes, and the walk stops after the hop limit', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qcv-coverage-chain-'));
  const spec = path.join(root, 'chain.spec.ts');
  let previous = './link-1.ts';
  fs.writeFileSync(
    spec,
    `import { test, expect } from '@playwright/test';\nimport { open0 } from './link-0.ts';\ntest('chain', async ({ page }) => {\n  await open0(page);\n  await expect(page).toHaveTitle('chain');\n});\n`,
  );
  const links = MAX_IMPORT_HOPS + 4;
  for (let index = 0; index < links; index += 1) {
    const nextImport = index + 1 < links ? `import { open${index + 1} } from './link-${index + 1}.ts';\n` : '';
    const nextCall = index + 1 < links ? `  await open${index + 1}(page);\n` : '';
    fs.writeFileSync(
      path.join(root, `link-${index}.ts`),
      `import type { Page } from '@playwright/test';\n${nextImport}export async function open${index}(page: Page): Promise<void> {\n  await page.goto('/hop-${index}');\n${nextCall}}\n`,
    );
    previous = `./link-${index}.ts`;
  }
  void previous;
  const coverage = collectCoverage(root, [spec], undefined);
  assert.equal(coverage.importWalkStopped, true);
  assert.equal(names(coverage, 'route', true).includes('/hop-0'), true);
  assert.equal(names(coverage, 'route', false).includes(`/hop-${links - 1}`), false);
  assert.equal(names(coverage, 'route', true).includes(`/hop-${links - 1}`), false);
  fs.rmSync(root, { recursive: true, force: true });
});
