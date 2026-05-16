#!/usr/bin/env tsx
import { DEFAULT_BOT_USERS_CSV, DEFAULT_IGNORE_PENDING_CONTEXTS_CSV, mustOk } from './github.js';
import { loadConfig } from './config.js';
import { runSelf } from './runtime.js';

type WatchArgs = {
  botUsers: string;
  configPath: null | string;
  cycleSleepSec: number;
  ignorePendingContexts: string;
  json: boolean;
  logLines: number;
  logs: boolean;
  maxCycles: null | number;
  noBots: boolean;
  pollSec: number;
  prNumber: number;
  timeoutSec: number;
};

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  if (!args) usage();

  mustOk('gh', ['--version'], 'ERROR: GitHub CLI (gh) is required.\n');
  mustOk('git', ['rev-parse', '--is-inside-work-tree'], 'ERROR: Not inside a git repository.\n');

  const events: string[] = [];
  const log = (line: string): void => {
    events.push(line.replace(/\n$/, ''));
    if (!args.json) process.stdout.write(line);
  };

  let cycle = 0;
  let lastGatePayload: null | unknown = null;
  let lastTriagePayload: null | unknown = null;

  while (true) {
    cycle += 1;
    if (args.maxCycles !== null && cycle > args.maxCycles) {
      log(`Stopped after ${args.maxCycles} cycles without terminal result.\n`);
      return finish({
        args,
        cycle: cycle - 1,
        events,
        exitCode: 2,
        gatePayload: lastGatePayload,
        result: 'pending',
        triagePayload: lastTriagePayload,
      });
    }

    log(`Watch cycle ${cycle}: running gate for PR #${args.prNumber}\n`);
    const gateArgs = [
      'gate',
      String(args.prNumber),
      '--timeout-sec',
      String(args.timeoutSec),
      '--poll-sec',
      String(args.pollSec),
      '--bot-users',
      args.botUsers,
      '--log-lines',
      String(args.logLines),
      '--ignore-pending-contexts',
      args.ignorePendingContexts,
    ];
    if (args.configPath) gateArgs.push('--config', args.configPath);
    if (args.logs) gateArgs.push('--logs');
    else gateArgs.push('--no-logs');
    if (args.noBots) gateArgs.push('--no-bots');
    if (args.json) gateArgs.push('--json');

    const gate = runSelf(gateArgs, { capture: args.json });
    lastGatePayload = args.json ? safeJson(gate.stdout) : null;
    if (gate.code === 0) {
      log('Watch result: PR gate is green.\n');
      return finish({
        args,
        cycle,
        events,
        exitCode: 0,
        gatePayload: lastGatePayload,
        result: 'ready',
        triagePayload: lastTriagePayload,
      });
    }

    if (gate.code === 1) {
      log('Watch result: PR is blocked. Running triage summary.\n');
      const triageArgs = ['triage', String(args.prNumber)];
      if (args.configPath) triageArgs.push('--config', args.configPath);
      if (args.logs) triageArgs.push('--logs');
      else triageArgs.push('--no-logs');
      if (args.noBots) triageArgs.push('--no-bots');
      triageArgs.push('--bot-users', args.botUsers, '--log-lines', String(args.logLines));
      if (args.json) triageArgs.push('--json');

      const triage = runSelf(triageArgs, { capture: args.json });
      lastTriagePayload = args.json ? safeJson(triage.stdout) : null;
      return finish({
        args,
        cycle,
        events,
        exitCode: 1,
        gatePayload: lastGatePayload,
        result: 'blocked',
        triagePayload: lastTriagePayload,
      });
    }

    if (gate.code === 2) {
      log(
        `Watch result: PR not ready yet (timeout/pending). Sleeping ${args.cycleSleepSec}s before next cycle.\n`,
      );
      await new Promise(resolve => setTimeout(resolve, args.cycleSleepSec * 1000));
      continue;
    }

    process.stderr.write(`ERROR: Unexpected gate exit code ${String(gate.code)}.\n`);
    process.exit(gate.code);
  }
}

function finish(args: {
  args: WatchArgs;
  cycle: number;
  events: string[];
  exitCode: number;
  gatePayload: unknown;
  result: 'blocked' | 'pending' | 'ready';
  triagePayload: unknown;
}): never {
  if (args.args.json) {
    process.stdout.write(
      JSON.stringify(
        {
          command: 'watch',
          configPath: args.args.configPath,
          cycles: args.cycle,
          events: args.events,
          exitCode: args.exitCode,
          gate: args.gatePayload,
          prNumber: args.args.prNumber,
          result: args.result,
          triage: args.triagePayload,
        },
        null,
        2,
      ) + '\n',
    );
  }
  process.exit(args.exitCode);
}

