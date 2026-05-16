#!/usr/bin/env tsx
import {
  CHECKRUN_FAILURE_CONCLUSIONS,
  cleanBodyText,
  firstNonEmptyLines,
  isMetaComment,
  loadPullRequest,
  loadPullRequestReviews,
  loadPullRequestReviewThreads,
  loadRepoNameWithOwner,
  mustOk,
  normalizeBotLogin,
  normalizeChecks,
  parseBotUsersCsv,
  parseRunJobIds,
  renderChecks,
  run,
  summarizeChecks,
  tailLines,
} from './github.js';
import { loadConfig } from './config.js';

type TriageArgs = {
  botBodyLines: number;
  bots: boolean;
  botUsers: string[];
  configPath: null | string;
  json: boolean;
  logLines: number;
  logs: boolean;
  prNumber: number;
};

export function main(argv = process.argv.slice(2)): void {
  const args = parseArgs(argv);
  if (!args) usage();

  mustOk('gh', ['--version'], 'ERROR: GitHub CLI (gh) is required.\n');
  mustOk('git', ['rev-parse', '--is-inside-work-tree'], 'ERROR: Not inside a git repository.\n');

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
      pr.reviewDecision ? `Reviews: ${pr.reviewDecision}` : null,
      '',
    ]
      .filter((line): line is string => line !== null)
      .join('\n') + '\n',
  );

  const checks = normalizeChecks(pr.statusCheckRollup ?? []);
  const summary = summarizeChecks(checks);
  if (checks.length === 0) {
    log('Checks: (none)\n');
  } else {
    log('Checks:\n');
    for (const line of renderChecks(checks)) log(`- ${line}\n`);
  }
  log(
    `\nChecks summary: ${summary.success} success, ${summary.pending} pending, ${summary.failed} failed, ${summary.other} other\n`,
  );

  const failedLogs: Array<{ body: string; label: string }> = [];
  if (args.logs && summary.failed > 0) {
    log('\nFailed check logs (log-failed):\n');
    for (const c of checks.filter(
      x => x.kind === 'checkrun' && CHECKRUN_FAILURE_CONCLUSIONS.has(x.conclusion.toUpperCase()),
    )) {
      if (!c.detailsUrl) continue;
      const ids = parseRunJobIds(c.detailsUrl);
      if (!ids) {
        log(`\n# ${c.label}\n(no actions run/job ids in detailsUrl)\n`);
        failedLogs.push({ body: '(no actions run/job ids in detailsUrl)', label: c.label });
        continue;
      }
      const checkLog = run('gh', ['run', 'view', ids.runId, '--job', ids.jobId, '--log-failed'], {
        silent: true,
      });
      log(`\n# ${c.label}\n`);
      if (checkLog.code !== 0) {
        log('(failed to fetch log)\n');
        failedLogs.push({ body: '(failed to fetch log)', label: c.label });
        continue;
      }
      const trimmed = tailLines(checkLog.stdout, args.logLines);
      log(trimmed.length > 0 ? trimmed + '\n' : '(empty)\n');
      failedLogs.push({ body: trimmed.length > 0 ? trimmed : '(empty)', label: c.label });
    }
  }

  const botReviewsOut: Array<{ author: string; preview: string[] }> = [];
  const openThreadsOut: Array<{ author: string; line: null | number; path: string; preview: string[]; threadId: string }> = [];
  let outdatedOpen = 0;
  if (args.bots) {
    const repo = loadRepoNameWithOwner();
    log('\nBot review summary:\n');
    const botUserSet = new Set(args.botUsers.map(normalizeBotLogin));
    const isBotAuthor = (login: string): boolean => botUserSet.has(normalizeBotLogin(login));

    const reviews = loadPullRequestReviews(repo, args.prNumber);
    const botReviews = reviews.filter(
      r =>
        isBotAuthor(r.author.login) &&
        r.bodyText.trim().length > 0 &&
        !isMetaComment(r.author.login, r.bodyText),
    );
    if (botReviews.length === 0) {
      log('- (no bot PR reviews)\n');
    } else {
      for (const r of botReviews.slice(-10)) {
        const preview = firstNonEmptyLines(cleanBodyText(r.bodyText), args.botBodyLines);
        botReviewsOut.push({ author: r.author.login, preview });
        writeBodyPreview({
          body: cleanBodyText(r.bodyText),
          bodyLines: args.botBodyLines,
          header: `- ${r.author.login}: `,
          indent: '    ',
          log,
        });
      }
    }

    const threads = loadPullRequestReviewThreads(repo, args.prNumber);
    const botThreads = threads
      .map(t => ({
        botComments: t.comments.nodes.filter(
          c =>
            isBotAuthor(c.author.login) &&
            c.bodyText.trim().length > 0 &&
            !isMetaComment(c.author.login, c.bodyText),
        ),
        id: t.id,
        isOutdated: t.isOutdated,
        isResolved: t.isResolved,
      }))
      .filter(t => t.botComments.length > 0);

    const openBotThreads = botThreads.filter(t => !t.isResolved && !t.isOutdated);
    const outdatedBotThreads = botThreads.filter(t => !t.isResolved && t.isOutdated);
    outdatedOpen = outdatedBotThreads.length;

    if (outdatedBotThreads.length > 0) {
      log(`- ${outdatedBotThreads.length} outdated open bot thread(s) (code changed since comment)\n`);
    }

    if (openBotThreads.length === 0) {
      log('- (no unresolved bot inline threads)\n');
    } else {
      log('- Unresolved inline threads:\n');
      for (const t of openBotThreads.slice(0, 25)) {
        for (const c of t.botComments.slice(-2)) {
          const loc = `${c.path}:${String(c.line ?? c.originalLine ?? 1)}`;
          const preview = firstNonEmptyLines(cleanBodyText(c.bodyText), args.botBodyLines);
          openThreadsOut.push({
            author: c.author.login,
            line: c.line ?? c.originalLine ?? 1,
            path: c.path,
            preview,
            threadId: t.id,
          });
          writeBodyPreview({
            body: cleanBodyText(c.bodyText),
            bodyLines: args.botBodyLines,
            header: `  - ${t.id} ${c.author.login} ${loc}: `,
            indent: '      ',
            log,
          });
        }
      }
      if (openBotThreads.length > 25) log(`  - (+${openBotThreads.length - 25} more)\n`);
    }
  }

  if (args.json) {
    process.stdout.write(
      JSON.stringify(
        {
          bots: {
            enabled: args.bots,
            openThreads: openThreadsOut,
            outdatedOpen,
            reviews: botReviewsOut,
          },
          checks: {
            failedLogs,
            items: checks,
            summary,
          },
          command: 'triage',
          configPath: args.configPath,
          events,
          exitCode: summary.failed > 0 || summary.other > 0 ? 1 : summary.pending > 0 ? 2 : 0,
          pr,
        },
        null,
        2,
      ) + '\n',
    );
  }

  if (summary.failed > 0 || summary.other > 0) process.exit(1);
  if (summary.pending > 0) process.exit(2);
}

