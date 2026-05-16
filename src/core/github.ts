import { spawnSync } from 'node:child_process';

export type CmdResult = {
  code: number;
  stderr: string;
  stdout: string;
};

export type NormalizedCheck = {
  conclusion: string;
  detailsUrl?: null | string;
  kind: 'checkrun' | 'status';
  label: string;
  status: string;
  workflowName?: null | string;
};

export type PullRequestCommentNode = {
  author: { login: string } | null;
  body: string;
  createdAt: string;
};

export type PullRequestCommentsPage = {
  nodes: PullRequestCommentNode[];
  pageInfo: { hasPreviousPage: boolean; startCursor: null | string };
};

export type PullRequestView = {
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  mergeable: string;
  mergeStateStatus: string;
  number: number;
  reviewDecision?: null | string;
  state: string;
  statusCheckRollup?: Array<{
    __typename?: string;
    conclusion?: null | string;
    context?: null | string;
    description?: null | string;
    detailsUrl?: null | string;
    name?: null | string;
    state?: null | string;
    status?: null | string;
    targetUrl?: null | string;
    workflowName?: null | string;
  }>;
  title: string;
  url: string;
};

export type RepoName = { owner: string; repo: string };

export type ReviewNode = {
  author: { login: string };
  bodyText: string;
  state?: string;
  submittedAt?: null | string;
};

export type ReviewThreadComment = {
  author: { login: string };
  bodyText: string;
  createdAt?: string;
  id: string;
  line: null | number;
  originalLine: null | number;
  path: string;
};

export type ReviewThreadNode = {
  comments: { nodes: ReviewThreadComment[] };
  id: string;
  isOutdated: boolean;
  isResolved: boolean;
};

type LoadOptions = {
  failOnError?: boolean;
};

type PullRequestCommentNodeOrNull = null | PullRequestCommentNode;

export const DEFAULT_BOT_USERS = [
  'chatgpt-codex-connector',
  'coderabbitai',
  'coderabbitai[bot]',
  'cursor',
  'sentry',
] as const;

export const DEFAULT_BOT_USERS_CSV = DEFAULT_BOT_USERS.join(',');

export const DEFAULT_IGNORE_PENDING_CONTEXTS_CSV = 'none';

export const CHECKRUN_FAILURE_CONCLUSIONS = new Set([
  'ACTION_REQUIRED',
  'CANCELLED',
  'ERROR',
  'FAILURE',
  'STALE',
  'STARTUP_FAILURE',
  'TIMED_OUT',
]);

type MetaFilter = (login: string, body: string) => boolean;

const DEFAULT_META_FILTERS: MetaFilter[] = [
  (login, body) =>
    normalizeBotLogin(login) === 'coderabbitai' &&
    body.includes('<!-- This is an auto-generated comment'),
  (login, body) =>
    normalizeBotLogin(login) === 'coderabbitai' &&
    (body.includes('<!-- This is an auto-generated comment: summarize by coderabbit.ai -->') ||
      body.includes('<!-- This is an auto-generated comment: release notes by coderabbit.ai -->') ||
      body.includes('<!-- tips_start -->')),
  (login, body) =>
    normalizeBotLogin(login) === 'copilot-pull-request-reviewer' &&
    body.includes('Pull request overview'),
  (login, body) =>
    normalizeBotLogin(login) === 'cursor' &&
    body.startsWith('Cursor Bugbot has reviewed your changes'),
  (login, body) =>
    ['sonarcloud', 'sonarqube-cloud-us', 'sonarqubecloud'].includes(normalizeBotLogin(login)) &&
    body.includes('Quality Gate'),
];

export function cleanBodyText(body: string): string {
  if (!body) return body;
  let cleaned = body;
  cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, '');
  cleaned = cleaned.replace(
    /<details>\s*<summary>\s*Additional Locations[\s\S]*?<\/details>/gi,
    '',
  );
  cleaned = cleaned.replace(/<p>\s*<a [^>]*cursor\.com[\s\S]*?<\/p>/gi, '');
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n');
  return cleaned.trim();
}

