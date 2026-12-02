// `strata submit`: open or update the pull requests of the current stack, bottom
// first, without force-pushing. It checks the stack, finds open pull requests
// that were pushed without strata (by gh stack, say) and takes them over, asks
// for the titles of new pull requests, shows the plan and asks to go ahead,
// then hands the plan to the push core and records each push. `strata push` is
// the same, for the pull requests that exist only.

import type { Ctx } from "../context.ts"
import {
  StrataError,
  type Planned,
  type PullRequest,
  type SubmitResult,
  type Text,
} from "../model.ts"
import {
  executePublish,
  planPublish,
  reportDryRun,
  type PlannedEntry,
  type PublishPlan,
  type PushOptions,
} from "../publish.ts"
import { resolveStack, stackConfig, type ResolvedBranch } from "../resolve.ts"
import { headOf, readState, recordPushed, stackOf, writeState } from "../state.ts"
import { defaultText, formatPrList, githubText, plural, trunkName } from "../text.ts"

export interface SubmitOptions extends PushOptions {
  /** Open new pull requests for branches whose pull requests were closed */
  recreateClosed?: boolean
  /** Ask nothing: titles from the commits, and push without confirming */
  auto?: boolean
  /** Also take the existing pull requests out of draft */
  open?: boolean
  /** Only update pull requests that exist, opening no new ones (`strata push`) */
  existingOnly?: boolean
}

const nothing = (options: SubmitOptions): SubmitResult => ({
  dryRun: !!options.dryRun,
  pullRequests: [],
  stacks: [],
})

export async function submit(ctx: Ctx, options: SubmitOptions = {}): Promise<SubmitResult> {
  const { repo, out, ui } = ctx
  if (repo.rebaseInProgress()) {
    throw new StrataError(
      "rebase_in_progress",
      "A rebase is in progress. Finish it with `strata continue`, or stop it with `strata abort`, before submitting.",
    )
  }
  const state = await readState(repo)
  const { stack } = await stackOf(repo, state)
  const config = stackConfig(ctx.config, stack)
  const sctx: Ctx = { ...ctx, config }
  await ui.spin(`Fetching ${trunkName(config)}`, () => repo.fetchMain(config))
  const { branches, problems } = await resolveStack(sctx, stack)

  // Branches at the top without commits yet wait for the next submit
  let count = branches.length
  const onlyEmpty = (b: ResolvedBranch) => {
    const own = problems.filter((p) => p.branch === b.entry.name)
    return own.length > 0 && own.every((p) => p.code === "no_changes")
  }
  while (count > 0 && onlyEmpty(branches[count - 1])) count--
  const skipped = new Set(branches.slice(count).map((b) => b.entry.name))
  for (const name of skipped) out.line("⏭️", `Skipping \`${name}\`: it has no commits yet`)
  const blocking = problems.filter((p) => !skipped.has(p.branch))
  if (blocking.length > 0) {
    throw new StrataError(
      blocking[0].code,
      ["Not submitting:", ...blocking.map((p) => `- ${p.message}`)].join("\n"),
      { branch: blocking[0].branch },
    )
  }
  let active = branches.slice(0, count)
  if (active.length === 0) {
    out.line("👋", "Nothing to submit yet: no branch of this stack has commits.")
    return nothing(options)
  }

  let pullRequests = await ui.spin("Checking pull requests on GitHub", () =>
    findPullRequests(sctx, active),
  )
  if (options.existingOnly) {
    const first = pullRequests.indexOf(null)
    if (first !== -1) {
      const left = active.slice(first).map((b) => `\`${b.entry.name}\``)
      out.line(
        "⏭️",
        `Not opening pull requests for ${left.join(", ")}: run \`strata submit\``,
      )
      active = active.slice(0, first)
      pullRequests = pullRequests.slice(0, first)
    }
    if (active.length === 0) {
      out.line(
        "👋",
        "Nothing to push: no branch has a pull request yet. Run `strata submit`.",
      )
      return nothing(options)
    }
  }
  for (const [i, pr] of pullRequests.entries()) {
    const entry = active[i].entry
    if (pr !== null && entry.pr === undefined) {
      out.line(
        "🤝",
        `Found #${pr.number} for \`${entry.name}\`; strata updates it from now on`,
      )
    }
  }
  const merged = pullRequests.flatMap((pr) => (pr?.state === "merged" ? [pr.number] : []))
  if (merged.length > 0) {
    throw new StrataError(
      "merged",
      `${formatPrList(merged)} ${merged.length === 1 ? "has" : "have"} merged. Run \`strata sync\` ` +
        "to delete the merged branches and move the rest onto the main branch, then submit again.",
      { fix: ["strata sync", "strata submit"] },
    )
  }
  for (const [i, pr] of pullRequests.entries()) {
    if (pr?.state !== "closed") continue
    const entry = active[i].entry
    if (!options.recreateClosed) {
      throw new StrataError(
        "closed",
        `#${pr.number}, the pull request of \`${entry.name}\`, is closed. Reopen it on GitHub, ` +
          "or pass --recreate-closed to open a new one.",
        { pr: pr.number, branch: entry.name },
      )
    }
    pullRequests[i] = null
    delete entry.pr
    delete entry.pushed
    delete entry.pushedBase
  }

  const planned: Planned[] = []
  for (const [i, b] of active.entries()) {
    const pr = pullRequests[i]
    planned.push({
      label: b.entry.name,
      changes: b.changes,
      pullRequest: pr,
      text: pr === null ? await newText(sctx, b, options) : githubText(pr),
      branch: headOf(b.entry),
      pushed: await pushedVersion(sctx, b, pr),
    })
  }

  const plan = await ui.spin("Planning", () => planPublish(sctx, planned, options))
  if (options.dryRun) return reportDryRun(sctx, plan, options)
  const changes = summarize(plan)
  if (changes.length > 0) {
    for (const line of changes) out.line(line.icon, line.text)
    const go = options.auto || (await ui.confirm("Push these updates to GitHub?", true))
    if (!go) throw new StrataError("cancelled", "Nothing was pushed.")
  }

  const result = await executePublish(sctx, plan, options, {
    async published(index, tipCommit, number) {
      const { entry } = active[index]
      entry.pr = number
      const head = plan.entries[index].branch
      if (head !== entry.name) entry.head = head
      else delete entry.head
      await recordPushed(repo, entry, tipCommit, active[index].changes[0].parents[0])
      await writeState(repo, state)
    },
    async finish() {},
  })
  if (options.open) {
    for (const pr of pullRequests) {
      if (pr === null || !pr.isDraft) continue
      await ctx.gh.markReadyForReview(pr.number)
      out.line("📣", `Marked #${pr.number} ready for review`)
    }
  }
  return result
}

