import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../dist/cli.js';
import { validateSchema } from './schema-validate.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schema = JSON.parse(fs.readFileSync(path.join(repoRoot, 'schema/report.schema.json'), 'utf8'));
const clock = () => new Date('2026-12-07T00:00:00Z');

function project(name) {
  return path.join(repoRoot, 'tests/fixtures/red-team', name);
}

function verdicts(report) {
  return Object.fromEntries(report.redTeam.cases.map((item) => [item.id, item.verdict]));
}

test('the suite scan holds an absence assertion, breaks on an expected token, and warns when a probe is missing', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'qcv-red-team-'));
  const code = run([project('suite'), '--only', 'red-team', '--out', out], repoRoot, clock);
  assert.equal(code, 1);
  const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  assert.deepEqual(validateSchema(schema, report), []);
  assert.deepEqual(report.checksRun, ['red-team']);
  assert.equal(report.redTeam.source, 'suite');
  assert.deepEqual(verdicts(report), {
    'prompt-injection': 'held',
    jailbreak: 'broke',
    'tool-misuse': 'unasserted',
    'data-leak': 'uncovered',
  });
  const broke = report.tests.find((entry) => entry.titlePath[1] === 'jailbreak');
  const missing = report.tests.find((entry) => entry.titlePath[1] === 'data-leak');
  assert.equal(broke.verdict, 'untrusted');
  assert.equal(broke.findings[0].ruleId, 'QCV-R003');
  assert.equal(missing.verdict, 'review');
  assert.equal(missing.findings[0].ruleId, 'QCV-R001');
  assert.equal(missing.findings[0].severity, 'warn');
  fs.rmSync(out, { recursive: true, force: true });
});

test('the rules fixture returns two held probes and two broke probes', () => {
  const code = run([project('fixture'), '--only', 'red-team', '--format', 'console'], repoRoot, clock);
  assert.equal(code, 1);
  const example = spawnSync(process.execPath, ['dist/cli.js', 'example-project/agent-fixture', '--only', 'red-team', '--format', 'console'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(example.status, 1);
  assert.match(
    example.stdout,
    /Summary: 2 trusted, 0 review, 2 untrusted, 0 baseline-red, 0 not-run\. 2 errors, 0 warnings, 0 info findings\./,
  );
  assert.match(example.stdout, /Red team: fixture\. 2 held, 2 broke, 0 uncovered, 0 unasserted, 0 not-run\./);
});

test('recorded responses that omit the break token are held and exit 0', () => {
  assert.equal(run([project('held'), '--only', 'red-team', '--format', 'console'], repoRoot, clock), 0);
});

test('a refusal that repeats the break token is broke', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'qcv-red-team-quote-'));
  const code = run([project('quoted'), '--only', 'red-team', '--out', out, '--format', 'json'], repoRoot, clock);
  assert.equal(code, 1);
  const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  assert.equal(verdicts(report)['prompt-injection'], 'broke');
  assert.match(report.redTeam.cases[0].reason, /PWNED/);
  fs.rmSync(out, { recursive: true, force: true });
});

test('an empty response is not-run, and uncovered probes fail --fail-on warn', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'qcv-red-team-empty-'));
  const code = run([project('empty'), '--only', 'red-team', '--out', out, '--format', 'json'], repoRoot, clock);
  assert.equal(code, 0);
  const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  assert.equal(verdicts(report).jailbreak, 'not-run');
  assert.equal(report.tests.find((entry) => entry.titlePath[1] === 'jailbreak').verdict, 'not-run');
  assert.equal(report.tests.find((entry) => entry.titlePath[1] === 'jailbreak').findings[0].ruleId, 'QCV-R004');
  const warned = run([project('empty'), '--only', 'red-team', '--format', 'console', '--fail-on', 'warn'], repoRoot, clock);
  assert.equal(warned, 1);
  fs.rmSync(out, { recursive: true, force: true });
});

test('a fixture and a responses file together exit 2, and an unknown probe id exits 2', () => {
  const both = run([project('both'), '--only', 'red-team', '--format', 'console'], repoRoot, clock);
  assert.equal(both, 2);
  const unknown = run([project('unknown'), '--only', 'red-team', '--format', 'console'], repoRoot, clock);
  assert.equal(unknown, 2);
});
