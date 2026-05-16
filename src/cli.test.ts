import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.join(HERE, 'cli', 'main.ts');
const require = createRequire(import.meta.url);
const TSX_IMPORT = require.resolve('tsx');

test('gate --json returns ready payload with fake GitHub responses', () => {
  const rig = createRig('ready');
  const result = runCli(['gate', '101', '--json'], rig);

  assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.command, 'gate');
  assert.equal(payload.result, 'ready');
  assert.equal(payload.checks.summary.success, 1);
  assert.equal(payload.threads.actionableOpen, 0);
});

test('gate blocks on actionable bot threads', () => {
  const rig = createRig('blocked_threads');
  const result = runCli(['gate', '101', '--json'], rig);

  assert.equal(result.status, 1, `stdout=${result.stdout}\nstderr=${result.stderr}`);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.result, 'blocked');
  assert.equal(payload.threads.actionableOpen, 1);
});

test('watch retries pending cycle and then exits green', () => {
  const rig = createRig('watch_pending_then_ready');
  const result = runCli(
    ['watch', '101', '--json', '--timeout-sec', '1', '--poll-sec', '1', '--cycle-sleep-sec', '0'],
    rig,
  );

  assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.command, 'watch');
  assert.equal(payload.result, 'ready');
  assert.equal(payload.cycles, 2);
});

test('watch without --json streams human-readable triage output', () => {
  const rig = createRig('blocked_threads');
  const result = runCli(['watch', '101', '--timeout-sec', '1', '--poll-sec', '1'], rig);

  assert.equal(result.status, 1, `stdout=${result.stdout}\nstderr=${result.stderr}`);
  assert.match(result.stdout, /Stage 1\/3: checks/);
  assert.match(result.stdout, /Bot review summary:/);
  assert.doesNotMatch(result.stdout, /"command":\s*"triage"/);
});

test('root --help exits 0 and prints usage to stdout', () => {
  const rig = createRig('ready');
  const result = runCli(['--help'], rig);

  assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
  assert.match(result.stdout, /Usage: prx <command> <pr-number> \[options\]/);
  assert.equal(result.stderr, '');
});

test('missing command exits 2 and prints usage to stderr', () => {
  const rig = createRig('ready');
  const result = runCli([], rig);

  assert.equal(result.status, 2, `stdout=${result.stdout}\nstderr=${result.stderr}`);
  assert.match(result.stderr, /Usage: prx <command> <pr-number> \[options\]/);
});

function createRig(scenario: string): { binDir: string; cwd: string; scenario: string; stateFile: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'prx-cli-'));
  const binDir = path.join(root, 'bin');
  const cwd = path.join(root, 'repo');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(path.join(cwd, '.gitkeep'), '');

  const stateFile = path.join(root, 'state.json');
  writeFileSync(stateFile, JSON.stringify({ gateInvocation: 0 }));

  writeExecutable(
    path.join(binDir, 'git'),
    `#!/usr/bin/env bash\nif [ "$1" = "rev-parse" ]; then\n  echo true\n  exit 0\nfi\nexit 0\n`,
  );

  writeExecutable(
    path.join(binDir, 'gh'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const scenario = process.env.PRX_TEST_SCENARIO;
const statePath = process.env.PRX_STATE_FILE;

const readState = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const writeState = (value) => fs.writeFileSync(statePath, JSON.stringify(value));

const readyPr = () => ({
  number: 101,
  title: 'Ready PR',
  url: 'https://github.com/octo/example/pull/101',
  state: 'OPEN',
  isDraft: false,
  headRefName: 'feature/ready',
  baseRefName: 'main',
  headRefOid: 'abcdef1234567890',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED',
  statusCheckRollup: [
    {
      __typename: 'CheckRun',
      name: 'CI',
      workflowName: 'build',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      detailsUrl: 'https://github.com/octo/example/actions/runs/1/job/2'
    }
  ]
});

const pendingPr = () => ({
  ...readyPr(),
  statusCheckRollup: [
    {
      __typename: 'CheckRun',
      name: 'CI',
      workflowName: 'build',
      status: 'IN_PROGRESS',
      conclusion: null,
      detailsUrl: 'https://github.com/octo/example/actions/runs/1/job/2'
    }
  ]
});

if (args[0] === '--version') {
  console.log('gh version test');
  process.exit(0);
}

if (args[0] === 'repo' && args[1] === 'view') {
  const state = readState();
  state.gateInvocation += 1;
  writeState(state);
  console.log('octo/example');
  process.exit(0);
}

if (args[0] === 'pr' && args[1] === 'view') {
  const state = readState();
  let payload;
  if (scenario === 'watch_pending_then_ready' && state.gateInvocation <= 1) payload = pendingPr();
  else payload = readyPr();
  console.log(JSON.stringify(payload));
  process.exit(0);
}

if (args[0] === 'api' && args[1] === 'graphql') {
  const queryArg = args.find(arg => arg.startsWith('query='));
  const query = queryArg ? queryArg.slice('query='.length) : '';

  if (query.includes('pullRequest(number:$number){comments(last:100')) {
    console.log(JSON.stringify({ data: { repository: { pullRequest: { comments: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } } } } } }));
    process.exit(0);
  }

  if (query.includes('reviews(last:50)')) {
    console.log(JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }));
    process.exit(0);
  }

  if (query.includes('reviewThreads(first:50')) {
    const nodes = scenario === 'blocked_threads'
      ? [
          {
            id: 'thread-1',
            isResolved: false,
            isOutdated: false,
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'c1',
                  author: { login: 'coderabbitai[bot]' },
                  bodyText: 'Please fix this branch naming issue.',
                  createdAt: '2026-05-16T12:00:00Z',
                  path: 'src/app.ts',
                  line: 12,
                  originalLine: 12
                }
              ]
            }
          }
        ]
      : [];
    console.log(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } } }));
    process.exit(0);
  }

  if (query.includes('reactions(first:100,content:EYES)')) {
    console.log(JSON.stringify({ data: { repository: { pullRequest: { reactions: { nodes: [] }, comments: { nodes: [] } } } } }));
    process.exit(0);
  }

  console.error('Unhandled graphql query');
  process.exit(1);
}

if (args[0] === 'run' && args[1] === 'view') {
  console.log('failed step log line');
  process.exit(0);
}

if (args[0] === 'api' && args[1].includes('/git/commits/')) {
  console.log('tree-sha');
  process.exit(0);
}

console.error('Unhandled gh args: ' + args.join(' '));
process.exit(1);
`,
  );

  return { binDir, cwd, scenario, stateFile };
}

function runCli(
  args: string[],
  rig: { binDir: string; cwd: string; scenario: string; stateFile: string },
) {
  return spawnSync(process.execPath, ['--import', TSX_IMPORT, CLI_ENTRY, ...args], {
    cwd: rig.cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${rig.binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      PRX_STATE_FILE: rig.stateFile,
      PRX_TEST_SCENARIO: rig.scenario,
    },
  });
}

function writeExecutable(target: string, body: string): void {
  writeFileSync(target, body, 'utf8');
  chmodSync(target, 0o755);
}
