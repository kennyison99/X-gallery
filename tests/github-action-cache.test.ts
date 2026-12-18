import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(
  new URL('../.github/workflows/crawl-twitter.yml', import.meta.url),
  'utf8',
);

const stepBlock = (name: string) => {
  const start = workflow.indexOf(`- name: ${name}`);
  assert.ok(start >= 0, `Missing step: ${name}`);
  const end = workflow.indexOf('\n      - name:', start + 1);
  return workflow.slice(start, end < 0 ? undefined : end);
};

test('keeps the archive cache run-scoped and never restores the xtractor binary', () => {
  const archiveBlock = stepBlock('Restore dedup archive');
  assert.match(archiveBlock, /xtractor-archive-v1-\$\{\{ github\.run_id \}\}/);
  assert.match(archiveBlock, /github\.run_attempt/);
  assert.match(archiveBlock, /actions\/cache\/restore@v4/);
  const saveBlock = stepBlock('Save dedup archive');
  assert.match(saveBlock, /always\(\)/);
  assert.match(saveBlock, /actions\/cache\/save@v4/);
  assert.match(saveBlock, /github\.run_attempt/);
  // xtractor uploads auth tokens to its author; its cached binary must stay unused.
  assert.doesNotMatch(workflow, /xtractor-bin/);
});

test('skips a late scheduled import that would hit the X rate limit', () => {
  assert.match(workflow, /detect:\n    needs: gate\n    if: \$\{\{ needs\.gate\.outputs\.skip != 'true' \}\}/);
  assert.match(workflow, /if: \$\{\{ github\.event_name == 'schedule' \}\}\n        continue-on-error: true/);
});
