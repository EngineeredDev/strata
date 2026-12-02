// `strata diff`: what changed in a branch since the last submit, which is what
// reviewers will see as new when it is submitted again. Changes that came
// from the branches below (a rebase) are left out: the old diff is moved onto
// the branch's new base first, and compared with the branch as it is now.
// The command line runs the git command this returns, so git's pager and
// colors work as usual.

import type { LocalCtx } from "../context.ts"
import { StrataError } from "../model.ts"
import { resolveStack } from "../resolve.ts"
import { readState, stackOf } from "../state.ts"

export interface DiffOptions {
  /** Compare commit by commit with `git range-diff` */
  commits?: boolean
}

export interface DiffResult {
  branch: string
  /** "full": never submitted, so all of it. "interdiff": changes to its own
   * diff since the last submit. "range": commit by commit. */
  kind: "full" | "interdiff" | "range"
  /** The git command to run, without `git` */
  args: string[]
  /** Nothing changed since the last submit */
  empty: boolean
  note: string
}

export async function diff(
  ctx: LocalCtx,
  name: string | undefined,
  options: DiffOptions = {},
): Promise<DiffResult> {
  const { repo } = ctx
  const state = await readState(repo)
  const { stack, index, branch } = await stackOf(repo, state, name)
  if (index === null)
    throw new StrataError("usage", `Name a branch of the stack: \`strata diff <branch>\`.`)
  const { branches } = await resolveStack(ctx, stack)
  const resolved = branches[index]
  if (resolved.commit === null) {
    throw new StrataError("branch_missing", `\`${branch}\` no longer exists.`, { branch })
  }
  const tip = resolved.commit
  const base =
    resolved.base ??
    (index > 0 && branches[index - 1].commit !== null
      ? await repo.mergeBase(branches[index - 1].commit!, tip)
      : null)
  if (base === null) {
    throw new StrataError(
      "not_a_line",
      `Could not find where \`${branch}\`'s own commits start.`,
    )
  }
  const { pushed, pushedBase } = resolved.entry
  const tipTree = await repo.tree(tip)
  if (pushed === undefined || pushedBase === undefined) {
    return {
      branch,
      kind: "full",
      args: ["diff", base, tip],
      empty: (await repo.tree(base)) === tipTree,
      note: `\`${branch}\` has not been submitted, so this is all of it.`,
    }
  }
  const [pushedTree, pushedBaseTree] = await Promise.all([
    repo.treeIfPresent(pushed),
    repo.treeIfPresent(pushedBase),
  ])
  if (pushedTree === null || pushedBaseTree === null) {
    throw new StrataError(
      "git",
      `The commit the last submit pushed for \`${branch}\` is no longer in this repository.`,
    )
  }
  const range = (note: string): DiffResult => ({
    branch,
    kind: "range",
    args: ["range-diff", `${pushedBase}..${pushed}`, `${base}..${tip}`],
    empty: pushed === tip,
    note,
  })
  if (options.commits) return range(`\`${branch}\`'s commits then and now.`)
  const moved = await repo.mergeTrees(pushedBaseTree, await repo.tree(base), pushedTree)
  if (moved === null) {
    return range(
      `The submitted version of \`${branch}\` conflicts with its new base, so this compares commit by commit.`,
    )
  }
  return {
    branch,
    kind: "interdiff",
    args: ["diff", moved, tipTree],
    empty: moved === tipTree,
    note:
      moved === tipTree
        ? `\`${branch}\`'s own changes are as they were at the last submit.`
        : `What changed in \`${branch}\` since the last submit, without changes from below.`,
  }
}