function parseArgs(argv: string[]): TriageArgs | null {
  const args = argv.filter(a => a !== '--');
  const configPath = readOptionalStringFlag(args, '--config');
  const json = args.includes('--json');
  const loaded = loadConfig({ cwd: process.cwd(), explicitPath: configPath });

  const flagsWithValues = new Set(['--bot-body-lines', '--bot-users', '--config', '--log-lines']);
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

  const defaultLogs = loaded.config.triage.includeFailedLogs;
  const logs = args.includes('--logs') ? true : args.includes('--no-logs') ? false : defaultLogs;
  const defaultBots = loaded.config.bots.enabled;
  const bots = args.includes('--no-bots') ? false : defaultBots;

  const botBodyLines = readIntFlag(args, '--bot-body-lines', loaded.config.triage.bodyLines);
  const logLines = readIntFlag(args, '--log-lines', loaded.config.triage.logLines);
  const botUsersCsv = readStringFlag(args, '--bot-users', loaded.config.bots.users.join(','));
  const botUsers = parseBotUsersCsv(botUsersCsv);
  if (botUsers.length === 0) return null;

  const allowedFlags = new Set([
    '--bot-body-lines',
    '--bot-users',
    '--config',
    '--json',
    '--log-lines',
    '--logs',
    '--no-bots',
    '--no-logs',
  ]);
  for (const a of args) {
    if (!a.startsWith('-')) continue;
    if (!allowedFlags.has(a)) return null;
  }

  return { botBodyLines, bots, botUsers, configPath: loaded.path, json, logLines, logs, prNumber };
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
      'Usage: prx triage <pr-number> [--logs|--no-logs] [--log-lines N] [--no-bots] [--bot-users csv] [--bot-body-lines N] [--config path] [--json]',
      '',
      'Summarizes PR state, checks, and bot feedback (Codex/CodeRabbit/Cursor/Sentry).',
      '  --bot-body-lines <n>  Max non-empty lines per bot comment/review preview (default: 12).',
      'Exit code: 0 (all green), 1 (failures), 2 (pending).',
      '',
    ].join('\n'),
  );
  process.exit(2);
}

function writeBodyPreview(args: {
  body: string;
  bodyLines: number;
  header: string;
  indent: string;
  log: (line: string) => void;
}): void {
  const preview = firstNonEmptyLines(args.body, args.bodyLines);
  const firstLine = preview.at(0) ?? '(empty)';
  args.log(`${args.header}${firstLine}\n`);
  for (const line of preview.slice(1)) {
    args.log(`${args.indent}${line}\n`);
  }
}