export function firstNonEmptyLine(s: string): null | string {
  for (const l of s.replaceAll('\r\n', '\n').split('\n')) {
    const t = l.trim();
    if (t.length > 0) return t;
  }
  return null;
}

export function firstNonEmptyLines(s: string, maxLines: number): string[] {
  if (!Number.isFinite(maxLines) || maxLines <= 0) return [];
  const out: string[] = [];
  for (const line of s.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    out.push(trimmed);
    if (out.length >= maxLines) break;
  }
  return out;
}

export function isMetaComment(login: string, body: string): boolean {
  if (!body) return false;
  return DEFAULT_META_FILTERS.some(filter => filter(login, body));
}

export function loadPrEyesFromBots(repo: RepoName, prNumber: number, botUsers: string[]): string[] {
  const query = [
    'query($owner:String!,$repo:String!,$number:Int!){',
    'repository(owner:$owner,name:$repo){',
    'pullRequest(number:$number){',
    'reactions(first:100,content:EYES){nodes{user{login}}}',
    'comments(last:100){nodes{reactions(first:10,content:EYES){nodes{user{login}}}}}',
    '}',
    '}',
    '}',
  ].join('');

  type EyesNode = { user: { login: string } };

  const res = run(
    'gh',
    [
      'api',
      'graphql',
      '-f',
      `query=${query}`,
      '-F',
      `owner=${repo.owner}`,
      '-F',
      `repo=${repo.repo}`,
      '-F',
      `number=${prNumber}`,
    ],
    { silent: true },
  );
  if (res.code !== 0) return [];

  const parsed = safeJson<{
    data?: {
      repository?: {
        pullRequest?: {
          comments?: { nodes?: Array<{ reactions?: { nodes?: EyesNode[] } }> };
          reactions?: { nodes?: EyesNode[] };
        };
      };
    };
  }>(res.stdout);

  const pr = parsed?.data?.repository?.pullRequest;
  const bodyEyes = pr?.reactions?.nodes ?? [];
  const commentEyes = (pr?.comments?.nodes ?? []).flatMap(c => c.reactions?.nodes ?? []);

  const allLogins = new Set(
    [...bodyEyes, ...commentEyes].filter(n => n.user?.login).map(n => n.user.login),
  );
  const normalizedBotSet = new Set(botUsers.map(normalizeBotLogin));

  return [...allLogins].filter(login => normalizedBotSet.has(normalizeBotLogin(login)));
}

export function loadPullRequest(prNumber: number): PullRequestView {
  const res = run(
    'gh',
    [
      'pr',
      'view',
      String(prNumber),
      '--json',
      [
        'number',
        'title',
        'url',
        'state',
        'isDraft',
        'headRefName',
        'baseRefName',
        'headRefOid',
        'mergeable',
        'mergeStateStatus',
        'reviewDecision',
        'statusCheckRollup',
      ].join(','),
    ],
    { silent: true },
  );
  if (res.code !== 0) {
    process.stderr.write('ERROR: gh pr view failed.\n');
    process.exit(1);
  }
  const parsed = safeJson<PullRequestView>(res.stdout);
  if (!parsed) {
    process.stderr.write('ERROR: Failed to parse PR JSON.\n');
    process.exit(1);
  }
  return parsed;
}

