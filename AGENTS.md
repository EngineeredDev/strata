# AGENTS.md

## Architecture

Keep the dependency graph acyclic and pointing downward through these layers:

1. `src/model.ts`: shared types and `StrataError`. Imports nothing.
2. `src/text.ts`, `src/stacks.ts`, `src/output.ts`, `src/proc.ts`: pure and leaf helpers. Import only `model.ts` and each other.
3. `src/repo.ts`, `src/config.ts`, `src/github.ts`: git, config, and GitHub API clients. `config.ts` uses `repo.ts`; `github.ts` does not import `repo.ts` or `config.ts`.
4. `src/context.ts`: wires `Repo`, config, `GitHub`, `Out`, and `Ui` into `Ctx` and `LocalCtx`.
5. `src/state.ts` (the stack state in `.git/strata/stacks.json`) and `src/publish.ts` (publish planning and execution). Independent of each other.
6. `src/resolve.ts` (a stack's branches and commits, uses `state.ts`), `src/restack.ts` (rebasing branches onto each other, uses `state.ts`), and `src/sync.ts` (uses `resolve.ts`, `restack.ts`, and `state.ts`; sits below `commands/` because `strata continue` resumes it).
7. `src/commands/*.ts`: one module per group of commands. Commands do not import each other or the entry points.
8. `src/ui.ts` (the Clack `Out` and `Ui`) and `src/cli.ts` (the entry point, with commander and `@bomb.sh/tab`). Only these import `@clack/prompts`; commands ask through `ctx.ui` so they run without a terminal in tests.

## TypeScript & Runtime

- Node 24 runs the `.ts` files directly by stripping types. Stick to erasable syntax (`erasableSyntaxOnly`), `verbatimModuleSyntax`, and explicit `.ts` extensions on relative imports.
- Every dependency is a devDependency bundled into `dist/strata.js` by `tsdown`.

## Verification

Run `npm run ci` after edits (`tsc`, `oxlint`, `oxfmt --check`, and `vitest` against an in-process fake GitHub). Run `npm run fmt` to format with `oxfmt`.
