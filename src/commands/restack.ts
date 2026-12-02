// `strata restack` (or `strata rebase`) moves each branch onto the one below it after
// a lower branch changed; with --trunk, the bottom branch also moves onto the
// newest main.
// `strata continue` and `strata abort` finish or stop a restack or sync that stopped
// on a conflict.

import type { Ctx, LocalCtx } from "../context.ts"
import { StrataError, type RestackResult } from "../model.ts"
import { assertCanRebase, restackEntries, returnTo } from "../restack.ts"
import { stackConfig } from "../resolve.ts"
import { readState, stackOf, writeState } from "../state.ts"
import { sync } from "../sync.ts"
import { trunkName } from "../text.ts"

export interface RestackOptions {
  /** Also move the bottom branch onto the newest main branch */
  trunk?: boolean
  /** Only `branch` and the branches above it */
  upstack?: boolean
  /** Only the branches from the bottom up to `branch` */
  downstack?: boolean
  /** The branch `upstack` and `downstack` count from (default: the current one) */
  branch?: string
}

/** Where a restack that stopped on a conflict picks up */
interface Resume {
  returnTo: string | null
  only?: string[]
}

export async function restack(
  ctx: LocalCtx,
  options: RestackOptions = {},
  resume?: Resume,
): Promise<RestackResult> {
  const { repo, out, ui } = ctx
  await assertCanRebase(ctx)
  const state = await readState(repo)
  const { stack, index, branch } = await stackOf(repo, state, options.branch)
  const config = stackConfig(ctx.config, stack)
  let entries = stack.branches
  if (resume?.only !== undefined) {
    entries = stack.branches.filter((b) => resume.only!.includes(b.name))
  } else if (options.upstack || options.downstack) {
    const at = index ?? -1
    if (options.downstack && at === -1) {
      throw new StrataError(
        "usage",
        `\`${branch}\` is the stack's main branch, so nothing is below it.`,
      )
    }
    // The branch below stays where it is: `branch` moves onto it
    entries = options.upstack
      ? stack.branches.slice(Math.max(at - 1, 0))
      : stack.branches.slice(0, at + 1)
  }
  let bottom
  if (options.trunk && entries[0] === stack.branches[0]) {
    await ui.spin(`Fetching ${trunkName(config)}`, () => repo.fetchMain(config))
    const main = await repo.main(config)
    const tip = await repo.branchCommit(stack.branches[0].name)
    const upstream =
      stack.branches[0].base ?? (tip === null ? null : await repo.mergeBase(main, tip))
    if (upstream !== null) bottom = { onto: main, upstream }
  }
  const back = resume !== undefined ? resume.returnTo : await repo.currentBranch()
  const only = entries === stack.branches ? {} : { only: entries.map((b) => b.name) }
  const rebased = await restackEntries(
    ctx,
    state,
    entries,
    { kind: "restack", returnTo: back, ...only },
    bottom,
  )
  if (rebased.length === 0) out.line("✅", "Every branch is already on the one below it.")
  else out.line("👉", "Run `strata submit` to update the pull requests.")
  return { rebased }
}

/** Finish the rebase that stopped on a conflict, then the restack or sync it
 * was part of */
export async function continueOperation(ctx: Ctx): Promise<unknown> {
  const { repo } = ctx
  const state = await readState(repo)
  if (repo.rebaseInProgress()) {
    const outcome = await repo.rebaseContinue()
    if (!outcome.ok) {
      const conflicts = outcome.output.split("\n").filter((l) => l.startsWith("CONFLICT"))
      throw new StrataError(
        "conflicts",
        [
          "The rebase stopped on another conflict.",
          ...conflicts,
          "Resolve it and `git add` the files, then run `strata continue` again.",
        ].join("\n"),
        { fix: ["strata continue", "strata abort"] },
      )
    }
  }
  const operation = state.operation
  if (operation === undefined) {
    ctx.out.line("✅", "Nothing to continue.")
    return null
  }
  if (operation.kind === "restack") return restack(ctx, {}, operation)
  return sync(ctx, { returnTo: operation.returnTo })
}

/** Stop the rebase that stopped on a conflict. Branches already moved stay
 * moved; the one being moved goes back to where it was. */
export async function abortOperation(ctx: LocalCtx): Promise<{ aborted: boolean }> {
  const { repo, out } = ctx
  const state = await readState(repo)
  const aborted = repo.rebaseInProgress()
  if (aborted) await repo.rebaseAbort()
  const operation = state.operation
  delete state.operation
  await writeState(repo, state)
  if (operation !== undefined) await returnTo(ctx, operation.returnTo)
  out.line("🛑", aborted ? "Stopped the rebase." : "No rebase was in progress.")
  return { aborted }
}
