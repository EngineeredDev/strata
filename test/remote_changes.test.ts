// What submit does when a pull request's branch has commits that its local
// branch lacks: someone else's push stops it, while GitHub's own rewrites
// (the rebase of a stack after a merge in the web UI) and the person's own
// edits since the last submit don't.

import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, it } from "vitest"
import { checkChain, TestEnv } from "./env.ts"

const REMEDY = "--discard-remote-changes"

/** Amend the commit at the tip of `branch` so `path` has `content` */
async function amend(env: TestEnv, branch: string, path: string, content: string) {
  await env.strata(["switch", branch])
  await writeFile(join(env.work, path), content)
  await env.git(["commit", "-q", "-a", "--amend", "--no-edit"])
}

describe.concurrent("remote changes", () => {
  it("refuses to drop a colleague's push", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    await env.pushToPrBranch(prs[0], "a-fix.txt", "fix\n")
    // A local edit to the other pull request must not matter
    await amend(env, "b", "b.txt", "b, edited\n")
    const before = env.heads(prs)

    const out = await env.tryStrata(["submit"])
    expect(out.success, `submit should refuse:\n${out.text}`).toBe(false)
    expect(out.flat).toContain(`#${prs[0]} has commits that are not in the local change`)
    expect(out.flat).toContain(REMEDY)
    expect(env.heads(prs), "nothing may be pushed").toEqual(before)

    await env.strata(["submit", REMEDY])
    await checkChain(env, ["a", "b"], prs)
    expect(env.prFiles(prs[0]), "the colleague's file is dropped").toEqual(["a.txt"])
  })

  it("refuses when a colleague edits the same lines", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a"])
    await env.pushToPrBranch(prs[0], "a.txt", "a, by a colleague\n")
    const out = await env.tryStrata(["submit"])
    expect(out.success, `submit should refuse:\n${out.text}`).toBe(false)
    expect(out.flat).toContain(REMEDY)
  })

  it("allows the person's own edits to the same lines, round after round", async () => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b"])
    for (const round of [1, 2]) {
      await amend(env, "a", "a.txt", `a, round ${round}\n`)
      await env.strata(["restack"])
      await env.strata(["submit", "-m", `round ${round}`])
      await checkChain(env, ["a", "b"], prs)
    }
  })

  it("allows GitHub's rebase after a merge in the web UI", async () => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b", "c"])
    env.gh.mergeOnGithub(prs[0])
    await env.strata(["sync"])
    await amend(env, "c", "c.txt", "c, edited after sync\n")
    await env.strata(["submit", "-m", "after sync"])
    await checkChain(env, ["b", "c"], prs.slice(1))
  })

  it("allows GitHub's rebase when main moved on before and after the merge", async () => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b", "c"])
    await env.pushToMain("before-merge.txt", "1\n")
    env.gh.mergeOnGithub(prs[0])
    await env.pushToMain("after-merge.txt", "2\n")
    await env.strata(["sync"])
    await amend(env, "c", "c.txt", "c, edited after sync\n")
    await env.strata(["submit", "-m", "after sync"])
    await checkChain(env, ["b", "c"], prs.slice(1))
  })

  it("refuses a colleague's push after GitHub's rebase", async ({ expect }) => {
    await using env = await TestEnv.create()
    const prs = await env.submitted(["a", "b", "c"])
    env.gh.mergeOnGithub(prs[0])
    await env.strata(["sync"])
    await env.strata(["submit"])
    await env.pushToPrBranch(prs[2], "c-fix.txt", "fix\n")
    const out = await env.tryStrata(["submit"])
    expect(out.success, `submit should refuse:\n${out.text}`).toBe(false)
    expect(out.flat).toContain("commits that are not in the local change")
  })
})
