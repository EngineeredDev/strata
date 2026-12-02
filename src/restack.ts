// Rebasing a stack's branches so each sits on the one below it, one branch at
// a time with `git rebase --onto`. Each branch remembers the commit it was last
// rebased onto (its `base`), so after a branch below is amended, only the
// branch's own commits move. A conflict leaves the rebase stopped, as git
// does, and `strata continue` picks up where it stopped.

import type { LocalCtx } from "./context.ts"
import { StrataError } from "./model.ts"
import { writeState, type BranchEntry, type Operation, type State } from "./state.ts"

/** Refuse when a rebase is already stopped, or tracked files have changes */
export async function assertCanRebase(ctx: LocalCtx): Promise<void> {
  if (ctx.repo.rebaseInProgress()) {
    throw new StrataError(
      "rebase_in_progress",
      "A rebase is in progress. Finish it with `strata continue` (after resolving conflicts and `git add`), or stop it with `strata abort`.",
      { fix: ["strata continue", "strata abort"] },
    )
  }
  if (await ctx.repo.isDirty()) {
    throw new StrataError(
      "dirty",
      "You have uncommitted changes. Commit them, or stash them with `git stash`, and run this again.",
    )
  }
}

/** Where the bottom branch goes, for `sync` */
export interface BottomMove {
  /** The commit the bottom branch moves onto */
  onto: string
  /** Its own commits are those above this commit */
  upstream: string
}

/**
 * Rebase `entries`, bottom first, so each sits on the tip of the one below.
 * The bottom one moves only with `bottom`. The state is written after each
 * branch. On a conflict, the rebase stays stopped, `operation` is recorded
 * for `strata continue`, and this throws. Afterwards it checks out
 * `operation.returnTo` again when that still exists.
 */
export async function restackEntries(
  ctx: LocalCtx,
  state: State,
  entries: BranchEntry[],
  operation: Operation,
  bottom?: BottomMove,
): Promise<string[]> {
  const { repo, out } = ctx
  const rebased: string[] = []
  let below: string | null = null
  for (const [i, entry] of entries.entries()) {
    const tip = await repo.branchCommit(entry.name)
    if (tip === null) {
      throw new StrataError(
        "branch_missing",
        `${entry.name} no longer exists. Remove it from the stack with \`strata remove ${entry.name}\`.`,
        { branch: entry.name },
      )
    }
    const onto = i === 0 ? (bottom?.onto ?? null) : below
    below = tip
    if (onto === null) continue
    if (await repo.isAncestor(onto, tip)) {
      entry.base = onto
      continue
    }
    const upstream =
      i === 0 && bottom !== undefined
        ? bottom.upstream
        : entry.base !== null && (await repo.isAncestor(entry.base, tip))
          ? entry.base
          : ((await repo.mergeBase(onto, tip)) ?? onto)
    const label = i === 0 ? "the main branch" : `\`${entries[i - 1].name}\``
    const outcome = await repo.rebaseOnto(onto, upstream, entry.name)
    if (!outcome.ok) {
      state.operation = operation
      await writeState(repo, state)
      const conflicts = outcome.output
        .split("\n")
        .filter((line) => line.startsWith("CONFLICT"))
      throw new StrataError(
        "conflicts",
        [
          `Conflict while moving \`${entry.name}\` onto ${label}.`,
          ...conflicts,
          "Resolve the conflicts and `git add` the files, then run `strata continue`. To stop, run `strata abort`.",
        ].join("\n"),
        { branch: entry.name, fix: ["strata continue", "strata abort"] },
      )
    }
    entry.base = onto
    below = (await repo.branchCommit(entry.name))!
    rebased.push(entry.name)
    out.line("⤴️", `Moved \`${entry.name}\` onto ${label}`)
    await writeState(repo, state)
  }
  delete state.operation
  await writeState(repo, state)
  await returnTo(ctx, operation.returnTo)
  return rebased
}

/** Check out `branch` again if it exists and is not checked out */
export async function returnTo(ctx: LocalCtx, branch: string | null): Promise<void> {
  if (branch === null) return
  if ((await ctx.repo.currentBranch()) === branch) return
  if ((await ctx.repo.branchCommit(branch)) === null) return
  await ctx.repo.switchTo(branch)
}
