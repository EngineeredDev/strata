// Tests of the commands around submit and sync: building a stack, moving
// around it, `strata view`, `strata diff`, and `strata import` of a gh stack.

import { writeFile } from "node:fs/promises"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, it } from "vitest"
import { checkChain, TestEnv } from "./env.ts"

describe.concurrent("building and moving around a stack", () => {
  it("init, add, and the moves between branches", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a", "b", "c"])
    expect(await env.currentBranch()).toBe("c")
    await env.strata(["bottom"])
    expect(await env.currentBranch()).toBe("a")
    await env.strata(["up"])
    expect(await env.currentBranch()).toBe("b")
    await env.strata(["top"])
    expect(await env.currentBranch()).toBe("c")
    await env.strata(["down"])
    expect(await env.currentBranch()).toBe("b")
    await env.strata(["trunk"])
    expect(await env.currentBranch()).toBe("main")
    await env.strata(["switch", "c"])
    expect(await env.currentBranch()).toBe("c")
    const up = await env.tryStrata(["up"])
    expect(up.code).toBe(2)
    expect(up.flat).toContain("is the top of the stack")
  })

  it("add refuses below the top", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a", "b"])
    await env.strata(["bottom"])
    const out = await env.tryStrata(["add", "x"])
    expect(out.flat).toContain("Run `strata top` first")
  })

  it("init takes existing branches, bottom first", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.git(["switch", "-q", "-c", "one"])
    await env.commit("One", "one.txt", "1\n")
    await env.git(["switch", "-q", "-c", "two"])
    await env.commit("Two", "two.txt", "2\n")
    const result = await env.strataJson(["init", "one", "two"])
    expect(result.branches).toEqual(["one", "two"])
    const prs = (await env.strata(["submit"]), await env.prsOf(["one", "two"]))
    await checkChain(env, ["one", "two"], prs)
  })

  it("init refuses a branch that is already in a stack", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a"])
    const out = await env.tryStrata(["init", "a"])
    expect(out.flat).toContain("already in a stack")
  })

  it("remove leaves the branch, and its commits count for the branch above", async ({
    expect,
  }) => {
    await using env = await TestEnv.create()
    await env.stack(["a", "b", "c"])
    await env.strata(["remove", "b"])
    const state = await env.state()
    expect(state.stacks[0].branches.map((b: any) => b.name)).toEqual(["a", "c"])
    expect(await env.localBranches()).toContain("b")
    await env.strata(["submit"])
    const prs = await env.prsOf(["a", "c"])
    expect(env.prFiles(prs[1])).toEqual(["b.txt", "c.txt"])
  })

  it("unstack forgets the stack", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a", "b"])
    await env.strata(["unstack"])
    expect((await env.state()).stacks).toEqual([])
    expect(await env.localBranches()).toEqual(["a", "b", "main"])
  })
})

describe.concurrent("view", () => {
  it("shows each branch top first, with its pull request", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    env.gh.review(prs[0], "reviewer", "APPROVED")
    env.gh.checks.set(prs[0], "SUCCESS")
    env.gh.checks.set(prs[1], "FAILURE")
    await env.strata(["add", "c"])
    await env.commit("Change C", "c.txt", "c\n")
    const out = await env.strata([])
    const lines = out.stdout.trimEnd().split("\n")
    expect(lines).toEqual([
      "    ╭─● c  no PR · 1 commit · not submitted  ← you are here",
      `  ╭─○ b  #${prs[1]} · checks ✗ · 1 commit`,
      `╭─○ a  #${prs[0]} · approved · checks ✓ · 1 commit`,
      "◆ origin/main",
    ])
  })

  it("draws a straight list with strata.view list or --list", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    const list = [
      `○ b  #${prs[1]} · 1 commit`,
      `● a  #${prs[0]} · 1 commit  ← you are here`,
    ]
    const lines = async (args: string[]) =>
      (await env.strata(args)).stdout.trimEnd().split("\n")
    await env.strata(["bottom"])
    expect((await lines(["ls", "--list"])).slice(0, 2)).toEqual(list)
    await env.git(["config", "strata.view", "list"])
    expect((await lines([])).slice(0, 2)).toEqual(list)
    expect((await lines(["--tree"]))[0]).toMatch(/^ {2}╭─○ b/)
    await env.git(["config", "strata.view", "sideways"])
    expect((await env.tryStrata([])).flat).toContain("set it to `tree` or `list`")
  })

  it("tells what changed since the last submit, without GitHub", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.submitted(["a", "b", "c"])
    await env.strata(["bottom"])
    await env.commit("More A", "a2.txt", "a2\n")
    await env.strata(["restack"])
    await env.strata(["up"])
    await writeFile(join(env.work, "b.txt"), "b, revised\n")
    await env.git(["commit", "-q", "-a", "--amend", "--no-edit"])
    await env.strata(["restack"])
    const [result] = await env.strataJson(["view", "--local"])
    const since = result.branches.map((b: any) => b.since)
    expect(since).toEqual([
      { kind: "ahead", commits: 1 },
      { kind: "edited" },
      { kind: "rebased" },
    ])
    expect(result.branches.every((b: any) => b.status === null)).toBe(true)
  })
})

