// `strata sync`: bring the local stack up to date after some of its pull requests
// merged on GitHub. It fetches the main branch, moves the branches that are
// left onto it, deletes the branches whose pull requests merged, and
// fast-forwards the local main branch. Nothing is changed unless every merged
// branch can be deleted safely: what merged has to contain its commits.
//
// It also rebases when nothing merged but GitHub already moved the stack onto
// a newer main branch (the stack's rebase button, or "Update branch"): pushing
// from the old base would make the bottom pull request look like it reverts
// what landed in between. It never rebases only because main moved, since
// that would add a merge of main to every pull request on the next submit.
//
// It sits below the commands because `strata continue` resumes it.

import type { Ctx } from "./context.ts"
import { StrataError, type SyncItem, type SyncResult } from "./model.ts"
import { assertCanRebase, restackEntries, returnTo, type BottomMove } from "./restack.ts"
import { resolveStack, stackConfig, type ResolvedBranch } from "./resolve.ts"
import { readState, stackOf, unpin, writeState } from "./state.ts"
import { formatPrList, mainRef, trunkName } from "./text.ts"

export interface SyncOptions {
  dryRun?: boolean
  /** The branch to check out at the end, when resuming after a conflict */
  returnTo?: string | null
}

type Status =
  | { kind: "unsubmitted" }
  | { kind: "open"; number: number; headOid: string | null }
  | { kind: "merged"; number: number }
  | { kind: "differs"; number: number; why: string }
  | { kind: "closed"; number: number }

export async function sync(ctx: Ctx, options: SyncOptions = {}): Promise<SyncResult> {
  const { repo, gh, out, ui } = ctx
  if (!options.dryRun) await assertCanRebase(ctx)
  const state = await readState(repo)
  const current = await repo.currentBranch()
  const { stack } = await stackOf(repo, state)
  const config = stackConfig(ctx.config, stack)
  const trunk = trunkName(config)
  const back = options.returnTo !== undefined ? options.returnTo : current

  await ui.spin(`Fetching ${trunk}`, () => repo.fetchMain(config))
  const { branches } = await resolveStack(ctx, stack)
  const missing = branches.find((b) => b.commit === null)
  if (missing !== undefined) {
    throw new StrataError(
      "branch_missing",
      `\`${missing.entry.name}\` no longer exists. Remove it from the stack with \`strata remove ${missing.entry.name}\`.`,
      { branch: missing.entry.name },
    )
  }
  const pullRequests = await ui.spin("Checking pull requests on GitHub", () =>
    gh.pullRequests(branches.map((b) => b.entry.pr ?? null)),
  )
  const statuses: Status[] = []
  for (const [i, branch] of branches.entries()) {
    const pr = pullRequests[i]
    statuses.push(
      pr === null
        ? { kind: "unsubmitted" }
        : pr.state === "open"
          ? { kind: "open", number: pr.number, headOid: pr.headOid }
          : pr.state === "closed"
            ? { kind: "closed", number: pr.number }
            : await mergedStatus(ctx, branch, pr.number, pr.headOid),
    )
  }

  for (const [i, status] of statuses.entries()) {
    const label = `\`${branches[i].entry.name}\``
    if (status.kind === "merged") out.line("🛬", `${label}: #${status.number} merged`)
    else if (status.kind === "open") out.line("📖", `${label}: #${status.number} is open`)
    else if (status.kind === "unsubmitted") out.line("📝", `${label}: not submitted`)
    else if (status.kind === "closed") {
      out.line("📕", `${label}: #${status.number} was closed without merging; keeping it`)
    } else out.warn(`${label}: #${status.number} merged, but ${status.why}`)
  }

  const differ = statuses.flatMap((s, i) => (s.kind === "differs" ? [branches[i]] : []))
  if (differ.length > 0) {
    throw new StrataError(
      "local_differs_from_merged",
      `Not syncing: ${differ.map((b) => `\`${b.entry.name}\``).join(", ")} merged, but the ` +
        "local branch has commits that are not in what merged. Move the edits you want to " +
        "keep onto the branch above (or a new branch), reset the branch to what merged, " +
        "and run `strata sync` again.",
      differ.length === 1 ? { branch: differ[0].entry.name } : {},
    )
  }
  const mergedCount = statuses.findIndex((s) => s.kind !== "merged")
  const k = mergedCount === -1 ? statuses.length : mergedCount
  const strayMerged = statuses
    .slice(k)
    .flatMap((s) => (s.kind === "merged" ? [s.number] : []))
  if (strayMerged.length > 0) {
    throw new StrataError(
      "not_a_line",
      `Not syncing: ${formatPrList(strayMerged)} merged, but a pull request below ` +
        `${strayMerged.length === 1 ? "it" : "them"} did not. Merge the stack from the bottom.`,
    )
  }
  const mergedBranches = branches.slice(0, k)
  const remaining = branches.slice(k)
  const items: SyncItem[] = branches.map((b, i) => ({
    branch: b.entry.name,
    number: b.entry.pr ?? null,
    state:
      statuses[i].kind === "differs" ? "merged" : (statuses[i].kind as SyncItem["state"]),
  }))
  const result: SyncResult = {
    dryRun: !!options.dryRun,
    items,
    deleted: mergedBranches.map((b) => b.entry.name),
    rebased: false,
    remaining: statuses.slice(k).flatMap((s) => (s.kind === "open" ? [s.number] : [])),
  }
  const main = await repo.main(config)

  // Where the bottom of what is left goes
  let bottom: BottomMove | null = null
  if (k > 0 && remaining.length > 0) {
    const lastMerged = mergedBranches.at(-1)!.commit!
    const first = remaining[0]
    const upstream = (await repo.isAncestor(lastMerged, first.commit!))
      ? lastMerged
      : (first.entry.base ??
        (await repo.mergeBase(first.commit!, lastMerged)) ??
        lastMerged)
    bottom = { onto: main, upstream }
  } else if (k === 0) {
    const root = statuses[0]
    const moved =
      root?.kind === "open" && root.headOid !== null && branches[0].base !== null
        ? await newerMainBase(ctx, branches[0].base, root.headOid, main)
        : null
    if (moved === null) {
      out.line("✅", "Nothing in this stack has merged. Nothing to do.")
      return result
    }
    out.line(
      "⚾",
      `Nothing has merged, but GitHub moved #${(root as { number: number }).number} onto a newer ${trunk}, and the local stack is still on an older one.`,
    )
    bottom = { onto: main, upstream: branches[0].base! }
  }
  result.rebased = bottom !== null

  if (options.dryRun) {
    for (const b of mergedBranches) out.line("  ", `Would delete \`${b.entry.name}\``)
    if (bottom !== null) {
      out.line(
        "  ",
        `Would move \`${remaining[0].entry.name}\` and the branches above it onto ${trunk}`,
      )
    }
    return result
  }

  // Move what is left before deleting anything, so that a conflict leaves the
  // merged branches in place for the rerun
  if (bottom !== null) {
    await restackEntries(
      ctx,
      state,
      remaining.map((b) => b.entry),
      { kind: "sync", returnTo: back },
      bottom,
    )
  }

  const deleting = new Set(mergedBranches.map((b) => b.entry.name))
  const target = (await branchAfter(ctx, back, deleting, remaining)) ?? config.main
  if (deleting.size > 0) {
    if (deleting.has((await repo.currentBranch()) ?? "")) await repo.switchTo(target)
    for (const name of deleting) {
      try {
        await repo.deleteLocalBranch(name)
        out.line("🗑️", `Deleted \`${name}\``)
      } catch (e) {
        out.warn(`Could not delete \`${name}\`: ${(e as Error).message}`)
      }
      await unpin(repo, name)
    }
    stack.branches = stack.branches.filter((b) => !deleting.has(b.name))
    if (stack.branches.length === 0) {
      state.stacks = state.stacks.filter((s) => s !== stack)
      out.line("🎉", "Every pull request in this stack has merged.")
    }
    await writeState(repo, state)
  }
  await fastForwardTrunk(ctx, config.main)
  await returnTo(ctx, target)
  return result
}

