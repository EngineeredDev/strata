// Tests of `strata guard`, the Claude Code hook that denies Bash commands
// pushing a stack's branches behind strata's back.

import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { describe, it } from "vitest"
import { main } from "../src/cli.ts"
import { pushTargets, splitScript } from "../src/commands/guard.ts"
import { TestEnv } from "./env.ts"

describe("splitScript", () => {
  it("splits on operators and honors quotes", ({ expect }) => {
    expect(
      splitScript(`git add . && git commit -m "a; b && c" ; git push origin 'x y'|cat`),
    ).toEqual([
      ["git", "add", "."],
      ["git", "commit", "-m", "a; b && c"],
      ["git", "push", "origin", "x y"],
      ["cat"],
    ])
  })

  it("drops redirections and comments, and keeps $(…) whole", ({ expect }) => {
    expect(splitScript("git push origin a 2>&1 > /tmp/log # push it")).toEqual([
      ["git", "push", "origin", "a"],
    ])
    expect(splitScript("git push -u origin $(git branch --show-current)")).toEqual([
      ["git", "push", "-u", "origin", "$(git branch --show-current)"],
    ])
  })
})

describe("pushTargets", () => {
  const targets = (args: string) => pushTargets(args.split(" ").filter(Boolean))

  it("reads refspecs, HEAD, and no refspec as the current branch", ({ expect }) => {
    expect(targets("origin a +b c:d HEAD:refs/heads/e :f")).toEqual({
      all: false,
      current: false,
      unknown: false,
      branches: ["a", "b", "d", "e", "f"],
    })
    expect(targets("-u origin HEAD")?.current).toBe(true)
    expect(targets("")?.current).toBe(true)
    expect(targets("--force-with-lease origin")?.current).toBe(true)
    expect(targets("origin $(git branch --show-current)")?.unknown).toBe(true)
  })

  it("knows dry runs, every branch, and tags", ({ expect }) => {
    expect(targets("--dry-run origin a")).toBeNull()
    expect(targets("-nf origin a")).toBeNull()
    expect(targets("--all origin")?.all).toBe(true)
    expect(targets("origin :")?.all).toBe(true)
    expect(targets("--tags origin")).toEqual({
      all: false,
      current: false,
      unknown: false,
      branches: [],
    })
    expect(targets("-o ci.skip origin a")?.branches).toEqual(["a"])
    expect(targets("origin refs/tags/v1")?.branches).toEqual([])
  })
})

describe.concurrent("strata guard", () => {
  /** What the hook prints for a Bash command: the deny reason, or null */
  async function guard(env: TestEnv, command: string, cwd = env.work) {
    let stdout = ""
    const code = await main(["guard"], {
      cwd,
      env: env.env,
      stdin: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
        cwd,
      }),
      stdout: (line) => void (stdout += line),
      stderr: () => {},
    })
    if (code !== 0) throw new Error(`strata guard exited ${code}`)
    if (stdout === "") return null
    const output = JSON.parse(stdout).hookSpecificOutput
    if (output.permissionDecision !== "deny") throw new Error(stdout)
    return output.permissionDecisionReason as string
  }

  it("denies pushes of stack branches", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a", "b"])
    for (const command of [
      "git push origin a",
      "git push --force origin b",
      "git push",
      "git push -u origin HEAD",
      "git push origin $(git branch --show-current)",
      "git push origin HEAD:refs/heads/a",
      "git push --all",
      `git add . && git commit -m "fix" && git push origin a`,
      `bash -c "git push origin a"`,
      "FOO=1 git -c push.default=current push origin a 2>&1",
      "gh stack push",
      "gh stack sync --prune",
    ]) {
      expect(await guard(env, command), command).toMatch(/^strata guard: /)
    }
    expect(await guard(env, "git push origin a")).toContain("`strata push`")
  })

  it("lets everything else through", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a", "b"])
    for (const command of [
      "git push origin main",
      "git push --dry-run origin a",
      "git push --tags",
      "git status",
      "strata push",
      `echo "git push origin a"`,
      `git commit -m "push the stack"`,
      "gh stack view --json",
      "gh pr view",
    ]) {
      expect(await guard(env, command), command).toBeNull()
    }
    // On main, a bare push and gh stack act on main, not on the stack
    await env.git(["switch", "-q", "main"])
    expect(await guard(env, "git push")).toBeNull()
    expect(await guard(env, "gh stack push")).toBeNull()
  })

  it("follows cd and git -C, and ignores repositories without stacks", async ({
    expect,
  }) => {
    await using env = await TestEnv.create()
    await env.stack(["a"])
    const elsewhere = join(env.root, "elsewhere")
    await mkdir(elsewhere)
    expect(await guard(env, "git push origin a", elsewhere)).toBeNull()
    expect(
      await guard(env, `cd ${env.work} && git push origin a`, elsewhere),
    ).not.toBeNull()
    expect(await guard(env, `git -C ${env.work} push origin a`, elsewhere)).not.toBeNull()
    expect(await guard(env, "git push origin a", env.seed)).toBeNull()
  })

  it("lets through what it can't read", async ({ expect }) => {
    await using env = await TestEnv.create()
    await env.stack(["a"])
    for (const stdin of ["", "not json", `{"tool_name":"Read","tool_input":{}}`]) {
      let stdout = ""
      const code = await main(["guard"], {
        cwd: env.work,
        env: env.env,
        stdin,
        stdout: (line) => void (stdout += line),
        stderr: () => {},
      })
      expect([code, stdout]).toEqual([0, ""])
    }
  })
})
