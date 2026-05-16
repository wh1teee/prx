import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export type PrxConfig = {
  bots: {
    enabled: boolean;
    requireHumanReplyOnResolved: boolean;
    users: string[];
  };
  ignorePendingContexts: string[];
  profile: 'github-coderabbit';
  timeouts: {
    cycleSleepSec: number;
    maxCycles: null | number;
    pollSec: number;
    timeoutSec: number;
  };
  triage: {
    bodyLines: number;
    includeFailedLogs: boolean;
    logLines: number;
  };
};

type PartialConfig = Partial<PrxConfig> & {
  bots?: Partial<PrxConfig['bots']>;
  timeouts?: Partial<PrxConfig['timeouts']>;
  triage?: Partial<PrxConfig['triage']>;
};

export const DEFAULT_CONFIG: PrxConfig = {
  bots: {
    enabled: true,
    requireHumanReplyOnResolved: true,
    users: ['chatgpt-codex-connector', 'coderabbitai', 'coderabbitai[bot]', 'cursor', 'sentry'],
  },
  ignorePendingContexts: [],
  profile: 'github-coderabbit',
  timeouts: {
    cycleSleepSec: 10,
    maxCycles: null,
    pollSec: 15,
    timeoutSec: 1200,
  },
  triage: {
    bodyLines: 12,
    includeFailedLogs: false,
    logLines: 120,
  },
};

export function findConfigPath(startCwd: string): null | string {
  let current = path.resolve(startCwd);

  while (true) {
    const candidate = path.join(current, 'prx.config.json');
    if (existsSync(candidate)) return candidate;

    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function loadConfig(args?: { cwd?: string; explicitPath?: null | string }): {
  config: PrxConfig;
  path: null | string;
} {
  const cwd = args?.cwd ?? process.cwd();
  const configPath = args?.explicitPath ? path.resolve(cwd, args.explicitPath) : findConfigPath(cwd);
  if (!configPath) {
    return { config: structuredClone(DEFAULT_CONFIG), path: null };
  }

  const raw = readFileSync(configPath, 'utf8');
  let parsed: PartialConfig;
  try {
    parsed = JSON.parse(raw) as PartialConfig;
  } catch {
    throw new Error(`Failed to parse config JSON: ${configPath}`);
  }

  const config = mergeConfig(DEFAULT_CONFIG, parsed);
  validateConfig(config, configPath);
  return { config, path: configPath };
}

function mergeConfig(base: PrxConfig, override: PartialConfig): PrxConfig {
  return {
    bots: {
      ...base.bots,
      ...override.bots,
      users: override.bots?.users ? [...override.bots.users] : [...base.bots.users],
    },
    ignorePendingContexts: override.ignorePendingContexts
      ? [...override.ignorePendingContexts]
      : [...base.ignorePendingContexts],
    profile: override.profile ?? base.profile,
    timeouts: {
      ...base.timeouts,
      ...override.timeouts,
    },
    triage: {
      ...base.triage,
      ...override.triage,
    },
  };
}

function validateConfig(config: PrxConfig, source: string): void {
  if (config.profile !== 'github-coderabbit') {
    throw new Error(`Unsupported profile in ${source}: ${config.profile}`);
  }
  if (!Array.isArray(config.bots.users) || config.bots.users.some(v => typeof v !== 'string')) {
    throw new Error(`Invalid bots.users in ${source}`);
  }
  if (
    !Array.isArray(config.ignorePendingContexts) ||
    config.ignorePendingContexts.some(v => typeof v !== 'string')
  ) {
    throw new Error(`Invalid ignorePendingContexts in ${source}`);
  }

  const positiveInts = [
    ['timeouts.cycleSleepSec', config.timeouts.cycleSleepSec],
    ['timeouts.pollSec', config.timeouts.pollSec],
    ['timeouts.timeoutSec', config.timeouts.timeoutSec],
    ['triage.bodyLines', config.triage.bodyLines],
    ['triage.logLines', config.triage.logLines],
  ] as const;

  for (const [key, value] of positiveInts) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`Invalid ${key} in ${source}`);
    }
  }

  if (
    config.timeouts.maxCycles !== null &&
    (!Number.isInteger(config.timeouts.maxCycles) || config.timeouts.maxCycles <= 0)
  ) {
    throw new Error(`Invalid timeouts.maxCycles in ${source}`);
  }
}