export function loadPullRequestCommentsPage(
  repo: RepoName,
  prNumber: number,
  cursor: null | string,
  options?: LoadOptions,
): PullRequestCommentsPage {
  const query = [
    'query($owner:String!,$repo:String!,$number:Int!,$cursor:String){',
    'repository(owner:$owner,name:$repo){',
    'pullRequest(number:$number){',
    'comments(last:100,before:$cursor){pageInfo{hasPreviousPage startCursor} nodes{author{login} body createdAt}}',
    '}',
    '}',
    '}',
  ].join('');

  const args = [
    'api',
    'graphql',
    '-f',
    `query=${query}`,
    '-F',
    `owner=${repo.owner}`,
    '-F',
    `repo=${repo.repo}`,
    '-F',
    `number=${prNumber}`,
  ];
  if (cursor) args.push('-F', `cursor=${cursor}`);

  const res = run('gh', args, { silent: true });
  if (res.code !== 0) {
    if (options?.failOnError) {
      process.stderr.write('ERROR: Failed to load PR comments via GitHub GraphQL.\n');
      process.exit(1);
    }
    return { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } };
  }

  const parsed = safeJson<{
    data?: {
      repository?: {
        pullRequest?: {
          comments?: {
            nodes?: PullRequestCommentNodeOrNull[];
            pageInfo?: { hasPreviousPage?: boolean; startCursor?: null | string };
          };
        };
      };
    };
  }>(res.stdout);
  if (!parsed) {
    if (options?.failOnError) {
      process.stderr.write('ERROR: Failed to parse PR comments JSON.\n');
      process.exit(1);
    }
    return { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } };
  }

  const comments = parsed?.data?.repository?.pullRequest?.comments;
  return {
    nodes: (comments?.nodes ?? []).filter((node): node is PullRequestCommentNode => node !== null),
    pageInfo: {
      hasPreviousPage: comments?.pageInfo?.hasPreviousPage === true,
      startCursor: comments?.pageInfo?.startCursor ?? null,
    },
  };
}

export function loadPullRequestReviews(
  repo: RepoName,
  prNumber: number,
  options?: LoadOptions,
): ReviewNode[] {
  const query = [
    'query($owner:String!,$repo:String!,$number:Int!){',
    'repository(owner:$owner,name:$repo){',
    'pullRequest(number:$number){',
    'reviews(last:50){nodes{author{login} bodyText state submittedAt}}',
    '}',
    '}',
    '}',
  ].join('');

  const res = run(
    'gh',
    [
      'api',
      'graphql',
      '-f',
      `query=${query}`,
      '-F',
      `owner=${repo.owner}`,
      '-F',
      `repo=${repo.repo}`,
      '-F',
      `number=${prNumber}`,
    ],
    { silent: true },
  );
  if (res.code !== 0) {
    if (options?.failOnError) {
      process.stderr.write('ERROR: Failed to load PR reviews via GitHub GraphQL.\n');
      process.exit(1);
    }
    return [];
  }

  const parsed = safeJson<{
    data?: {
      repository?: {
        pullRequest?: { reviews?: { nodes?: ReviewNode[] } };
      };
    };
  }>(res.stdout);

  return parsed?.data?.repository?.pullRequest?.reviews?.nodes ?? [];
}