/** The branch to check out at the end: `back` unless it is being deleted,
 * then the bottom branch that is left. null for the main branch. */
async function branchAfter(
  ctx: Ctx,
  back: string | null,
  deleting: Set<string>,
  remaining: ResolvedBranch[],
): Promise<string | null> {
  if (back !== null && !deleting.has(back) && (await ctx.repo.branchCommit(back)) !== null)
    return back
  return remaining[0]?.entry.name ?? null
}

/** Fast-forward the local main branch to the remote's, when it is behind */
async function fastForwardTrunk(ctx: Ctx, trunk: string): Promise<void> {
  const { repo, out, config } = ctx
  const local = await repo.branchCommit(trunk)
  const remote = await repo.ref(mainRef({ ...config, main: trunk }))
  if (local === null || remote === null || local === remote) return
  if (!(await repo.isAncestor(local, remote))) return
  if ((await repo.currentBranch()) === trunk) {
    const output = await repo.git(["merge", "--ff-only", "--quiet", remote])
    if (!output.success) return
  } else await repo.updateRef(`refs/heads/${trunk}`, remote)
  out.line("⏩", `Fast-forwarded \`${trunk}\``)
}

/** A merged pull request's branch can be deleted only if what merged has
 * everything its own commits do */
async function mergedStatus(
  ctx: Ctx,
  branch: ResolvedBranch,
  number: number,
  head: string | null,
): Promise<Status> {
  const { repo } = ctx
  if (branch.changes.length === 0) return { kind: "merged", number }
  if (head === null)
    return { kind: "differs", number, why: "GitHub did not report its final version" }
  // Not in the local repository (for example, it was pushed from another
  // machine). GitHub still serves it by ID.
  if ((await repo.treeIfPresent(head)) === null) await repo.fetch([head])
  const headTree = await repo.treeIfPresent(head)
  if (headTree === null) {
    return {
      kind: "differs",
      number,
      why: "its final version could not be fetched to compare with",
    }
  }
  // Comparing whole trees is not enough: a pull request whose branch was
  // updated from main on GitHub has a different tree even though nothing is
  // unpublished. Check that the local commits' diff is in the merged tree.
  const contains = await repo.treeContainsDiff(
    headTree,
    await repo.tree(branch.changes[0].parents[0]),
    await repo.tree(branch.changes.at(-1)!.commit),
  )
  return contains
    ? { kind: "merged", number }
    : {
        kind: "differs",
        number,
        why: "the local branch has edits that are not in the merged pull request",
      }
}

/** The newer main commit a pull request's head is on, if GitHub moved it
 * there and `localBase`, where the local bottom branch starts, is older. null
 * when only the main branch moved. */
async function newerMainBase(
  ctx: Ctx,
  localBase: string,
  remoteHead: string,
  main: string,
) {
  const { repo } = ctx
  if ((await repo.treeIfPresent(remoteHead)) === null) await repo.fetch([remoteHead])
  if ((await repo.treeIfPresent(remoteHead)) === null) return null
  const remoteBase = await repo.mergeBase(remoteHead, main)
  if (remoteBase === null || remoteBase === localBase) return null
  return (await repo.isAncestor(localBase, remoteBase)) ? remoteBase : null
}
