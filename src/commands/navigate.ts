// Moving around a stack: `up`, `down`, `top`, `bottom`, `trunk`, and
// `checkout` (or `switch`), which picks a branch interactively when not given
// one, and takes a pull request or a GitHub stack too, pulling down a stack
// from GitHub that is not tracked here.

import type { Ctx, LocalCtx } from "../context.ts"
import { StrataError, type PullRequest } from "../model.ts"
import type { Choice } from "../output.ts"
import { stackConfig } from "../resolve.ts"
import { activePullRequests, stackContaining } from "../stacks.ts"
import {
  findStack,
  readState,
  recordPushed,
  stackOf,
  writeState,
  type BranchEntry,
  type Stack,
  type State,
} from "../state.ts"

export type Direction = "up" | "down" | "top" | "bottom" | "trunk"

export interface SwitchResult {
  from: string | null
  to: string
  /** The branches of a stack pulled down from GitHub, bottom first */
  pulled?: string[]
}

/** Check out the branch `direction` names, relative to the current one.
 * `up` and `down` move `count` branches, stopping at the top or bottom. */
export async function move(
  ctx: LocalCtx,
  direction: Direction,
  count = 1,
): Promise<SwitchResult> {
  const { repo } = ctx
  if (!Number.isInteger(count) || count < 1) {
    throw new StrataError("usage", "The number of branches to move must be 1 or more.")
  }
  const state = await readState(repo)
  const { stack, index, branch } = await stackOf(repo, state)
  const last = stack.branches.length - 1
  const at = index ?? -1
  let target: number
  if (direction === "trunk") target = -1
  else if (direction === "top") target = last
  else if (direction === "bottom") target = 0
  else if (direction === "up") {
    if (at === last)
      throw new StrataError("usage", `\`${branch}\` is the top of the stack.`)
    target = Math.min(at + count, last)
  } else {
    if (at === -1)
      throw new StrataError("usage", `\`${branch}\` is the stack's main branch.`)
    if (at === 0) {
      throw new StrataError(
        "usage",
        `\`${branch}\` is the bottom of the stack. \`strata trunk\` checks out ${stack.trunk}.`,
      )
    }
    target = Math.max(at - count, 0)
  }
  const to = target === -1 ? stack.trunk : stack.branches[target].name
  return switchTo(ctx, branch, to)
}

/**
 * Check out `target`: a branch, a pull request's number or URL, or a GitHub
 * stack's number. With no target, a branch of a stack the person picks. A
 * pull request or stack that no local stack has is pulled down from GitHub
 * (`connect` opens GitHub only then) and tracked as a new stack.
 */
