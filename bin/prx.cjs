#!/usr/bin/env node

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const cliEntry = path.join(__dirname, '..', 'dist', 'cli', 'main.js');

const result = spawnSync(process.execPath, [cliEntry, ...process.argv.slice(2)], {
  env: process.env,
  stdio: 'inherit',
});

process.exit(result.status ?? 1);
