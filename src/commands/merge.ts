// `strata merge`: merge the stack's pull requests on GitHub, from the bottom up to
// the one picked, in one operation that merges all of them or none (GitHub's
// stack merge). `strata sync` then deletes the merged branches.

import type { Ctx } from "../context.ts"
import { StrataError, type MergeMethod, type MergeResult } from "../model.ts"
import { activePullRequests, stackContaining } from "../stacks.ts"
import { readState, stackOf, type Stack } from "../state.ts"
import { formatPrList } from "../text.ts"

export interface MergeOptions {
  /** A pull request to merge with the ones below it, or a GitHub stack's
   * number to merge all of it. Default: the current stack, up to the pull
   * request the person picks (all of it without a person). */
  target?: number
  /** Default: the one the person picks, else squash */
  method?: MergeMethod
}

const METHODS: { value: MergeMethod; label: string }[] = [
  { value: "squash", label: "Squash and merge" },
  { value: "merge", label: "Create a merge commit" },
  { value: "rebase", label: "Rebase and merge" },
]

export async function merge(ctx: Ctx, options: MergeOptions = {}): Promise<MergeResult> {
  const { repo, gh, out, ui } = ctx
  const state = await readState(repo)
  const stacks = (await ui.spin("Reading the stack on GitHub", () => gh.listStacks())) ?? []
  const local = await stackOf(repo, state).catch(() => null)
  const target = options.target

  // The open pull requests of the stack, bottom first, and how many to merge
  let members: number[]
  let github =
    target === undefined ? null : (stacks.find((s) => s.number === target) ?? null)
  let count: number
  if (github !== null) {
    members = activePullRequests(github)
    count = members.length
  } else if (target !== undefined) {
    github = stackContaining(stacks, target)
    members = github === null ? [target] : activePullRequests(github)
    count = members.indexOf(target) + 1
  } else {
    if (local === null) {
      throw new StrataError(
        "no_stack",
        "The current branch is in no stack. Name a pull request: `strata merge <number>`.",
      )
    }
    const numbers = local.stack.branches.flatMap((b) => (b.pr === undefined ? [] : [b.pr]))
    if (numbers.length === 0) {
      throw new StrataError(
        "usage",
        "No branch of this stack has a pull request. Run `strata submit`.",
      )
    }
    github = stackContaining(stacks, numbers[0])
    members = github === null ? numbers : activePullRequests(github)
    count = await pickHowFar(ctx, local.stack, members)
  }
  const merging = members.slice(0, count)
  if (merging.length === 0) {
    throw new StrataError("usage", `GitHub stack #${target} has no open pull requests.`)
  }
  if (github === null && merging.length > 1) {
    throw new StrataError(
      "not_mergeable",
      `${formatPrList(merging)} are not a GitHub stack, so GitHub can't merge them together. ` +
        `Merge #${merging[0]} alone (\`strata merge ${merging[0]}\`), or run \`strata submit\` to ` +
        "register the stack (it needs stacked pull requests turned on for the repository).",
    )
  }

  const prs = await ui.spin("Checking the pull requests", () => gh.pullRequests(merging))
  for (const pr of prs) {
    if (pr!.state !== "open") {
      throw new StrataError("not_mergeable", `#${pr!.number} is ${pr!.state}.`, {
        pr: pr!.number,
      })
    }
    if (pr!.isDraft) {
      throw new StrataError(
        "not_mergeable",
        `#${pr!.number} is a draft. Mark it ready for review (\`strata submit --open\`) first.`,
        { pr: pr!.number, fix: ["strata submit --open"] },
      )
    }
  }
  const current =
    local !== null && local.stack.branches.some((b) => merging.includes(b.pr ?? -1))
  if (current) await warnUnsubmitted(ctx, local!.stack, merging)

  const method =
    options.method ??
    (await ui.select<MergeMethod>("How should GitHub merge them?", METHODS, {
      initial: "squash",
    }))
  const top = prs.at(-1)!
  const base = prs[0]!.base
  const sure = await ui.confirm(
    `Merge ${formatPrList(merging)} into ${base} (${method})?`,
    true,
  )
  if (!sure) throw new StrataError("cancelled", "Nothing was merged.")

  let queued = false
  if (github === null) {
    await ui.spin(`Merging #${top.number}`, () =>
      gh.mergePullRequest(top.number, { sha: top.headOid ?? "", method }),
    )
  } else {
    const outcome = await ui.spin(`Merging ${formatPrList(merging)}`, () =>
      gh.mergeStacked(top.number, { sha: top.headOid ?? "", method }, ctx.sleep),
    )
    queued = outcome === "queued"
  }
  if (queued) out.line("🚦", `${formatPrList(merging)} joined ${base}'s merge queue`)
  else out.line("🎉", `Merged ${formatPrList(merging)} into ${base}`)
  return {
    pullRequests: merging,
    method,
    queued,
    stack: github?.number ?? null,
    current,
  }
}

/** How many of `members` (bottom first) to merge: the person picks the top
 * one, starting on the whole stack */
async function pickHowFar(ctx: Ctx, stack: Stack, members: number[]): Promise<number> {
  const branchOf = new Map(stack.branches.flatMap((b) => (b.pr ? [[b.pr, b.name]] : [])))
  const choices = members
    .map((number, i) => ({
      value: String(i + 1),
      label: `#${number}${branchOf.has(number) ? ` ${branchOf.get(number)}` : ""}`,
      hint:
        i === members.length - 1
          ? "the whole stack"
          : i === 0
            ? "only the bottom one"
            : `the bottom ${i + 1}`,
    }))
    .reverse()
  const picked = await ctx.ui.select("Merge up to which pull request?", choices, {
    initial: String(members.length),
  })
  return Number(picked)
}

/** Warn about branches with commits the last submit did not push: GitHub
 * merges what it has */
async function warnUnsubmitted(ctx: Ctx, stack: Stack, merging: number[]): Promise<void> {
  for (const entry of stack.branches) {
    if (entry.pr === undefined || !merging.includes(entry.pr)) continue
    const tip = await ctx.repo.branchCommit(entry.name)
    if (tip !== null && entry.pushed !== undefined && tip !== entry.pushed) {
      ctx.out.warn(
        `\`${entry.name}\` has changes the last submit did not push; #${entry.pr} merges without them. Run \`strata submit\` first to include them.`,
      )
    }
  }
}