/** The pull request of each branch: the one the stack records, or an open one
 * whose branch is the local branch's name, pushed without strata */
async function findPullRequests(
  ctx: Ctx,
  branches: ResolvedBranch[],
): Promise<(PullRequest | null)[]> {
  const { gh } = ctx
  const known = await gh.pullRequests(branches.map((b) => b.entry.pr ?? null))
  return Promise.all(
    known.map(async (pr, i) => {
      if (pr !== null) return pr
      const open = (await gh.pullRequestsForBranch(branches[i].entry.name)).filter(
        (p) => p.state === "open",
      )
      return open.length === 1 ? gh.pullRequest(open[0].number) : null
    }),
  )
}

/** The version of the branch GitHub was last given: what strata last pushed, or
 * for a pull request strata is taking over, its head (gh stack pushes the local
 * commits themselves) */
async function pushedVersion(
  ctx: Ctx,
  branch: ResolvedBranch,
  pr: PullRequest | null,
): Promise<Planned["pushed"]> {
  const { repo } = ctx
  const { entry } = branch
  if (pr === null) return null
  if (
    entry.pr === pr.number &&
    entry.pushed !== undefined &&
    entry.pushedBase !== undefined
  ) {
    return { tip: entry.pushed, base: entry.pushedBase }
  }
  if (pr.headOid === null) return null
  const refs = await repo.fetchBranches([pr.head, pr.base])
  const head = refs.get(pr.head) ?? null
  if (head === null) return null
  const base = await repo.mergeBase(
    head,
    refs.get(pr.base) ?? (await repo.main(ctx.config)),
  )
  return base === null ? null : { tip: head, base }
}

/** The title and body of a new pull request: its commit's message, or for
 * several commits the branch name and their titles, with the title as the
 * person types it */
async function newText(
  ctx: Ctx,
  branch: ResolvedBranch,
  options: SubmitOptions,
): Promise<Text> {
  const text = defaultText(
    branch.entry.name,
    branch.changes.map((c) => c.description),
  )
  if (options.auto) return text
  const title = (
    await ctx.ui.text(`Title for the pull request of \`${branch.entry.name}\`:`, text.title)
  ).trim()
  return { ...text, title: title === "" ? text.title : title }
}

/** One line for each thing the plan does, for the person to confirm */
function summarize(plan: PublishPlan): { icon: string; text: string }[] {
  const lines: { icon: string; text: string }[] = []
  for (const stack of plan.toDissolve) {
    lines.push({ icon: "🧱", text: `Rebuild GitHub stack #${stack}` })
  }
  for (const entry of plan.entries) lines.push(...entryLines(entry))
  return lines
}

function entryLines(entry: PlannedEntry): { icon: string; text: string }[] {
  const { planned, plan, baseBranch } = entry
  const name = `\`${planned.label}\``
  if (plan.action === "create") {
    const commits = plural(planned.changes.length, "commit")
    return [
      { icon: "✨", text: `${name}: open a pull request on ${baseBranch} (${commits})` },
    ]
  }
  const number = `#${plan.pr.number}`
  if (plan.action === "none") {
    return plan.text === null
      ? []
      : [{ icon: "✍️", text: `${name} ${number}: update the ${plan.text} on GitHub` }]
  }
  const what: string[] = []
  if (plan.updates.includes("push")) what.push("add commits with your edits")
  if (plan.updates.includes("merge")) {
    what.push(`merge in ${baseBranch}`)
  }
  if (plan.updates.includes("retarget")) what.push(`point it at ${baseBranch}`)
  return [{ icon: "🔁", text: `${name} ${number}: ${what.join(", ")}` }]
}