describe.concurrent("diff", () => {
  it("shows only the branch's own edits since the last submit", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.submitted(["a", "b"])
    await env.strata(["bottom"])
    await env.commit("More A", "a2.txt", "a2\n")
    await env.strata(["restack"])
    await env.strata(["top"])
    await writeFile(join(env.work, "b.txt"), "b, revised\n")
    await env.git(["commit", "-q", "-a", "--amend", "--no-edit"])

    const out = await env.strata(["diff"])
    expect(out.text).toContain("What changed in `b` since the last submit")
    expect(out.text).toContain("+b, revised")
    expect(out.text, "a's new commit is not b's edit").not.toContain("a2.txt")

    const stat = await env.strata(["diff", "a", "--stat"])
    expect(stat.text).toContain("a2.txt")
  })

  it("says when nothing changed", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.submitted(["a"])
    const out = await env.strata(["diff"])
    expect(out.text).toContain("as they were at the last submit")
  })

  it("shows everything for a branch never submitted", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a"])
    const result = await env.strataJson(["diff"])
    expect(result.kind).toBe("full")
  })
})

describe.concurrent("import", () => {
  it("takes over a gh stack and its pull requests", async ({ expect }) => {
    await using env = await TestEnv.create()
    // A stack as gh stack leaves it: local branches pushed as they are
    for (const [i, name] of ["a", "b"].entries()) {
      await env.git(["switch", "-q", "-c", name])
      await env.commit(`Change ${name.toUpperCase()}`, `${name}.txt`, `${name}\n`)
      await env.git(["push", "-q", "origin", name])
      env.gh.openPrOutsideStrata(
        name,
        i === 0 ? "main" : "a",
        `Change ${name.toUpperCase()}`,
      )
    }
    const prs = [1, 2]
    env.gh.stackOutsideStrata(prs)
    const base = await env.git(["rev-parse", "main"])
    await env.fakeGhStack({
      trunk: "main",
      currentBranch: "b",
      branches: [
        { name: "a", base, pr: { number: 1, state: "OPEN" } },
        {
          name: "b",
          base: await env.git(["rev-parse", "a"]),
          pr: { number: 2, state: "OPEN" },
        },
      ],
    })
    const oldHeads = env.heads(prs)

    const result = await env.strataJson(["import"])
    expect(result.branches).toEqual(["a", "b"])
    expect(result.untracked).toBe(true)
    const log = await readFile(join(env.root, "gh.log"), "utf8")
    expect(log).toContain("stack unstack --local")

    // An amend after the import goes up as new commits, not a force-push
    await env.strata(["bottom"])
    await writeFile(join(env.work, "a.txt"), "a, revised\n")
    await env.git(["commit", "-q", "-a", "--amend", "--no-edit"])
    await env.strata(["restack"])
    await env.strata(["submit"])
    expect(env.gh.prs.size).toBe(2)
    for (const [i, n] of prs.entries()) {
      expect(env.isAncestor(oldHeads[i], env.headOf(n)), `#${n} was force-pushed`).toBe(
        true,
      )
    }
    await checkChain(env, ["a", "b"], prs)
  })
})