export function loadPullRequestReviewThreads(
  repo: RepoName,
  prNumber: number,
  options?: LoadOptions,
): ReviewThreadNode[] {
  const query = [
    'query($owner:String!,$repo:String!,$number:Int!,$cursor:String){',
    'repository(owner:$owner,name:$repo){',
    'pullRequest(number:$number){',
    'reviewThreads(first:50,after:$cursor){',
    'pageInfo{hasNextPage endCursor}',
    'nodes{',
    'id isResolved isOutdated ',
    'comments(first:100){',
    'pageInfo{hasNextPage endCursor}',
    'nodes{id author{login} bodyText createdAt path line originalLine}',
    '}',
    '}',
    '}',
    '}',
    '}',
    '}',
  ].join('');

  type InlineThreadNode = {
    comments?: {
      nodes?: ReviewThreadComment[];
      pageInfo?: { endCursor?: null | string; hasNextPage?: boolean };
    };
    id: string;
    isOutdated: boolean;
    isResolved: boolean;
  };

  const allThreads: InlineThreadNode[] = [];
  let cursor: null | string = null;

  for (let page = 0; page < 20; page += 1) {
    const args = [
      'api',
      'graphql',
      '-f',
      `query=${query}`,
      '-F',
      `owner=${repo.owner}`,
      '-F',
      `repo=${repo.repo}`,
      '-F',
      `number=${prNumber}`,
    ];
    if (cursor) args.push('-F', `cursor=${cursor}`);

    const res = run('gh', args, { silent: true });
    if (res.code !== 0) {
      if (options?.failOnError) {
        process.stderr.write('ERROR: Failed to load PR review threads via GitHub GraphQL.\n');
        process.exit(1);
      }
      return [];
    }

    const parsed = safeJson<{
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              nodes?: InlineThreadNode[];
              pageInfo?: {
                endCursor?: null | string;
                hasNextPage?: boolean;
              };
            };
          };
        };
      };
    }>(res.stdout);

    const threadsNode = parsed?.data?.repository?.pullRequest?.reviewThreads;
    allThreads.push(...(threadsNode?.nodes ?? []));

    const hasNextPage = threadsNode?.pageInfo?.hasNextPage === true;
    const endCursor = threadsNode?.pageInfo?.endCursor ?? null;
    if (!hasNextPage || !endCursor) {
      cursor = null;
      break;
    }
    cursor = endCursor;
  }

  if (cursor !== null && options?.failOnError) {
    process.stderr.write('ERROR: Review threads pagination limit exceeded (20 pages).\n');
    process.exit(1);
  }

  return allThreads
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(thread => {
      let comments = (thread.comments?.nodes ?? []).sort(compareReviewThreadComments);

      if (thread.comments?.pageInfo?.hasNextPage === true && thread.comments.pageInfo.endCursor) {
        const overflow = loadReviewThreadCommentsFrom(
          thread.id,
          thread.comments.pageInfo.endCursor,
          options,
        );
        comments = [...comments, ...overflow].sort(compareReviewThreadComments);
      }

      return {
        comments: { nodes: comments },
        id: thread.id,
        isOutdated: thread.isOutdated,
        isResolved: thread.isResolved,
      };
    });
}

export function loadRepoNameWithOwner(): RepoName {
  const out = run('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
    silent: true,
  });
  if (out.code !== 0) {
    process.stderr.write('ERROR: gh repo view failed.\n');
    process.exit(1);
  }
  const raw = out.stdout.trim();
  const idx = raw.indexOf('/');
  if (idx <= 0 || idx >= raw.length - 1) {
    process.stderr.write('ERROR: Unexpected repo nameWithOwner shape.\n');
    process.exit(1);
  }
  return { owner: raw.slice(0, idx), repo: raw.slice(idx + 1) };
}

export function mustOk(cmd: string, args: string[], err: string): void {
  const r = run(cmd, args, { silent: true });
  if (r.code === 0) return;
  process.stderr.write(err);
  process.exit(1);
}

export function normalizeBotLogin(login: string): string {
  return login.replace(/\[bot\]$/i, '').toLowerCase();
}

export function normalizeChecks(nodes: PullRequestView['statusCheckRollup']): NormalizedCheck[] {
  const out: NormalizedCheck[] = [];
  for (const n of nodes ?? []) {
    const status = typeof n.status === 'string' && n.status.trim().length > 0 ? n.status : null;
    const conclusion =
      typeof n.conclusion === 'string' && n.conclusion.trim().length > 0 ? n.conclusion : null;
    const state = typeof n.state === 'string' && n.state.trim().length > 0 ? n.state : null;

    if (n.__typename === 'CheckRun' || n.name) {
      out.push({
        conclusion: conclusion ?? (status === 'COMPLETED' ? 'UNKNOWN' : 'PENDING'),
        detailsUrl: n.detailsUrl ?? null,
        kind: 'checkrun',
        label: n.workflowName
          ? `${n.workflowName} / ${n.name ?? 'CheckRun'}`
          : (n.name ?? 'CheckRun'),
        status: status ?? 'UNKNOWN',
        workflowName: n.workflowName ?? null,
      });
      continue;
    }
    if (n.__typename === 'StatusContext' || n.context) {
      out.push({
        conclusion: state ?? 'UNKNOWN',
        detailsUrl: n.targetUrl ?? null,
        kind: 'status',
        label: n.context ?? 'StatusContext',
        status: 'COMPLETED',
        workflowName: null,
      });
    }
  }
  return out;
}

