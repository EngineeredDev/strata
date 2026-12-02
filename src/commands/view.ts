// `strata view` (and plain `strata`): the current stack, top first, with each
// branch's pull request, its review and checks, and how the branch compares
// with what the last submit pushed. The local part needs no GitHub, so it
// still works offline or with --local.

import { styleText } from "node:util"

import type { LocalCtx } from "../context.ts"
import type { GitHub } from "../github.ts"
import type {
  PullRequestStatus,
  SinceSubmit,
  ViewBranch,
  ViewLayout,
  ViewResult,
} from "../model.ts"
import { inParallel } from "../proc.ts"
import type { Repo } from "../repo.ts"
import { stackConfig } from "../resolve.ts"
import { findStack, readState, type BranchEntry, type Stack } from "../state.ts"
import { plural, trunkName } from "../text.ts"

export interface ViewOptions {
  /** Every stack, not only the current one */
  all?: boolean
}

/** The stacks to show, each as `strata view` lists it. Without `gh`, no pull
 * request statuses. */
export async function view(
  ctx: LocalCtx,
  gh: GitHub | null,
  options: ViewOptions = {},
): Promise<ViewResult[]> {
  const { repo, out, ui } = ctx
  const state = await readState(repo)
  const current = await repo.currentBranch()
  const found = current === null ? null : findStack(state, current)
  const onTrunk = state.stacks.filter((s) => s.trunk === current)
  const stacks = options.all
    ? state.stacks
    : found !== null
      ? [found.stack]
      : onTrunk.length > 0
        ? onTrunk
        : state.stacks
  const numbers = stacks.flatMap((s) => s.branches.flatMap((b) => b.pr ?? []))
  if (stacks.length === 0) return []
  return ui.spin("Loading the stack", async () => {
    // GitHub answers while git works
    const statuses =
      gh === null || numbers.length === 0
        ? Promise.resolve(new Map<number, PullRequestStatus>())
        : gh.pullRequestStatuses(numbers).catch((e: Error) => {
            out.warn(`Could not load the pull requests: ${e.message}`)
            return new Map<number, PullRequestStatus>()
          })
    const heads = await repo.localBranches()
    const results: ViewResult[] = []
    for (const stack of stacks) results.push(await viewStack(ctx, stack, current, heads))
    const byNumber = await statuses
    for (const result of results) {
      for (const branch of result.branches) {
        if (branch.pr !== null) branch.status = byNumber.get(branch.pr) ?? null
      }
    }
    return results
  })
}

async function viewStack(
  ctx: LocalCtx,
  stack: Stack,
  current: string | null,
  heads: Map<string, string>,
): Promise<ViewResult> {
  const { repo } = ctx
  const config = stackConfig(ctx.config, stack)
  const main = await repo.ref(`refs/remotes/${config.remote}/${config.main}`)
  const commits = stack.branches.map((entry) => heads.get(entry.name) ?? null)
  const recorded = stack.branches.flatMap((e) =>
    [e.pushed ?? [], e.pushedBase ?? []].flat(),
  )
  await repo.loadTrees([...commits.flatMap((c) => c ?? []), ...recorded])
  // Each branch is measured against the one below it (main for the bottom),
  // so the branches don't wait on each other
  const branches = await inParallel(stack.branches, async (entry, i) => {
    const commit = commits[i]
    const branch: ViewBranch = {
      name: entry.name,
      commit,
      commits: 0,
      current: entry.name === current,
      needsRestack: false,
      since: { kind: entry.pr === undefined ? "new" : "unknown" },
      pr: entry.pr ?? null,
      status: null,
    }
    const below = i === 0 ? main : commits[i - 1]
    if (commit === null || below === null) return branch
    const { ahead, behind } = await repo.compare(below, commit)
    branch.commits = ahead.length
    let base: string | null = below
    if (i === 0) base = await repo.mergeBase(below, commit)
    else if (behind.length > 0) {
      branch.needsRestack = true
      base = await repo.mergeBase(below, commit)
    }
    if (base !== null) branch.since = await sinceSubmit(repo, entry, base, commit, ahead)
    return branch
  })
  return { trunk: trunkName(config), branches }
}

/** How the branch at `tip`, whose own commits sit on `base`, compares with
 * what the last submit pushed. `own` are the branch's commits: when the
 * pushed commit is one of them, the branch only gained commits on top. */
async function sinceSubmit(
  repo: Repo,
  entry: BranchEntry,
  base: string,
  tip: string,
  own: string[],
): Promise<SinceSubmit> {
  if (entry.pushed === undefined)
    return { kind: entry.pr === undefined ? "new" : "unknown" }
  if (entry.pushed === tip) return { kind: "unchanged" }
  const pushedTree = await repo.treeIfPresent(entry.pushed)
  if (pushedTree === null) return { kind: "unknown" }
  // Checked against the branch's own commits rather than with a walk from
  // the pushed commit, which goes back as far as main has moved since
  if (own.includes(entry.pushed))
    return { kind: "ahead", commits: await repo.count(entry.pushed, tip) }
  if (entry.pushedBase === undefined) return { kind: "edited" }
  const pushedBase = await repo.treeIfPresent(entry.pushedBase)
  if (pushedBase === null) return { kind: "edited" }
  // The old diff, moved onto the new base, gives the branch as it is now
  const moved = await repo.mergeTrees(pushedBase, await repo.tree(base), pushedTree)
  return moved === (await repo.tree(tip)) ? { kind: "rebased" } : { kind: "edited" }
}

// -- rendering -----------------------------------------------------------------

type Style = Parameters<typeof styleText>[0]
type Paint = (style: Style, text: string) => string

