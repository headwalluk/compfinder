import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const REQUIRE_SCRIPT = "process.stdout.write(typeof require('./dist/index.js').createFinder)";

test('the built library loads with require(), so CommonJS callers can use it: no top-level await anywhere (docs/library.md)', () => {
  const build = spawnSync('npm', ['run', '-s', 'build'], { cwd: PROJECT_ROOT, encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr);
  const loaded = spawnSync(process.execPath, ['-e', REQUIRE_SCRIPT], { cwd: PROJECT_ROOT, encoding: 'utf8' });
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.equal(loaded.stdout, 'function');
});