export async function checkout(
  ctx: LocalCtx,
  target: string | undefined,
  connect: () => Promise<Ctx>,
): Promise<SwitchResult> {
  const { repo } = ctx
  const current = await repo.currentBranch()
  if (target === undefined) return pickBranch(ctx, current)
  const number = Number(
    target.match(/^#?(\d+)$/)?.[1] ?? target.match(/\/pull\/(\d+)\/?(?:[#?].*)?$/)?.[1],
  )
  const isUrl = /^https?:\/\//.test(target)
  if (!isUrl && (await repo.branchCommit(target)) !== null) {
    return switchTo(ctx, current, target)
  }
  const state = await readState(repo)
  if (Number.isInteger(number)) {
    for (const stack of state.stacks) {
      const entry = stack.branches.find((b) => b.pr === number)
      if (entry !== undefined) return switchTo(ctx, current, entry.name)
    }
    const remote = await connect()
    return pullDown(remote, state, current, await remote.gh.listStacks(), number)
  }
  if (isUrl) {
    throw new StrataError("usage", `${target} is not a pull request's URL.`)
  }
  // A branch that is not here: the stack of its open pull request, else
  // whatever `git switch` makes of it (a branch of the remote's, say)
  const remote = await connect().catch(() => null)
  const open =
    remote === null
      ? []
      : (await remote.gh.pullRequestsForBranch(target)).filter((p) => p.state === "open")
  if (remote === null || open.length === 0) return switchTo(ctx, current, target)
  return pullDown(remote, state, current, await remote.gh.listStacks(), open[0].number)
}

/** Pull down the GitHub stack numbered `number`, or the stack of pull request
 * `number`, and check out its top or that pull request's branch */
async function pullDown(
  ctx: Ctx,
  state: State,
  current: string | null,
  stacks: Awaited<ReturnType<Ctx["gh"]["listStacks"]>>,
  number: number,
): Promise<SwitchResult> {
  const { gh, ui } = ctx
  const byNumber = stacks?.find((s) => s.number === number)
  let members: number[]
  if (byNumber !== undefined) members = activePullRequests(byNumber)
  else {
    const stack = stacks === null ? null : stackContaining(stacks, number)
    members =
      stack !== null
        ? activePullRequests(stack)
        : await ui.spin(`Finding the pull requests below #${number}`, () =>
            chainBelow(ctx, number),
          )
  }
  if (members.length === 0) {
    throw new StrataError("usage", `GitHub stack #${number} has no open pull requests.`)
  }
  const prs = await ui.spin("Reading the pull requests", () => gh.pullRequests(members))
  const notOpen = prs.find((pr) => pr!.state !== "open")
  if (notOpen) {
    throw new StrataError("usage", `#${notOpen.number} is ${notOpen.state}.`, {
      pr: notOpen.number,
    })
  }
  const stack = await track(
    ctx,
    state,
    prs.map((pr) => pr!),
  )
  const to =
    byNumber !== undefined
      ? stack.branches.at(-1)!.name
      : stack.branches.find((b) => b.pr === number)!.name
  return {
    ...(await switchTo(ctx, current, to)),
    pulled: stack.branches.map((b) => b.name),
  }
}

/** Pull request `number`, after the open pull requests below it whose head
 * branch is the base of the one above, bottom first. For pull requests that
 * target each other without a GitHub stack. */
async function chainBelow(ctx: Ctx, number: number): Promise<number[]> {
  const { gh } = ctx
  const chain = [number]
  let pr = await gh.pullRequest(number)
  while (chain.length < 100) {
    const below = (await gh.pullRequestsForBranch(pr.base)).filter(
      (p) => p.state === "open" && !chain.includes(p.number),
    )
    if (below.length !== 1) break
    chain.unshift(below[0].number)
    pr = await gh.pullRequest(below[0].number)
  }
  return chain
}

/**
 * Track the branches of `prs` (open, bottom first) as a stack on the bottom
 * one's base. A branch missing here is created from GitHub's, and one that is
 * behind GitHub's is fast-forwarded. Each pull request's head counts as what
 * was last submitted, as `strata import` does. When a stack here already has
 * every branch, that stack.
 */
async function track(ctx: Ctx, state: State, prs: PullRequest[]): Promise<Stack> {
  const { repo, out, ui } = ctx
  const heads = prs.map((pr) => pr.head)
  const found = heads.map((head) => findStack(state, head))
  if (found.every((f) => f !== null && f.stack === found[0]!.stack)) {
    return found[0]!.stack
  }
  const taken = found.findIndex((f) => f !== null)
  if (taken !== -1) {
    throw new StrataError(
      "exists",
      `\`${heads[taken]}\` is already in another stack (${found[taken]!.stack.branches.map((b) => b.name).join(" → ")}).`,
      { branch: heads[taken] },
    )
  }
  const trunk = prs[0].base
  const config = stackConfig(ctx.config, { trunk, branches: [] })
  const remote = await ui.spin("Fetching the stack's branches", async () => {
    await repo.fetchMain(config)
    return repo.fetchBranches(heads)
  })
  const current = await repo.currentBranch()
  let below = await repo.main(config)
  let belowRemote = below
  const branches: BranchEntry[] = []
  for (const pr of prs) {
    const head = remote.get(pr.head) ?? null
    if (head === null) {
      throw new StrataError(
        "git",
        `Could not fetch \`${pr.head}\`, the branch of #${pr.number}.`,
      )
    }
    let tip = await repo.branchCommit(pr.head)
    if (tip === null) {
      await repo.createBranch(pr.head, head)
      tip = head
    } else if (tip !== head && (await repo.isAncestor(tip, head))) {
      if (current === pr.head) await repo.gitOk(["merge", "--ff-only", "--quiet", head])
      else await repo.updateRef(`refs/heads/${pr.head}`, head)
      out.line("⏩", `Fast-forwarded \`${pr.head}\` to #${pr.number}`)
      tip = head
    } else if (tip !== head && !(await repo.isAncestor(head, tip))) {
      out.warn(
        `\`${pr.head}\` differs from #${pr.number} on GitHub; kept the local branch.`,
      )
    }
    const base =
      branches.length === 0 || !(await repo.isAncestor(below, tip))
        ? await repo.mergeBase(below, tip)
        : below
    const entry: BranchEntry = { name: pr.head, base, pr: pr.number }
    const pushedBase = await repo.mergeBase(head, belowRemote)
    if (pushedBase !== null) await recordPushed(repo, entry, head, pushedBase)
    branches.push(entry)
    below = tip
    belowRemote = head
  }
  const stack: Stack = { trunk, branches }
  state.stacks.push(stack)
  await writeState(repo, state)
  out.line("📥", `Tracking ${heads.join(" → ")} on ${trunk}, from GitHub`)
  return stack
}

/** A branch of a stack the person picks, starting on the current one */
async function pickBranch(ctx: LocalCtx, current: string | null): Promise<SwitchResult> {
  const { repo, ui } = ctx
  const state = await readState(repo)
  if (state.stacks.length === 0) {
    throw new StrataError(
      "no_stack",
      "There are no stacks yet. Start one with `strata init`.",
    )
  }
  const choices: Choice<string>[] = []
  for (const stack of state.stacks) {
    const top = stack.branches.length - 1
    for (const [i, entry] of [...stack.branches.entries()].reverse()) {
      const where = i === top ? "top" : i === 0 ? "bottom" : `${i + 1} of ${top + 1}`
      choices.push({
        value: entry.name,
        label: entry.name,
        hint: [
          entry.pr ? `#${entry.pr}` : null,
          `${where} · on ${stack.trunk}`,
          entry.name === current ? "you are here" : null,
        ]
          .filter(Boolean)
          .join(" · "),
      })
    }
  }
  const focus = choices.some((c) => c.value === current) ? current! : undefined
  const picked = await ui.select("Switch to which branch?", choices, { focus })
  return switchTo(ctx, current, picked)
}

async function switchTo(
  ctx: LocalCtx,
  from: string | null,
  to: string,
): Promise<SwitchResult> {
  if (from !== to) {
    await ctx.repo.switchTo(to)
    ctx.out.line("👉", `Switched to \`${to}\``)
  }
  return { from, to }
}
