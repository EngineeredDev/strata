// Tests of the commands and flags named after gh stack's: `rebase` with its
// flags, `up`/`down` counts, `checkout` of pull requests and GitHub stacks,
// `add -m`, `unstack` on GitHub, `submit --open`, `push`, `sync` submitting
// afterwards, and `merge`.

import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, it } from "vitest"
import { checkChain, TestEnv } from "./env.ts"

describe.concurrent("gh stack's names", () => {
  it("rebase --downstack and --upstack move only part of the stack", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a", "b", "c"])
    await env.strata(["bottom"])
    await env.commit("More A", "a2.txt", "a2\n")
    const oldB = await env.git(["rev-parse", "b"])
    await env.strata(["up"])
    await env.strata(["rebase", "--downstack"])
    expect(await env.isLocalAncestor(await env.git(["rev-parse", "a"]), "b")).toBe(true)
    expect(await env.isLocalAncestor(oldB, "c"), "c stays on the old b").toBe(true)
    await env.strata(["rebase", "--upstack"])
    expect(await env.isLocalAncestor(await env.git(["rev-parse", "b"]), "c")).toBe(true)
    expect(await env.currentBranch()).toBe("b")
    const abort = await env.strata(["rebase", "--abort"])
    expect(abort.text).toContain("No rebase was in progress")
  })

  it("rebase --continue picks up a partial rebase where it stopped", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a", "b", "c"])
    await env.strata(["bottom"])
    await writeFile(join(env.work, "b.txt"), "a's version\n")
    await env.git(["add", "b.txt"])
    await env.git(["commit", "-q", "-m", "A touches b.txt"])
    await env.strata(["up"])
    const stopped = await env.tryStrata(["rebase", "--downstack"])
    expect(stopped.flat).toContain("Conflict while moving `b`")
    await writeFile(join(env.work, "b.txt"), "both\n")
    await env.git(["add", "b.txt"])
    await env.strata(["rebase", "--continue"])
    expect(await env.isLocalAncestor(await env.git(["rev-parse", "a"]), "b")).toBe(true)
    expect(
      await env.isLocalAncestor(await env.git(["rev-parse", "b"]), "c"),
      "the continued rebase stays --downstack",
    ).toBe(false)
  })

  it("up and down take a count, stopping at the ends", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a", "b", "c", "d"])
    await env.strata(["bottom"])
    await env.strata(["up", "2"])
    expect(await env.currentBranch()).toBe("c")
    await env.strata(["up", "5"])
    expect(await env.currentBranch()).toBe("d")
    await env.strata(["down", "2"])
    expect(await env.currentBranch()).toBe("b")
  })

  it("checkout takes a tracked pull request's number or URL", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    await env.strata(["checkout", `#${prs[0]}`])
    expect(await env.currentBranch()).toBe("a")
    await env.strata(["co", `https://github.com/fake/repo/pull/${prs[1]}`])
    expect(await env.currentBranch()).toBe("b")
    await env.strata(["switch", "a"])
    expect(await env.currentBranch()).toBe("a")
  })

  it("checkout pulls down a stack from GitHub", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b", "c"])
    await forget(env, ["a", "b", "c"])

    const result = await env.strataJson(["checkout", String(prs[1])])
    expect(result.pulled).toEqual(["a", "b", "c"])
    expect(await env.currentBranch()).toBe("b")
    expect(await env.prsOf(["a", "b", "c"])).toEqual(prs)
    const [view] = await env.strataJson(["view", "--local"])
    expect(view.branches.map((b: any) => b.since.kind)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
    ])

    // An amend goes up as new commits on the pull requests pulled down
    await env.strata(["bottom"])
    await writeFile(join(env.work, "a.txt"), "a, revised\n")
    await env.git(["commit", "-q", "-a", "--amend", "--no-edit"])
    await env.strata(["rebase"])
    const heads = env.heads(prs)
    await env.strata(["submit"])
    for (const [i, n] of prs.entries()) {
      expect(env.isAncestor(heads[i], env.headOf(n)), `#${n} was force-pushed`).toBe(true)
    }
    await checkChain(env, ["a", "b", "c"], prs)

    // A stack's number checks out its top
    await forget(env, ["a", "b", "c"])
    const [stack] = [...env.gh.stacks.keys()].filter(
      (n) => env.gh.active(env.gh.stacks.get(n)!).length > 0,
    )
    await env.strata(["checkout", String(stack)])
    expect(await env.currentBranch()).toBe("c")
  })

  it("checkout follows the bases without a GitHub stack", async ({ expect }) => {
    await using env = await TestEnv.create({ stacks: false })
    const prs = await env.submitted(["a", "b"])
    await forget(env, ["a", "b"])
    await env.strata(["checkout", String(prs[1])])
    expect(await env.prsOf(["a", "b"])).toEqual(prs)
  })

  it("add -A -m commits, and names the branch after the message", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a"])
    await writeFile(join(env.work, "new.txt"), "new\n")
    const empty = await env.tryStrata(["add", "-m", "Nothing staged"])
    expect(empty.flat).toContain("Nothing is staged")
    expect(await env.currentBranch()).toBe("a")

    await env.strata(["add", "-A", "-m", "Add the new file!"])
    expect(await env.currentBranch()).toBe("add-the-new-file")
    expect(await env.git(["log", "-1", "--format=%s"])).toBe("Add the new file!")
    expect(await env.git(["status", "--porcelain"])).toBe("")
    const state = await env.state()
    expect(state.stacks[0].branches.map((b: any) => b.name)).toEqual([
      "a",
      "add-the-new-file",
    ])
  })

  it("unstack unstacks on GitHub too, unless --local", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.submitted(["a", "b"])
    await env.strata(["unstack", "--local"])
    expect((await env.state()).stacks).toEqual([])
    expect(env.activeStacks()).toHaveLength(1)

    await using other = await TestEnv.create()
    await other.submitted(["a", "b"])
    const result = await other.strataJson(["delete"])
    expect(result.branches).toEqual(["a", "b"])
    expect((await other.state()).stacks).toEqual([])
    expect(other.activeStacks()).toEqual([])
  })

  it("unstack takes a GitHub stack's number", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.submitted(["a", "b"])
    const [stack] = env.gh.stacks.keys()
    await env.strata(["trunk"])
    await env.strata(["unstack", String(stack)])
    expect((await env.state()).stacks).toEqual([])
    expect(env.activeStacks()).toEqual([])
  })

  it("submit --open takes drafts out of draft", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a", "b"])
    await env.strata(["submit", "--draft"])
    const prs = await env.prsOf(["a", "b"])
    expect(prs.map((n) => env.pr(n).draft)).toEqual([true, true])
    const out = await env.strata(["submit", "--open"])
    expect(out.text).toContain(`Marked #${prs[0]} ready for review`)
    expect(prs.map((n) => env.pr(n).draft)).toEqual([false, false])
  })

  it("push updates the pull requests that exist and opens none", async ({ expect }) => {
    await using env = await TestEnv.create()
    const [pr] = await env.submitted(["a"])
    await env.strata(["add", "b"])
    await env.commit("Change B", "b.txt", "b\n")
    await env.strata(["bottom"])
    await env.commit("More A", "a2.txt", "a2\n")
    await env.strata(["rebase"])
    const out = await env.strata(["push"])
    expect(out.text).toContain("Not opening pull requests for `b`")
    expect(env.gh.prs.size).toBe(1)
    expect(env.prFiles(pr)).toEqual(["a.txt", "a2.txt"])
  })

  it("sync submits afterwards, unless --no-submit", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b", "c"])
    env.gh.mergeOnGithub(prs[0])
    const held = await env.strata(["sync", "--no-submit"])
    expect(held.text).toContain("Run `strata submit`")

    await using other = await TestEnv.create()
    const otherPrs = await other.submitted(["a", "b", "c"])
    other.gh.mergeOnGithub(otherPrs[0])
    const result = await other.strataJson(["sync"])
    expect(result.submitted.dryRun).toBe(false)
    await checkChain(other, ["b", "c"], otherPrs.slice(1))
  })

  it("merge merges up to a pull request, then syncs", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b", "c"])
    const result = await env.strataJson(["merge", String(prs[1]), "--squash"])
    expect(result.pullRequests).toEqual(prs.slice(0, 2))
    expect(prs.map((n) => env.pr(n).mergedAt !== null)).toEqual([true, true, false])
    expect(result.synced.deleted).toEqual(["a", "b"])
    expect(await env.localBranches()).toEqual(["c", "main"])
    await checkChain(env, ["c"], prs.slice(2))
  })

  it("merge takes the whole stack without a person, and --no-sync", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    const out = await env.strata(["merge", "--no-sync"])
    expect(out.text).toContain(`Merged #${prs[0]}, #${prs[1]} into main`)
    expect(prs.map((n) => env.pr(n).mergedAt !== null)).toEqual([true, true])
    expect(await env.localBranches(), "--no-sync deletes nothing").toEqual([
      "a",
      "b",
      "main",
    ])
  })

  it("merge refuses a draft", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a"])
    await env.strata(["submit", "--draft"])
    const out = await env.tryStrata(["merge"])
    expect(out.code).toBe(1)
    expect(out.flat).toContain("is a draft")
  })
})

/** Stop tracking `branches` here and delete them, as on a machine that never
 * had the stack */
async function forget(env: TestEnv, branches: string[]): Promise<void> {
  await env.strata(["unstack", "--local"])
  await env.git(["switch", "-q", "main"])
  await env.git(["branch", "-q", "-D", ...branches])
}
