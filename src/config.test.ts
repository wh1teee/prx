import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { DEFAULT_CONFIG, loadConfig } from './core/config.js';

test('loadConfig returns defaults when config file is absent', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'prx-config-default-'));
  const loaded = loadConfig({ cwd: dir });
  assert.equal(loaded.path, null);
  assert.deepEqual(loaded.config, DEFAULT_CONFIG);
});

test('loadConfig auto-discovers nearest prx.config.json', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'prx-config-find-'));
  const nested = path.join(root, 'a', 'b');
  mkdirSync(nested, { recursive: true });
  const configPath = path.join(root, 'prx.config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      bots: { users: ['coderabbitai[bot]'] },
      triage: { logLines: 42 },
    }),
  );

  const loaded = loadConfig({ cwd: nested });
  assert.equal(loaded.path, configPath);
  assert.deepEqual(loaded.config.bots.users, ['coderabbitai[bot]']);
  assert.equal(loaded.config.triage.logLines, 42);
  assert.equal(loaded.config.timeouts.timeoutSec, DEFAULT_CONFIG.timeouts.timeoutSec);
});

test('loadConfig rejects invalid profile values', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'prx-config-invalid-'));
  const configPath = path.join(dir, 'prx.config.json');
  writeFileSync(configPath, JSON.stringify({ profile: 'gitlab' }));

  assert.throws(() => loadConfig({ cwd: dir }), /Unsupported profile/);
});
