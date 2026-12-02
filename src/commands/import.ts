// `strata import`: take over the gh stack of the current branch. It reads the
// stack with `gh stack view --json`, records its branches and pull requests,
// and then (when the person agrees) runs `gh stack unstack --local`, so that
// `gh stack push` or `sync` can't force-push over the commits strata adds. The
// stack stays registered on GitHub.

import type { LocalCtx } from "../context.ts"
import { StrataError, type StackResult } from "../model.ts"
import { run } from "../proc.ts"
import { stackConfig } from "../resolve.ts"
import { findStack, readState, recordPushed, writeState, type Stack } from "../state.ts"

interface GhStackBranch {
  name: string
  base?: string
  isMerged?: boolean
  pr?: { number: number; state?: string }
}

interface GhStackView {
  trunk: string
  branches: GhStackBranch[]
}

export interface ImportResult extends StackResult {
  pullRequests: number[]
  /** Whether gh stack stopped tracking it */
  untracked: boolean
}

export async function importGhStack(ctx: LocalCtx): Promise<ImportResult> {
  const { repo, out, ui } = ctx
  const gh = repo.env.STRATA_GH ?? "gh"
  const view = await ui.spin("Reading the gh stack", () =>
    run(gh, ["stack", "view", "--json"], { cwd: repo.root, env: repo.env }),
  )
  if (!view.success) {
    throw new StrataError(
      view.code === 2 ? "no_stack" : "internal",
      view.code === 2
        ? "The current branch is not in a gh stack."
        : `\`gh stack view --json\` failed: ${view.stderr.trim()}`,
    )
  }
  let parsed: GhStackView
  try {
    parsed = JSON.parse(view.stdout)
    if (typeof parsed.trunk !== "string" || !Array.isArray(parsed.branches))
      throw new Error()
  } catch {
    throw new StrataError(
      "internal",
      "`gh stack view --json` printed something strata can't read.",
    )
  }
  const active = parsed.branches.filter(
    (b) => !b.isMerged && b.pr?.state?.toUpperCase() !== "MERGED",
  )
  if (active.length === 0)
    throw new StrataError("no_stack", "Every branch of the gh stack has merged.")

  const state = await readState(repo)
  for (const branch of active) {
    if (findStack(state, branch.name) !== null) {
      throw new StrataError("exists", `\`${branch.name}\` is already in an strata stack.`, {
        branch: branch.name,
      })
    }
  }
  const stack: Stack = {
    trunk: parsed.trunk,
    branches: active.map((b) => ({
      name: b.name,
      base: /^[0-9a-f]{40}$/.test(b.base ?? "") ? b.base! : null,
      ...(b.pr ? { pr: b.pr.number } : {}),
    })),
  }

  // gh stack pushed the local branches as they were, so each pull request's
  // head is the version of the branch GitHub was last given
  const config = stackConfig(ctx.config, stack)
  await ui.spin("Fetching the stack's branches", async () => {
    await repo.fetchMain(config)
    await repo.fetchBranches(stack.branches.map((b) => b.name))
  })
  const main = await repo.main(config)
  let below = main
  for (const entry of stack.branches) {
    const head = await repo.ref(`refs/remotes/${config.remote}/${entry.name}`)
    if (entry.pr !== undefined && head !== null) {
      const base = await repo.mergeBase(head, below)
      if (base !== null) await recordPushed(repo, entry, head, base)
    }
    below = head ?? (await repo.branchCommit(entry.name)) ?? below
  }
  state.stacks.push(stack)
  await writeState(repo, state)
  const names = stack.branches.map((b) => b.name)
  out.line("📥", `Imported ${names.join(" → ")} on ${stack.trunk}`)

  const untrack = await ui.confirm(
    "Stop tracking it in gh stack? (`gh stack push` and `sync` would force-push over strata's updates; the stack stays on GitHub)",
    true,
  )
  let untracked = false
  if (untrack) {
    const unstacked = await run(gh, ["stack", "unstack", "--local"], {
      cwd: repo.root,
      env: repo.env,
    })
    untracked = unstacked.success
    if (untracked) out.line("👋", "gh stack no longer tracks it locally")
    else out.warn(`\`gh stack unstack --local\` failed: ${unstacked.stderr.trim()}`)
  } else {
    out.warn(
      "gh stack still tracks it. Don't run `gh stack push`, `submit`, or `sync` on it.",
    )
  }
  out.line(
    "👉",
    "Run `strata` to see it, and `strata submit` to push updates without force-pushing.",
  )
  return {
    trunk: stack.trunk,
    branches: names,
    pullRequests: stack.branches.flatMap((b) => (b.pr ? [b.pr] : [])),
    untracked,
  }
}
