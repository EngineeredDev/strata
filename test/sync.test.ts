// Scenario tests of `strata sync` after pull requests merge in GitHub's web UI,
// and of restack conflicts with `strata continue` and `strata abort`.

import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, it } from "vitest"
import { checkChain, TestEnv } from "./env.ts"

describe.concurrent("sync", () => {
  it("deletes merged branches and moves the rest onto main", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b", "c"])
    env.gh.mergeOnGithub(prs[0])
    const out = await env.strata(["sync"])
    expect(out.text).toContain(`#${prs[0]} merged`)
    expect(await env.localBranches()).toEqual(["b", "c", "main"])
    expect(await env.currentBranch(), "still on the branch it was on").toBe("c")
    const state = await env.state()
    expect(state.stacks[0].branches.map((b: any) => b.name)).toEqual(["b", "c"])
    const main = env.branch("main")!
    expect(await env.git(["merge-base", "--is-ancestor", main, "b"]).then(() => true)).toBe(
      true,
    )
    expect(await env.git(["rev-parse", "main"]), "local main fast-forwarded").toBe(main)

    await env.strata(["submit"])
    await checkChain(env, ["b", "c"], prs.slice(1))
  })

  it("leaves the stack when everything merged", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    env.gh.mergeOnGithub(prs[1])
    const out = await env.strata(["sync"])
    expect(out.text).toContain("Every pull request in this stack has merged")
    expect(await env.localBranches()).toEqual(["main"])
    expect(await env.currentBranch()).toBe("main")
    expect((await env.state()).stacks).toEqual([])
  })

  it("does nothing when nothing merged", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.submitted(["a", "b"])
    const before = await env.git(["rev-parse", "a", "b"])
    await env.pushToMain("other.txt", "other\n")
    const out = await env.strata(["sync"])
    expect(out.text).toContain("Nothing in this stack has merged")
    expect(await env.git(["rev-parse", "a", "b"]), "main moving alone moves nothing").toBe(
      before,
    )
  })

  it("keeps a branch with edits that did not merge", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    await env.strata(["bottom"])
    await env.commit("Unpublished", "a-extra.txt", "extra\n")
    env.gh.mergeOnGithub(prs[0])
    const out = await env.tryStrata(["sync"])
    expect(out.code).toBe(1)
    expect(out.flat).toContain("has commits that are not in what merged")
    expect(await env.localBranches()).toEqual(["a", "b", "main"])
  })

  it("dry run changes nothing", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    env.gh.mergeOnGithub(prs[0])
    const out = await env.strata(["sync", "--dry-run"])
    expect(out.text).toContain("Would delete `a`")
    expect(await env.localBranches()).toEqual(["a", "b", "main"])
  })

  it("moves the stack when GitHub rebased it onto a newer main", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    await env.pushToMain("other.txt", "other\n")
    env.gh.rebaseStackOnGithub(prs[0])
    const out = await env.strata(["sync"])
    expect(out.text).toContain("GitHub moved")
    const main = env.branch("main")!
    expect((await env.tryGit(["merge-base", "--is-ancestor", main, "a"])).success).toBe(
      true,
    )
    await env.strata(["submit"])
    await checkChain(env, ["a", "b"], prs)
  })
})

describe.concurrent("restack conflicts", () => {
  it("stops on a conflict and continues after it is resolved", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.strata(["init", "a"])
    await env.commit("Change A", "shared.txt", "a\n")
    await env.strata(["add", "b"])
    await env.commit("Change B", "shared.txt", "a\nb\n")
    await env.strata(["bottom"])
    await writeFile(join(env.work, "shared.txt"), "a, revised\n")
    await env.git(["commit", "-q", "-a", "--amend", "--no-edit"])

    const stopped = await env.tryStrata(["restack"])
    expect(stopped.code).toBe(1)
    expect(stopped.flat).toContain("Conflict while moving `b` onto `a`")
    expect(stopped.flat).toContain("strata continue")
    const blocked = await env.tryStrata(["restack"])
    expect(blocked.flat).toContain("A rebase is in progress")

    await writeFile(join(env.work, "shared.txt"), "a, revised\nb\n")
    await env.git(["add", "shared.txt"])
    await env.strata(["continue"])
    expect(await env.currentBranch(), "back on the branch restack started from").toBe("a")
    expect((await env.tryGit(["merge-base", "--is-ancestor", "a", "b"])).success).toBe(true)
    expect(await env.git(["show", "b:shared.txt"])).toBe("a, revised\nb")
    expect((await env.state()).operation).toBeUndefined()
  })

  it("aborts a stopped restack", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.strata(["init", "a"])
    await env.commit("Change A", "shared.txt", "a\n")
    await env.strata(["add", "b"])
    await env.commit("Change B", "shared.txt", "a\nb\n")
    const oldB = await env.git(["rev-parse", "b"])
    await env.strata(["bottom"])
    await writeFile(join(env.work, "shared.txt"), "a, revised\n")
    await env.git(["commit", "-q", "-a", "--amend", "--no-edit"])
    await env.tryStrata(["restack"])
    await env.strata(["abort"])
    expect(await env.git(["rev-parse", "b"])).toBe(oldB)
    expect(await env.currentBranch()).toBe("a")
  })
})
