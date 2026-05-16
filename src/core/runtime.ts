import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = fileURLToPath(import.meta.url);

export function runSelf(
  args: string[],
  opts?: { capture?: boolean },
): { code: number; stderr: string; stdout: string } {
  const sourceMode = HERE.endsWith('.ts');
  const cliEntry = fileURLToPath(
    new URL(sourceMode ? '../cli/main.ts' : '../cli/main.js', import.meta.url),
  );
  const command = process.execPath;
  const commandArgs = sourceMode
    ? ['--import', require.resolve('tsx'), cliEntry, ...args]
    : [cliEntry, ...args];
  const capture = opts?.capture ?? true;
  const result = spawnSync(command, commandArgs, {
    encoding: capture ? 'utf8' : undefined,
    env: process.env,
    stdio: capture ? 'pipe' : 'inherit',
  });

  return {
    code: result.status ?? 1,
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
  };
}
