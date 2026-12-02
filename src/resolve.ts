// Local resolution of a stack against the repository: each branch's tip, the
// commit its own commits sit on, and those commits, with the problems that
// would stop a submit. Needs no GitHub.

import type { LocalCtx } from "./context.ts"
import type { Change, Config, ErrorCode } from "./model.ts"
import type { BranchEntry, Stack } from "./state.ts"
import { short, trunkName } from "./text.ts"

export interface Problem {
  code: ErrorCode
  branch: string
  message: string
}

/** One branch of a stack, resolved against the repository */
export interface ResolvedBranch {
  entry: BranchEntry
  /** The local tip, or null when the branch is gone */
  commit: string | null
  /** The commit its own commits sit on: the tip of the branch below, or for
   * the bottom one its merge base with main. null when not known. */
  base: string | null
  /** Its own commits, bottom first */
  changes: Change[]
}

/** The configuration of a stack: its own trunk, on the configured remote */
export const stackConfig = <C extends Pick<Config, "main" | "remote">>(
  config: C,
  stack: Stack,
): C => ({ ...config, main: stack.trunk })

/** "branch" in messages */
const name = (entry: BranchEntry) => `\`${entry.name}\``

/**
 * Resolve every branch of `stack`, bottom first. A branch that does not
 * contain the one below it needs a restack; a merge commit in a branch's own
 * commits makes them not a line; a branch without commits of its own has no
 * changes. Main is the remote-tracking branch, which this does not fetch.
 */
export async function resolveStack(
  ctx: LocalCtx,
  stack: Stack,
): Promise<{ branches: ResolvedBranch[]; problems: Problem[] }> {
  const { repo } = ctx
  const config = stackConfig(ctx.config, stack)
  const main = await repo.main(config)
  const problems: Problem[] = []
  const branches: ResolvedBranch[] = []
  let below: ResolvedBranch | null = null
  for (const entry of stack.branches) {
    const resolved: ResolvedBranch = { entry, commit: null, base: null, changes: [] }
    branches.push(resolved)
    const problem = (code: ErrorCode, message: string) =>
      problems.push({ code, branch: entry.name, message })
    resolved.commit = await repo.branchCommit(entry.name)
    if (resolved.commit === null) {
      problem(
        "branch_missing",
        `${name(entry)} no longer exists. Remove it from the stack with \`strata remove ${entry.name}\`.`,
      )
      below = resolved
      continue
    }
    if (below === null) {
      resolved.base = await repo.mergeBase(resolved.commit, main)
      if (resolved.base === null) {
        problem(
          "not_a_line",
          `${name(entry)} has no history in common with ${trunkName(config)}.`,
        )
      }
    } else if (below.commit !== null) {
      if (await repo.isAncestor(below.commit, resolved.commit)) resolved.base = below.commit
      else {
        problem(
          "needs_restack",
          `${name(entry)} is no longer on top of ${name(below.entry)}. Run \`strata rebase\`.`,
        )
      }
    }
    if (resolved.base !== null) {
      resolved.changes = await repo.commits(
        below === null ? main : resolved.base,
        resolved.commit,
      )
      const merge = resolved.changes.find((c) => c.parents.length !== 1)
      if (merge !== undefined) {
        problem(
          "not_a_line",
          `${name(entry)} has a merge commit (${short(merge.commit)}). strata needs each branch to be a line of commits: rebase instead of merging.`,
        )
        resolved.changes = []
      } else if (resolved.changes.length === 0) {
        problem("no_changes", `${name(entry)} has no commits of its own yet.`)
      } else if (resolved.changes[0].parents[0] !== resolved.base) {
        // Some of its commits are in main already, as after a merge of main
        // into the branch below
        problem(
          "needs_restack",
          `${name(entry)} has commits that are already in ${trunkName(config)}. Run \`strata sync\`.`,
        )
        resolved.changes = []
      }
    }
    below = resolved
  }
  return { branches, problems }
}
