#!/usr/bin/env tsx
import type { NormalizedCheck } from './github.js';

import {
  CHECKRUN_FAILURE_CONCLUSIONS,
  cleanBodyText,
  DEFAULT_IGNORE_PENDING_CONTEXTS_CSV,
  DEFAULT_BOT_USERS_CSV,
  detectCodeRabbitRateLimit,
  firstNonEmptyLine,
  loadPrEyesFromBots,
  loadPullRequest,
  loadPullRequestReviewThreads,
  loadRepoNameWithOwner,
  mustOk,
  normalizeBotLogin,
  normalizeChecks,
  parseBotUsersCsv,
  parseRunJobIds,
  pushEmptyCommitViaApi,
  renderChecks,
  run,
  sleepMs,
  summarizeChecks,
  tailLines,
  isMetaComment,
} from './github.js';
import { loadConfig } from './config.js';

type GateArgs = {
  botUsers: string[];
  bots: boolean;
  configPath: null | string;
  ignorePendingContexts: string[];
  json: boolean;
  logLines: number;
  logs: boolean;
  pollSec: number;
  prNumber: number;
  requireHumanReplyOnResolved: boolean;
  timeoutSec: number;
};

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  if (!args) usage();

  mustOk('gh', ['--version'], 'ERROR: GitHub CLI (gh) is required.\n');
  mustOk('git', ['rev-parse', '--is-inside-work-tree'], 'ERROR: Not inside a git repository.\n');

  const repo = loadRepoNameWithOwner();
  const deadline = Date.now() + args.timeoutSec * 1000;
  const events: string[] = [];
  const log = (line: string): void => {
    events.push(line.replace(/\n$/, ''));
    if (!args.json) process.stdout.write(line);
  };

  const pr = loadPullRequest(args.prNumber);
  const shortSha = pr.headRefOid.slice(0, 10);

  log(
    [
      `PR #${pr.number}: ${pr.title}`,
      `URL: ${pr.url}`,
      `Branch: ${pr.headRefName} -> ${pr.baseRefName}`,
      `Head: ${shortSha}`,
      `State: ${pr.state}${pr.isDraft ? ' (draft)' : ''}`,
      `Merge: ${pr.mergeable} / ${pr.mergeStateStatus}`,
      '',
    ].join('\n') + '\n',
  );

  log('Stage 1/3: checks\n');
  const ignorePendingSet = new Set(args.ignorePendingContexts.map(s => s.toLowerCase()));
  const advisoryPendingConclusions = new Set(['EXPECTED', 'PENDING']);
  let lastPending: null | number = null;
  let sawChecks = false;
  let sawNoChecksMessage = false;
  let checksStageCompleted = false;
  let advisoryWarningPrinted = false;
  let rateLimitRetries = 0;
  let rateLimitLastCheckMs = 0;
  let lastChecks: NormalizedCheck[] = [];
  let lastSummary = { failed: 0, other: 0, pending: 0, success: 0 };
  let lastActionableOpen = 0;
  let lastOutdatedOpen = 0;
  let lastResolvedWithoutReply = 0;
  const MAX_RATE_LIMIT_RETRIES = 2;
  const RATE_LIMIT_CHECK_INTERVAL_MS = 45_000;

  while (Date.now() < deadline) {
    const prNow = loadPullRequest(args.prNumber);
    const checks = normalizeChecks(prNow.statusCheckRollup ?? []);
    lastChecks = checks;
    if (checks.length === 0) {
      if (!sawNoChecksMessage) {
        log('- checks: 0 reported yet, waiting for check suite...\n');
        sawNoChecksMessage = true;
      }
      await sleepMs(args.pollSec * 1000);
      continue;
    }

    sawChecks = true;
    sawNoChecksMessage = false;

    const isAdvisoryPending = (c: NormalizedCheck): boolean =>
      c.kind === 'status' &&
      advisoryPendingConclusions.has(c.conclusion.toUpperCase()) &&
      ignorePendingSet.has(c.label.toLowerCase());
    const advisoryChecks = checks.filter(isAdvisoryPending);
    const blockingChecks = checks.filter(c => !isAdvisoryPending(c));

    if (advisoryChecks.length > 0 && !advisoryWarningPrinted) {
      log(
        `- advisory (ignored while pending; failure still blocks): ${advisoryChecks.map(c => c.label).join(', ')} [--ignore-pending-contexts none to disable]\n`,
      );
      advisoryWarningPrinted = true;
    }

    if (blockingChecks.length === 0) {
      await sleepMs(args.pollSec * 1000);
      continue;
    }

    const summary = summarizeChecks(blockingChecks);
    lastSummary = summary;
    const pending = summary.pending;
    if (pending !== lastPending) {
      log(
        `- checks: ${summary.success} success, ${summary.pending} pending, ${summary.failed} failed, ${summary.other} other\n`,
      );
      lastPending = pending;
    }

    if (summary.pending > 0) {
      if (rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
        const crPending = blockingChecks.some(
          c =>
            c.kind === 'status' &&
            c.label.toLowerCase() === 'coderabbit' &&
            ['PENDING', 'EXPECTED'].includes(c.conclusion.toUpperCase()),
        );
        if (crPending && Date.now() - rateLimitLastCheckMs >= RATE_LIMIT_CHECK_INTERVAL_MS) {
          rateLimitLastCheckMs = Date.now();
          const rateLimit = detectCodeRabbitRateLimit(repo, args.prNumber);
          if (rateLimit) {
            if (rateLimit.retryAfterSec > 0) {
              log(
                `- CodeRabbit rate-limited. Waiting ${String(rateLimit.retryAfterSec)}s before re-trigger...\n`,
              );
              await sleepMs(rateLimit.retryAfterSec * 1000);
            }
            log('- Pushing empty commit to trigger CodeRabbit re-review.\n');
            if (pushEmptyCommitViaApi(repo, args.prNumber)) {
              log('- Empty commit pushed. Resuming check poll.\n');
            } else {
              log('- WARNING: Failed to push empty commit. Push a commit manually to trigger CodeRabbit.\n');
            }
            rateLimitRetries += 1;
          }
        }
      }
      await sleepMs(args.pollSec * 1000);
      continue;
    }

    if (summary.failed > 0 || summary.other > 0) {
      log('Blocked: checks not green.\n');
      log('Checks:\n');
      for (const line of renderChecks(checks)) log(`- ${line}\n`);

      if (args.logs && summary.failed > 0) {
        log('\nFailed check logs (log-failed):\n');
        for (const c of checks.filter(
          x => x.kind === 'checkrun' && CHECKRUN_FAILURE_CONCLUSIONS.has(x.conclusion.toUpperCase()),
        )) {
          if (!c.detailsUrl) continue;
          const ids = parseRunJobIds(c.detailsUrl);
          if (!ids) continue;
          const checkLog = run('gh', ['run', 'view', ids.runId, '--job', ids.jobId, '--log-failed'], {
            silent: true,
          });
          log(`\n# ${c.label}\n`);
          if (checkLog.code !== 0) {
            log('(failed to fetch log)\n');
            continue;
          }
          const trimmed = tailLines(checkLog.stdout, args.logLines);
          log(trimmed.length > 0 ? trimmed + '\n' : '(empty)\n');
        }
      }

      return finish({
        args,
        events,
        exitCode: 1,
        lastActionableOpen,
        lastChecks,
        lastOutdatedOpen,
        lastResolvedWithoutReply,
        lastSummary,
        pr,
        result: 'blocked',
      });
    }

    checksStageCompleted = true;
    break;
  }

  if (!checksStageCompleted) {
    if (!sawChecks) log('Timed out waiting for checks to appear.\n');
    else log('Timed out waiting for checks.\n');
    return finish({
      args,
      events,
      exitCode: 2,
      lastActionableOpen,
      lastChecks,
      lastOutdatedOpen,
      lastResolvedWithoutReply,
      lastSummary,
      pr,
      result: 'pending',
    });
  }

  log('Stage 2/3: bot readiness\n');
  if (args.bots) {
    let lastEyesKey: null | string = null;
    let eyesTimedOut = false;
    const eyesBotUsers = args.botUsers.filter(login => {
      const normalized = normalizeBotLogin(login);
      return normalized !== 'sentry' && normalized !== 'coderabbitai';
    });
    while (Date.now() < deadline) {
      const eyesBots = loadPrEyesFromBots(repo, args.prNumber, eyesBotUsers);
      if (eyesBots.length === 0) break;

      const key = eyesBots.slice().sort().join(',');
      if (lastEyesKey !== key) {
        log(`- waiting: ${eyesBots.join(', ')} still reviewing (👀)\n`);
        lastEyesKey = key;
      }
      await sleepMs(args.pollSec * 1000);
    }

    if (Date.now() >= deadline) eyesTimedOut = true;

    if (eyesTimedOut) {
      log('Timed out waiting for bots to finish reviewing.\n');
      return finish({
        args,
        events,
        exitCode: 2,
        lastActionableOpen,
        lastChecks,
        lastOutdatedOpen,
        lastResolvedWithoutReply,
        lastSummary,
        pr,
        result: 'pending',
      });
    }
  } else {
    log('- skipped\n');
  }

  if (args.bots) {
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      const graceMs = Math.min(5000, remainingMs);
      log(`- grace period: waiting ${Math.round(graceMs / 1000)}s for batch bot comments...\n`);
      await sleepMs(graceMs);
    }
  }

  log('Stage 3/3: bot threads\n');
  if (args.bots) {
    const botUserSet = new Set(args.botUsers.map(normalizeBotLogin));
    const isBotAuthor = (login: string): boolean => botUserSet.has(normalizeBotLogin(login));

    const threads = loadPullRequestReviewThreads(repo, args.prNumber, { failOnError: true });
    const botThreads = threads
      .map(t => {
        const botComments = t.comments.nodes.filter(c => {
          if (!isBotAuthor(c.author.login)) return false;
          if (c.bodyText.trim().length === 0) return false;
          if (isMetaComment(c.author.login, c.bodyText)) return false;
          return true;
        });
        return {
          botComments,
          id: t.id,
          isOutdated: t.isOutdated,
          isResolved: t.isResolved,
          nonBotComments: t.comments.nodes.filter(c => !isBotAuthor(c.author.login)),
        };
      })
      .filter(t => t.botComments.length > 0);

    const outdatedOpen = botThreads.filter(t => !t.isResolved && t.isOutdated);
    const actionableOpen = botThreads.filter(t => !t.isResolved && !t.isOutdated);
    lastOutdatedOpen = outdatedOpen.length;
    lastActionableOpen = actionableOpen.length;

    if (outdatedOpen.length > 0) {
      log(`- ${outdatedOpen.length} outdated open bot thread(s) skipped (code changed since comment)\n`);
    }

    if (actionableOpen.length > 0) {
      log(`Blocked: ${actionableOpen.length} open bot threads.\n`);
      for (const t of actionableOpen.slice(0, 25)) {
        for (const c of t.botComments.slice(-2)) {
          const loc = `${c.path}:${String(c.line ?? c.originalLine ?? 1)}`;
          const firstLine = firstNonEmptyLine(cleanBodyText(c.bodyText)) ?? '(empty)';
          log(`- ${t.id} ${c.author.login} ${loc}: ${firstLine}\n`);
        }
      }
      if (actionableOpen.length > 25) log(`- (+${actionableOpen.length - 25} more)\n`);

      return finish({
        args,
        events,
        exitCode: 1,
        lastActionableOpen,
        lastChecks,
        lastOutdatedOpen,
        lastResolvedWithoutReply,
        lastSummary,
        pr,
        result: 'blocked',
      });
    }

    const resolvedWithoutReply = botThreads.filter(t => {
      if (!t.isResolved) return false;
      if (t.isOutdated) return false;
      const firstBot = t.botComments.at(0);
      if (!firstBot?.createdAt) return false;
      const firstBotTs = Date.parse(firstBot.createdAt);
      if (!Number.isFinite(firstBotTs)) return false;
      return (
        t.nonBotComments.filter(c => {
          const ts = c.createdAt ? Date.parse(c.createdAt) : NaN;
          return Number.isFinite(ts) && ts > firstBotTs && c.bodyText.trim().length > 0;
        }).length === 0
      );
    });
    lastResolvedWithoutReply = resolvedWithoutReply.length;

    if (args.requireHumanReplyOnResolved) {
      if (resolvedWithoutReply.length > 0) {
        log(`Blocked: ${resolvedWithoutReply.length} bot threads were resolved without a non-bot reply.\n`);
        for (const t of resolvedWithoutReply.slice(0, 25)) {
          const c = t.botComments.at(-1);
          if (!c) continue;
          const loc = `${c.path}:${String(c.line ?? c.originalLine ?? 1)}`;
          const firstLine = firstNonEmptyLine(cleanBodyText(c.bodyText)) ?? '(empty)';
          log(`- ${t.id} ${c.author.login} ${loc}: ${firstLine}\n`);
        }
        if (resolvedWithoutReply.length > 25) log(`- (+${resolvedWithoutReply.length - 25} more)\n`);

        return finish({
          args,
          events,
          exitCode: 1,
          lastActionableOpen,
          lastChecks,
          lastOutdatedOpen,
          lastResolvedWithoutReply,
          lastSummary,
          pr,
          result: 'blocked',
        });
      }
    }
  } else {
    log('- skipped\n');
  }

  log('PR gate: OK\n');
  return finish({
    args,
    events,
    exitCode: 0,
    lastActionableOpen,
    lastChecks,
    lastOutdatedOpen,
    lastResolvedWithoutReply,
    lastSummary,
    pr,
    result: 'ready',
  });
}

