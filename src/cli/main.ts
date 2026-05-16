#!/usr/bin/env tsx
import { main as gateMain } from '../core/gate.js';
import { main as triageMain } from '../core/triage.js';
import { main as watchMain } from '../core/watch.js';

const [command, ...rest] = process.argv.slice(2);

try {
  switch (command) {
    case '-h':
    case '--help':
      process.stdout.write(
        [
          'Usage: prx <command> <pr-number> [options]',
          '',
          'Commands:',
          '  watch   Blocking watcher for agents and humans',
          '  gate    Evaluate current PR status and blocking conditions',
          '  triage  Print actionable check and bot-review findings',
          '',
        ].join('\n'),
      );
      process.exit(0);
      break;
    case 'gate':
      await gateMain(rest);
      break;
    case 'triage':
      triageMain(rest);
      break;
    case 'watch':
      await watchMain(rest);
      break;
    default:
      process.stderr.write(
        [
          'Usage: prx <command> <pr-number> [options]',
          '',
          'Commands:',
          '  watch   Blocking watcher for agents and humans',
          '  gate    Evaluate current PR status and blocking conditions',
          '  triage  Print actionable check and bot-review findings',
          '',
        ].join('\n'),
      );
      process.exit(2);
  }
} catch (error) {
  process.stderr.write(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
