# Contributing

## Development

Requirements:

- Node `>=20`
- `pnpm`
- `gh` only if you want to run the CLI against real repositories

Local workflow:

```bash
pnpm install
pnpm test
pnpm build
pnpm pack --dry-run
```

## Change Discipline

- keep CLI behavior changes explicit
- preserve exit code semantics unless intentionally making a breaking change
- treat `--json` output as a public automation contract
- add or update tests for any command, config, or contract change

## Pull Requests

- describe the user-visible contract change
- include verification evidence
- call out any JSON schema, exit code, or config precedence changes