function finish(args: {
  args: GateArgs;
  events: string[];
  exitCode: number;
  lastActionableOpen: number;
  lastChecks: NormalizedCheck[];
  lastOutdatedOpen: number;
  lastResolvedWithoutReply: number;
  lastSummary: { failed: number; other: number; pending: number; success: number };
  pr: ReturnType<typeof loadPullRequest>;
  result: 'blocked' | 'pending' | 'ready';
}): never {
  if (args.args.json) {
    process.stdout.write(
      JSON.stringify(
        {
          checks: {
            items: args.lastChecks,
            summary: args.lastSummary,
          },
          command: 'gate',
          configPath: args.args.configPath,
          events: args.events,
          exitCode: args.exitCode,
          pr: args.pr,
          result: args.result,
          threads: {
            actionableOpen: args.lastActionableOpen,
            outdatedOpen: args.lastOutdatedOpen,
            resolvedWithoutHumanReply: args.lastResolvedWithoutReply,
          },
        },
        null,
        2,
      ) + '\n',
    );
  }
  process.exit(args.exitCode);
}

export function parseArgs(argv: string[]): GateArgs | null {
  const args = argv.filter(a => a !== '--');
  const configPath = readOptionalStringFlag(args, '--config');
  const json = args.includes('--json');
  const loaded = loadConfig({ cwd: process.cwd(), explicitPath: configPath });

  const flagsWithValues = new Set([
    '--bot-users',
    '--config',
    '--ignore-pending-contexts',
    '--log-lines',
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
  const defaultLogs = loaded.config.triage.includeFailedLogs;
  const logs = args.includes('--logs') ? true : args.includes('--no-logs') ? false : defaultLogs;
  const logLines = readIntFlag(args, '--log-lines', loaded.config.triage.logLines);

  const defaultBots = loaded.config.bots.enabled;
  const bots = args.includes('--no-bots') ? false : defaultBots;

  const botUsersCsv = readStringFlag(
    args,
    '--bot-users',
    loaded.config.bots.users.join(',') || DEFAULT_BOT_USERS_CSV,
  );
  const botUsers = parseBotUsersCsv(botUsersCsv);
  if (botUsers.length === 0) return null;

  const ignorePendingCsv = readStringFlag(
    args,
    '--ignore-pending-contexts',
    loaded.config.ignorePendingContexts.length > 0
      ? loaded.config.ignorePendingContexts.join(',')
      : DEFAULT_IGNORE_PENDING_CONTEXTS_CSV,
  );
  const ignorePendingContexts =
    ignorePendingCsv.toLowerCase() === 'none'
      ? []
      : ignorePendingCsv
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);

  const allowedFlags = new Set([
    '--bot-users',
    '--config',
    '--ignore-pending-contexts',
    '--json',
    '--log-lines',
    '--logs',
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
    bots,
    configPath: loaded.path,
    ignorePendingContexts,
    json,
    logLines,
    logs,
    pollSec,
    prNumber,
    requireHumanReplyOnResolved: loaded.config.bots.requireHumanReplyOnResolved,
    timeoutSec,
  };
}

function readIntFlag(args: string[], flag: string, dflt: number): number {
  const idx = args.indexOf(flag);
  if (idx === -1) return dflt;
  const raw = args.at(idx + 1);
  const v = raw ? Number(raw) : NaN;
  if (!Number.isFinite(v) || v <= 0) usage();
  return Math.floor(v);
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

function usage(): never {
  process.stderr.write(
    [
      'Usage: prx gate <pr-number> [--timeout-sec N] [--poll-sec N] [--logs|--no-logs] [--log-lines N] [--no-bots] [--bot-users csv] [--ignore-pending-contexts csv] [--config path] [--json]',
      '',
      'Waits for checks to finish and fails if bot threads are still open.',
      `--ignore-pending-contexts: CSV of StatusContext names whose pending state is advisory (default: ${DEFAULT_IGNORE_PENDING_CONTEXTS_CSV}). Use "none" to disable.`,
      'Default timeout: 1200s (20 minutes).',
      'Exit code: 0 (ready), 1 (blocked), 2 (timeout).',
      '',
    ].join('\n'),
  );
  process.exit(2);
}