export interface RenderOptions {
  /** Style the text */
  color: boolean
  /** The terminal's width. A stack with more steps than fit in it starts
   * again at the left. */
  columns: number
  /** Default "tree" */
  layout?: ViewLayout
}

/** The stacks as `strata view` prints them: top first, each branch two columns
 * right of the one below it, or in one column for the "list" layout. */
export function renderView(results: ViewResult[], options: RenderOptions): string[] {
  const paint: Paint = (style, text) =>
    !options.color || text === "" ? text : styleText(style, text, { validateStream: false })
  if (results.length === 0) {
    return [
      "No stacks yet. Start one with `strata init` on a branch, or `strata import` a gh stack.",
    ]
  }
  return results.flatMap((result, n) => [
    ...(n > 0 ? [""] : []),
    ...renderStack(result, paint, options),
  ])
}

function renderStack(result: ViewResult, paint: Paint, options: RenderOptions): string[] {
  const trunk = `${paint("dim", "◆")} ${paint("dim", result.trunk)}`
  const rows = result.branches.map((branch, i) => {
    const facts = describe(branch)
    const here = branch.current ? "  ← you are here" : ""
    const tail = facts.map(([, text]) => text).join(" · ") + here
    return { branch, depth: i + 1, facts, here, tail }
  })
  // A branch's dot sits two columns right of the dot below it, joined to it
  // by ╭─. A stack with more steps than fit in the terminal starts again at
  // the left, joined by a ╰───╮ row, unless there's no room for 3 steps.
  const widest = Math.max(...rows.map((r) => 2 + r.branch.name.length + 2 + r.tail.length))
  const room = Math.floor((options.columns - 1 - widest) / 2)
  const steps =
    options.layout === "list" ? 0 : room >= rows.length ? rows.length : room >= 3 ? room : 0
  const position = (depth: number) => (steps === 0 ? 0 : ((depth - 1) % steps) + 1)
  const prefix = sharedPrefix(rows.map((r) => r.branch.name))
  const lines: string[] = []
  for (const { branch, depth, facts, here } of [...rows].reverse()) {
    if (steps > 0 && depth < rows.length && position(depth + 1) === 1) {
      lines.push(paint("dim", `╰${"─".repeat(2 * steps - 1)}╮`))
    }
    const column = 2 * position(depth)
    const lead = column === 0 ? "" : " ".repeat(column - 2) + paint("dim", "╭─")
    const dot = branch.current ? paint("green", "●") : paint("dim", "○")
    const tone = nameTone(branch.status)
    const own = branch.name.slice(prefix.length)
    const strong: Style | null = branch.current ? (tone ? [tone, "bold"] : "bold") : tone
    const label =
      paint(tone ? [tone, "dim"] : "dim", prefix) + (strong ? paint(strong, own) : own)
    const text = facts.map(([style, t]) => paint(style, t)).join(paint("dim", " · "))
    lines.push(`${lead}${dot} ${label}  ${text}${paint("green", here)}`)
  }
  lines.push(trunk)
  return lines
}

/** The color of a branch's name: green when its pull request is approved and
 * its checks passed (or it has none), red when checks failed or a reviewer
 * asked for changes, and plain otherwise, as for a draft or one waiting for
 * review */
function nameTone(status: PullRequestStatus | null): "green" | "red" | null {
  if (status === null || status.state !== "open") return null
  if (status.checks === "failure" || status.reviewDecision === "changes_requested")
    return "red"
  if (
    status.reviewDecision === "approved" &&
    (status.checks === "success" || status.checks === "none")
  )
    return "green"
  return null
}

/** The start of every name up to a `/`, like `user/`, which `strata view` dims
 * so the part that tells branches apart stands out */
function sharedPrefix(names: string[]): string {
  if (names.length === 0) return ""
  let prefix = names[0].slice(0, names[0].lastIndexOf("/") + 1)
  for (const name of names) {
    while (!name.startsWith(prefix)) {
      prefix = prefix.slice(0, prefix.lastIndexOf("/", prefix.length - 2) + 1)
    }
  }
  return prefix
}

/** What `strata view` says about a branch, each with its style */
function describe(branch: ViewBranch): [Style, string][] {
  const facts: [Style, string][] = []
  if (branch.commit === null) return [["red", "branch is gone"]]
  const status = branch.status
  if (branch.pr === null) facts.push(["dim", "no PR"])
  else if (status === null) facts.push(["cyan", `#${branch.pr}`])
  else {
    facts.push(["cyan", `#${branch.pr}${status.isDraft ? " draft" : ""}`])
    if (status.state !== "open") facts.push(["magenta", status.state])
    if (status.reviewDecision === "approved") facts.push(["green", "approved"])
    else if (status.reviewDecision === "changes_requested")
      facts.push(["red", "changes requested"])
    else if (status.reviewDecision === "required") facts.push(["yellow", "needs review"])
    if (status.checks === "success") facts.push(["green", "checks ✓"])
    else if (status.checks === "failure") facts.push(["red", "checks ✗"])
    else if (status.checks === "pending") facts.push(["yellow", "checks …"])
  }
  facts.push(["dim", plural(branch.commits, "commit")])
  if (branch.needsRestack) facts.push(["yellow", "needs restack"])
  const since = sinceText(branch.since)
  if (since !== null) facts.push(since)
  return facts
}

function sinceText(since: SinceSubmit): [Style, string] | null {
  switch (since.kind) {
    case "new":
      return ["yellow", "not submitted"]
    case "ahead":
      return ["yellow", `${plural(since.commits, "new commit")} to submit`]
    case "edited":
      return ["yellow", "edited since submit"]
    case "rebased":
      return ["yellow", "rebased since submit"]
    default:
      return null
  }
}