export function parseBotUsersCsv(raw: string): string[] {
  const parsed = raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return [...new Set(parsed)];
}

export function parseRunJobIds(detailsUrl: string): { jobId: string; runId: string } | null {
  const m = detailsUrl.match(/\/actions\/runs\/(\d+)\/job\/(\d+)/);
  if (!m?.[1] || !m[2]) return null;
  return { jobId: m[2], runId: m[1] };
}

export function renderChecks(checks: NormalizedCheck[]): string[] {
  return checks
    .slice()
    .sort((a, b) => a.label.localeCompare(b.label))
    .map(
      c =>
        `${c.label}: ${c.conclusion}${c.status && c.status !== 'COMPLETED' ? ` (${c.status})` : ''}`,
    );
}

export function run(
  cmd: string,
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string>; silent?: boolean },
): CmdResult {
  const res = spawnSync(cmd, args, {
    cwd: opts?.cwd,
    encoding: 'utf8',
    env: opts?.env ? { ...process.env, ...opts.env } : process.env,
  });
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  const code = res.status ?? 1;
  if (!opts?.silent) {
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
  }
  return { code, stderr, stdout };
}

export function safeJson<T>(raw: string): null | T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, ms);
  });
}

export function summarizeChecks(checks: NormalizedCheck[]): {
  failed: number;
  other: number;
  pending: number;
  success: number;
} {
  let success = 0;
  let pending = 0;
  let failed = 0;
  let other = 0;
  for (const c of checks) {
    const conclusion = c.conclusion.toUpperCase();
    const status = c.status.toUpperCase();

    if (status !== 'COMPLETED' || conclusion === 'PENDING' || conclusion === 'EXPECTED') {
      pending += 1;
      continue;
    }

    if (conclusion === 'SUCCESS' || conclusion === 'NEUTRAL' || conclusion === 'SKIPPED') {
      success += 1;
      continue;
    }

    if (CHECKRUN_FAILURE_CONCLUSIONS.has(conclusion)) {
      failed += 1;
      continue;
    }

    other += 1;
  }

  return { failed, other, pending, success };
}

export function detectCodeRabbitRateLimit(
  repo: RepoName,
  prNumber: number,
): { commentCreatedAt: string; retryAfterSec: number } | null {
  const page = loadPullRequestCommentsPage(repo, prNumber, null);

  let best: PullRequestCommentNode | null = null;
  let bestTs = -Infinity;
  for (const c of page.nodes) {
    if (!c.author || normalizeBotLogin(c.author.login) !== 'coderabbitai') continue;
    if (!c.body.includes('rate limited by coderabbit.ai')) continue;
    const ts = Date.parse(c.createdAt);
    if (Number.isFinite(ts) && ts > bestTs) {
      best = c;
      bestTs = ts;
    }
  }
  if (!best) return null;

  const match = best.body.match(
    /wait \*\*(?:(\d+)\s*minutes?\s*and\s*)?(\d+)\s*seconds?\*\*/i,
  );
  if (!match) return null;

  const minutes = match[1] ? parseInt(match[1], 10) : 0;
  const seconds = match[2] ? parseInt(match[2], 10) : 0;
  const totalWaitSec = minutes * 60 + seconds;

  const elapsedSec = (Date.now() - bestTs) / 1000;
  const remainingSec = Math.max(0, totalWaitSec - elapsedSec);

  return { commentCreatedAt: best.createdAt, retryAfterSec: Math.ceil(remainingSec) };
}