function parseArgs(argv: string[]): WatchArgs | null {
  const args = argv.filter(a => a !== '--');
  const configPath = readOptionalStringFlag(args, '--config');
  const json = args.includes('--json');
  const loaded = loadConfig({ cwd: process.cwd(), explicitPath: configPath });
  const flagsWithValues = new Set([
    '--bot-users',
    '--config',
    '--cycle-sleep-sec',
    '--ignore-pending-contexts',
    '--log-lines',
    '--max-cycles',
    '--poll-sec',
    '--timeout-sec',
  ]);

  let prArg: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string | undefined;
    if (a?.startsWith('-')) {
      if (flagsWithValues.has(a)) i += 1;
      continue;
    }
    prArg = a;
    break;
  }
  if (!prArg) return null;
  const prNumber = Number(prArg);
  if (!Number.isFinite(prNumber) || prNumber <= 0) return null;

  const timeoutSec = readIntFlag(args, '--timeout-sec', loaded.config.timeouts.timeoutSec);
  const pollSec = readIntFlag(args, '--poll-sec', loaded.config.timeouts.pollSec);
  const cycleSleepSec = readIntFlag(args, '--cycle-sleep-sec', loaded.config.timeouts.cycleSleepSec);
  const logLines = readIntFlag(args, '--log-lines', loaded.config.triage.logLines);
  const maxCyclesDefault = loaded.config.timeouts.maxCycles ?? 0;
  const maxCyclesRaw = readIntFlag(args, '--max-cycles', maxCyclesDefault);
  const maxCycles = maxCyclesRaw > 0 ? maxCyclesRaw : null;

  const defaultLogs = loaded.config.triage.includeFailedLogs;
  const logs = args.includes('--logs') ? true : args.includes('--no-logs') ? false : defaultLogs;
  const defaultBots = loaded.config.bots.enabled;
  const noBots = args.includes('--no-bots') ? true : !defaultBots;

  const botUsers = readStringFlag(
    args,
    '--bot-users',
    loaded.config.bots.users.join(',') || DEFAULT_BOT_USERS_CSV,
  );
  const ignorePendingContexts = readStringFlag(
    args,
    '--ignore-pending-contexts',
    loaded.config.ignorePendingContexts.length > 0
      ? loaded.config.ignorePendingContexts.join(',')
      : DEFAULT_IGNORE_PENDING_CONTEXTS_CSV,
  );

  const allowedFlags = new Set([
    '--bot-users',
    '--config',
    '--cycle-sleep-sec',
    '--ignore-pending-contexts',
    '--json',
    '--log-lines',
    '--logs',
    '--max-cycles',
    '--no-bots',
    '--no-logs',
    '--poll-sec',
    '--timeout-sec',
  ]);
  for (const a of args) {
    if (!a.startsWith('-')) continue;
    if (!allowedFlags.has(a)) return null;
  }

  return {
    botUsers,
    configPath: loaded.path,
    cycleSleepSec,
    ignorePendingContexts,
    json,
    logLines,
    logs,
    maxCycles,
    noBots,
    pollSec,
    prNumber,
    timeoutSec,
  };
}

function readIntFlag(args: string[], flag: string, dflt: number): number {
  const idx = args.indexOf(flag);
  if (idx === -1) return dflt;
  const raw = args.at(idx + 1);
  const value = raw ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < 0) usage();
  return Math.floor(value);
}

function readOptionalStringFlag(args: string[], flag: string): null | string {
  const idx = args.indexOf(flag);
  if (idx === -1) return null;
  const raw = args.at(idx + 1);
  if (!raw || raw.startsWith('-')) usage();
  return raw;
}

function readStringFlag(args: string[], flag: string, dflt: string): string {
  const idx = args.indexOf(flag);
  if (idx === -1) return dflt;
  const raw = args.at(idx + 1);
  if (!raw || raw.startsWith('-')) usage();
  return raw;
}

function safeJson(raw: string): null | unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function usage(): never {
  process.stderr.write(
    [
      'Usage: prx watch <pr-number> [options]',
      '',
      'Runs gate in a blocking loop until terminal state.',
      'Exit code: 0 (green), 1 (blocked), 2 (still pending after max-cycles).',
      '',
      'Options:',
      '  --timeout-sec <n>       Timeout per gate cycle (default: 1200)',
      '  --poll-sec <n>          Poll interval inside gate (default: 15)',
      '  --cycle-sleep-sec <n>   Sleep between cycles after timeout (default: 10)',
      '  --max-cycles <n>        Stop after N cycles (0 = unlimited, default: 0)',
      '  --logs|--no-logs        Include failed check logs from gate',
      '  --log-lines <n>         Max failed check log lines (default: 120)',
      '  --no-bots               Skip bot-thread gate',
      '  --bot-users <csv>       Bot users for thread gate',
      `  --ignore-pending-contexts <csv>  StatusContext names to ignore while pending (default: ${DEFAULT_IGNORE_PENDING_CONTEXTS_CSV}, "none" to disable)`,
      '',
    ].join('\n'),
  );
  process.exit(2);
}
