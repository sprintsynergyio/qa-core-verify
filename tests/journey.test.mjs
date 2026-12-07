import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the journey stdout matches the saved run from untrusted to trusted', () => {
  for (const [name, status] of [['untrusted', 1], ['trusted', 0]]) {
    const result = spawnSync(process.execPath, ['dist/cli.js', `example-project/journey/${name}`, '--format', 'console'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    const saved = fs.readFileSync(path.join(repoRoot, 'example-project/journey', `${name}.stdout.txt`), 'utf8');
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout, saved);
  }
});