export function pushEmptyCommitViaApi(repo: RepoName, prNumber: number): boolean {
  const pr = loadPullRequest(prNumber);
  const headSha = pr.headRefOid;
  const branch = pr.headRefName;

  const treeResult = run(
    'gh',
    [
      'api',
      `repos/${repo.owner}/${repo.repo}/git/commits/${headSha}`,
      '--jq',
      '.tree.sha',
    ],
    { silent: true },
  );
  if (treeResult.code !== 0) return false;
  const treeSha = treeResult.stdout.trim();
  if (!treeSha) return false;

  const commitResult = run(
    'gh',
    [
      'api',
      `repos/${repo.owner}/${repo.repo}/git/commits`,
      '-f',
      'message=chore: trigger coderabbit review',
      '-f',
      `tree=${treeSha}`,
      '-f',
      `parents[]=${headSha}`,
      '--jq',
      '.sha',
    ],
    { silent: true },
  );
  if (commitResult.code !== 0) return false;
  const newSha = commitResult.stdout.trim();
  if (!newSha) return false;

  const updateResult = run(
    'gh',
    [
      'api',
      `repos/${repo.owner}/${repo.repo}/git/refs/heads/${branch}`,
      '-X',
      'PATCH',
      '-f',
      `sha=${newSha}`,
    ],
    { silent: true },
  );
  return updateResult.code === 0;
}

export function tailLines(s: string, maxLines: number): string {
  const lines = s.replaceAll('\r\n', '\n').split('\n');
  if (lines.length <= maxLines) return s.trimEnd();
  return lines.slice(-maxLines).join('\n').trimEnd();
}

function compareReviewThreadComments(a: ReviewThreadComment, b: ReviewThreadComment): number {
  const aTs = a.createdAt ? Date.parse(a.createdAt) : NaN;
  const bTs = b.createdAt ? Date.parse(b.createdAt) : NaN;
  const aHasTs = Number.isFinite(aTs);
  const bHasTs = Number.isFinite(bTs);

  if (aHasTs && bHasTs && aTs !== bTs) return aTs - bTs;
  if (aHasTs && !bHasTs) return -1;
  if (!aHasTs && bHasTs) return 1;
  return a.id.localeCompare(b.id);
}

function loadReviewThreadCommentsFrom(
  threadId: string,
  startCursor: string,
  options?: LoadOptions,
): ReviewThreadComment[] {
  const query = [
    'query($threadId:ID!,$cursor:String){',
    'node(id:$threadId){',
    '... on PullRequestReviewThread {',
    'comments(first:100,after:$cursor){',
    'pageInfo{hasNextPage endCursor}',
    'nodes{id author{login} bodyText createdAt path line originalLine}',
    '}',
    '}',
    '}',
    '}',
  ].join('');

  const allComments: ReviewThreadComment[] = [];
  let cursor: null | string = startCursor;

  for (let page = 0; page < 20; page += 1) {
    const args = ['api', 'graphql', '-f', `query=${query}`, '-F', `threadId=${threadId}`];
    if (cursor) args.push('-F', `cursor=${cursor}`);

    const res = run('gh', args, { silent: true });
    if (res.code !== 0) {
      if (options?.failOnError) {
        process.stderr.write('ERROR: Failed to load review thread comments via GitHub GraphQL.\n');
        process.exit(1);
      }
      return allComments;
    }

    const parsed = safeJson<{
      data?: {
        node?: {
          comments?: {
            nodes?: ReviewThreadComment[];
            pageInfo?: {
              endCursor?: null | string;
              hasNextPage?: boolean;
            };
          };
        };
      };
    }>(res.stdout);

    const comments = parsed?.data?.node?.comments;
    allComments.push(...(comments?.nodes ?? []));

    const hasNextPage = comments?.pageInfo?.hasNextPage === true;
    const endCursor = comments?.pageInfo?.endCursor ?? null;
    if (!hasNextPage || !endCursor) return allComments;
    cursor = endCursor;
  }

  if (options?.failOnError) {
    process.stderr.write('ERROR: Review thread comments pagination limit exceeded (20 pages).\n');
    process.exit(1);
  }

  return allComments;
}
