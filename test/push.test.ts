// Scenario tests of `strata submit`: opening a stack, reruns, amends and restacks,
// rebases onto main, appends, adopting pull requests pushed without strata, and
// what submit refuses before changing anything.

import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, it } from "vitest"
import { checkChain, TestEnv } from "./env.ts"

describe.concurrent("submit", () => {
  it("opens a stack of pull requests", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b", "c"])
    await checkChain(env, ["a", "b", "c"], prs)
    expect(prs.map((n) => env.pr(n).headRef)).toEqual(["a", "b", "c"])
    expect(env.pr(prs[1]).title).toBe("Change B")
  })

  it("does nothing on a rerun", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b", "c"])
    const branches = env.gh.branches()
    const before = env.requestCount()
    const out = await env.strata(["submit"])
    expect(env.gh.branches(), "rerun changed branches").toEqual(branches)
    expect(out.text).toContain("No update necessary")
    expect(env.writesSince(before), "rerun made changes").toEqual([])
    await checkChain(env, ["a", "b", "c"], prs)
  })

  it("adds commits after amending a middle branch and restacking", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b", "c"])
    const old = env.heads(prs)

    await env.strata(["down"])
    expect(await env.currentBranch()).toBe("b")
    await writeFile(join(env.work, "b.txt"), "b, revised\n")
    await env.git(["commit", "-q", "-a", "--amend", "--no-edit"])
    const view = await env.strataJson(["view", "--local"])
    expect(view[0].branches.map((b: any) => b.needsRestack)).toEqual([false, false, true])
    await env.strata(["restack"])
    expect(await env.currentBranch(), "restack goes back to the branch").toBe("b")
    await env.strata(["submit", "-m", "review feedback"])

    await checkChain(env, ["a", "b", "c"], prs)
    expect(env.headOf(prs[0]), "the bottom PR should not change").toBe(old[0])
    for (const [i, n] of prs.entries()) {
      if (i === 0) continue
      const head = env.headOf(n)
      expect(head, `PR #${n} was not updated`).not.toBe(old[i])
      expect(env.isAncestor(old[i], head), `PR #${n} lost its history`).toBe(true)
    }
    expect(env.remoteGit(["log", "-1", "--format=%s", env.headOf(prs[1])])).toBe(
      "review feedback",
    )
  })

  it("adds a merge of main after restacking onto it", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b", "c"])
    const old = env.heads(prs)
    await env.pushToMain("other.txt", "other\n")
    await env.strata(["restack", "--trunk"])
    const before = env.requestCount()
    await env.strata(["submit"])

    await checkChain(env, ["a", "b", "c"], prs)
    const main = env.branch("main")!
    for (const [i, n] of prs.entries()) {
      const head = env.headOf(n)
      expect(env.isAncestor(old[i], head), `PR #${n} was rewritten`).toBe(true)
      expect(env.isAncestor(main, head), `PR #${n} does not include main`).toBe(true)
    }
    expect(env.prFiles(prs[0])).toEqual(["a.txt"])
    expect(
      env.gh.requests
        .slice(before)
        .filter((r) => r.method === "POST" && r.path.includes("/stacks")),
      "a rebase should not touch the stack",
    ).toEqual([])
  })

  it("appends a new branch to the stack", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    await env.strata(["add", "c"])
    await env.commit("Change C", "c.txt", "c\n")
    await env.strata(["submit"])
    const all = await env.prsOf(["a", "b", "c"])
    expect(all.slice(0, 2)).toEqual(prs)
    await checkChain(env, ["a", "b", "c"], all)
  })

  it("skips a new top branch without commits", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a"])
    await env.strata(["add", "b"])
    const out = await env.strata(["submit"])
    expect(out.text).toContain("Skipping `b`")
    expect(env.gh.prs.size).toBe(1)
  })

  it("takes over a pull request pushed without strata", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.git(["switch", "-q", "-c", "a"])
    await env.commit("Change A", "a.txt", "a\n")
    await env.git(["push", "-q", "origin", "a"])
    const number = env.gh.openPrOutsideStrata("a", "main", "Change A")
    const old = env.headOf(number)
    await env.strata(["init"])
    await env.commit("More A", "a2.txt", "a2\n")
    const out = await env.strata(["submit"])
    expect(out.text).toContain(`Found #${number}`)
    expect(env.gh.prs.size, "no second pull request").toBe(1)
    expect(env.isAncestor(old, env.headOf(number))).toBe(true)
    expect(await env.prsOf(["a"])).toEqual([number])
    await checkChain(env, ["a"], [number])
  })

  it("names a new pull request's branch after a free name", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.gitIn(env.seed, ["push", "-q", "origin", "main:a"])
    await env.stack(["a"])
    await env.strata(["submit"])
    const [number] = await env.prsOf(["a"])
    expect(env.pr(number).headRef).toBe("a-2")
    expect((await env.state()).stacks[0].branches[0].head).toBe("a-2")
  })

  it("refuses to submit a stack that needs a restack", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    const old = env.heads(prs)
    await env.strata(["bottom"])
    await env.commit("More A", "a2.txt", "a2\n")
    const out = await env.tryStrata(["submit"])
    expect(out.code).toBe(1)
    expect(out.text).toContain("Run `strata rebase`")
    expect(env.heads(prs)).toEqual(old)
  })

  it("refuses when a pull request merged", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    env.gh.mergeOnGithub(prs[0])
    const out = await env.tryStrata(["submit"])
    expect(out.code).toBe(1)
    expect(out.text).toContain("strata sync")
  })

  it("dry run changes nothing", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a", "b"])
    const before = env.requestCount()
    const out = await env.strata(["submit", "--dry-run"])
    expect(out.text).toContain("Dry run complete")
    expect(env.writesSince(before)).toEqual([])
    expect(env.gh.prs.size).toBe(0)
  })

  it("opens drafts with strata.draft, and ready ones with --no-draft", async ({
    expect,
  }) => {
    await using env = await TestEnv.create()
    await env.git(["config", "strata.draft", "true"])
    await env.stack(["a", "b"])
    await env.strata(["submit"])
    expect(env.pr((await env.prsOf(["b"]))[0]).draft).toBe(true)
    await env.strata(["add", "c"])
    await env.commit("Change C", "c.txt", "c\n")
    await env.strata(["submit", "--no-draft"])
    expect(env.pr((await env.prsOf(["c"]))[0]).draft).toBe(false)
  })

  it("works without GitHub stacks", async ({ expect }) => {
    await using env = await TestEnv.create({ stacks: false })
    const prs = await env.submitted(["a", "b"])
    expect(env.pr(prs[1]).baseRef).toBe("a")
    expect(env.activeStacks()).toEqual([])
  })
})
