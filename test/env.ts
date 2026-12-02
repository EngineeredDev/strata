// A git clone whose `origin` is a bare repository behind the fake GitHub, plus
// helpers for driving git and strata and checking the result.

import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect } from "vitest"
import { main } from "../src/cli.ts"
import { run } from "../src/proc.ts"
import { FakeGitHub, type FakePullRequest } from "./fake_github.ts"

/** Set STRATA_TEST_VERBOSE=1 to print every command and its output */
const verbose = Boolean(process.env.STRATA_TEST_VERBOSE)

/** A command's result: whether it succeeded, and its output */
export interface Outcome {
  success: boolean
  /** stdout and stderr, in the order they were written */
  text: string
  /** The text with whitespace runs collapsed to one space, for substring checks */
  flat: string
}

/** strata's outcome: its exit code, and stdout alone, too */
export type StrataOutcome = Outcome & { code: number; stdout: string }

const outcome = (success: boolean, text: string): Outcome => ({
  success,
  text,
  flat: text.trim().split(/\s+/).join(" "),
})

function succeeded(result: Outcome, what: string): void {
  expect(result.success, `${what} failed:\n${result.text}`).toBe(true)
}

export class TestEnv {
  readonly root: string
  readonly work: string
  readonly seed: string
  readonly gh: FakeGitHub
  /** The variables every git call gets over `process.env`, and the `env`
   * that strata's `main` gets */
  readonly env: Record<string, string>

  private constructor(root: string, gh: FakeGitHub, env: Record<string, string>) {
    this.root = root
    this.work = join(root, "work")
    this.seed = join(root, "seed")
    this.gh = gh
    this.env = env
  }

  /** A temp root with `remote.git` (bare, branch `main`, one commit pushed
   * from the `seed` clone), the fake GitHub on it, and a `work` clone.
   * Dispose of it with `await using`. */
  static async create(options: { stacks?: boolean } = {}): Promise<TestEnv> {
    const root = await mkdtemp(join(tmpdir(), "strata-test-"))
    const env = {
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      NO_COLOR: "1",
    }
    await writeFile(
      env.GIT_CONFIG_GLOBAL,
      `[init]
	defaultBranch = main
[advice]
	detachedHead = false
[strata]
	repository = fake/repo
	token = fake-token
	apiUrl = https://api.github.test
`,
    )
    const remote = join(root, "remote.git")
    const seed = join(root, "seed")
    const ok = async (cwd: string, args: string[]) =>
      succeeded(await command(cwd, env, "git", args), `git ${args.join(" ")}`)
    await ok(root, ["init", "-q", "--bare", "-b", "main", remote])
    await ok(root, ["clone", "-q", remote, seed])
    await writeFile(join(seed, "README"), "hello\n")
    await ok(seed, ["add", "README"])
    await ok(seed, ["commit", "-q", "-m", "Initial commit"])
    await ok(seed, ["push", "-q", "origin", "main"])
    await ok(root, ["clone", "-q", remote, join(root, "work")])

    const gh = new FakeGitHub({
      owner: "fake",
      name: "repo",
      gitDir: remote,
      stacksEnabled: options.stacks ?? true,
    })
    return new TestEnv(root, gh, env)
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await rm(this.root, { recursive: true, force: true })
  }

  // -- commands --------------------------------------------------------------

  /** Run git in the work clone and require it to succeed. Returns its
   * output, trimmed. */
  git(args: string[]): Promise<string> {
    return this.gitIn(this.work, args)
  }

  /** Run git in the work clone, whether or not it succeeds */
  tryGit(args: string[]): Promise<Outcome> {
    return command(this.work, this.env, "git", args)
  }

  /** Run git in `cwd` and require it to succeed. Returns its output, trimmed. */
  async gitIn(cwd: string, args: string[]): Promise<string> {
    const result = await command(cwd, this.env, "git", args)
    succeeded(result, `git ${args.join(" ")}`)
    return result.stdout.trim()
  }

  /** Run strata's CLI in this process and return its outcome, whether or not it
   * succeeded */
  async tryStrata(args: string[], options: { cwd?: string } = {}): Promise<StrataOutcome> {
    let text = ""
    let stdout = ""
    const code = await main(args, {
      cwd: options.cwd ?? this.work,
      env: this.env,
      fetch: this.gh.fetch,
      stdout: (line) => {
        text += `${line}\n`
        stdout += `${line}\n`
      },
      stderr: (line) => void (text += `${line}\n`),
      sleep: async () => {},
    })
    if (verbose) console.error(`$ strata ${args.join(" ")} (exit ${code})\n${text}`)
    return { ...outcome(code === 0, text), code, stdout }
  }

  /** Run strata's CLI and require it to succeed */
  async strata(args: string[], options: { cwd?: string } = {}): Promise<StrataOutcome> {
    const result = await this.tryStrata(args, options)
    succeeded(result, `strata ${args.join(" ")}`)
    return result
  }

  /** strata with --json, required to succeed. Returns the result. */
  async strataJson(args: string[]): Promise<any> {
    const { stdout, text } = await this.strata([...args, "--json"])
    try {
      return JSON.parse(stdout).result
    } catch (error) {
      throw new Error(
        `strata ${args.join(" ")} --json printed no JSON (${error}):\n${text}`,
      )
    }
  }

  /** Write a file and commit it on the current branch. Returns the commit. */
  async commit(title: string, path: string, content: string): Promise<string> {
    await writeFile(join(this.work, path), content)
    await this.git(["add", path])
    await this.git(["commit", "-q", "-m", title])
    return this.git(["rev-parse", "HEAD"])
  }

  /** A stack of one branch per name, each with one commit ("Change A" adding
   * `a.txt` for "a"), made with `strata init` and `strata add` */
  async stack(names: string[]): Promise<void> {
    for (const [i, name] of names.entries()) {
      await this.strata(i === 0 ? ["init", name] : ["add", name])
      await this.commit(`Change ${name.toUpperCase()}`, `${name}.txt`, `${name}\n`)
    }
  }

  /** `stack`, submitted. Returns the pull request of each branch. */
  async submitted(names: string[]): Promise<number[]> {
    await this.stack(names)
    await this.strata(["submit", "-m", "initial"])
    return this.prsOf(names)
  }

  /** A fake `gh` that answers `gh stack view --json` with `view` and logs its
   * calls to `<root>/gh.log`. strata finds it through STRATA_GH. */
  async fakeGhStack(view: unknown): Promise<void> {
    const path = join(this.root, "gh")
    const log = join(this.root, "gh.log")
    const json = join(this.root, "gh-stack.json")
    await writeFile(json, JSON.stringify(view))
    await writeFile(
      path,
      `#!/bin/sh
echo "$@" >> '${log}'
if [ "$1 $2" = "stack view" ]; then cat '${json}'; fi
exit 0
`,
    )
    await chmod(path, 0o755)
    this.env.STRATA_GH = path
  }

  // -- observations ----------------------------------------------------------

  /** The stack state strata keeps */
  async state(): Promise<any> {
    return JSON.parse(
      await readFile(join(this.work, ".git", "strata", "stacks.json"), "utf8"),
    )
  }

  /** The pull request numbers the state records for `branches` */
  async prsOf(branches: string[]): Promise<number[]> {
    const state = await this.state()
    const entries = state.stacks.flatMap((s: any) => s.branches)
    return branches.map((name) => {
      const entry = entries.find((e: any) => e.name === name)
      if (typeof entry?.pr !== "number") throw new Error(`${name} has no pull request`)
      return entry.pr
    })
  }

  /** A copy of a pull request's state on the fake */
  pr(number: number): FakePullRequest {
    const pr = this.gh.prs.get(number)
    if (!pr) throw new Error(`no pull request #${number}`)
    return structuredClone(pr)
  }

  /** A branch's head on GitHub */
  branch(name: string): string | undefined {
    return this.gh.branches().get(name)
  }

  headOf(number: number): string {
    const headRef = this.pr(number).headRef
    const head = this.branch(headRef)
    if (head === undefined) throw new Error(`PR #${number}'s branch ${headRef} is missing`)
    return head
  }

  heads(prs: number[]): string[] {
    return prs.map((n) => this.headOf(n))
  }

  /** git on the bare repository behind the fake */
  remoteGit(args: string[]): string {
    return this.gh.git(args)
  }

  isAncestor(ancestor: string, descendant: string): boolean {
    return this.gh.isAncestor(ancestor, descendant)
  }

  /** Whether `ancestor` is an ancestor of `descendant` in the work clone */
  async isLocalAncestor(ancestor: string, descendant: string): Promise<boolean> {
    return (await this.tryGit(["merge-base", "--is-ancestor", ancestor, descendant]))
      .success
  }

  /** The files a local branch changes on top of `below`, sorted */
  async filesIn(below: string, branch: string): Promise<string[]> {
    const listing = await this.git(["diff", "--name-only", `${below}...${branch}`])
    return listing.split(/\s+/).filter(Boolean).sort()
  }

  /** The files in GitHub's diff for a pull request */
  prFiles(number: number): string[] {
    const pr = this.pr(number)
    const heads = this.gh.branches()
    const head = heads.get(pr.headRef)!
    const mergeBase = this.remoteGit(["merge-base", heads.get(pr.baseRef)!, head])
    return this.remoteGit(["diff", "--name-only", mergeBase, head])
      .split(/\s+/)
      .filter(Boolean)
      .sort()
  }

  /** The subjects of a pull request's commits that its base lacks, oldest first */
  prCommits(number: number): string[] {
    const pr = this.pr(number)
    return this.remoteGit([
      "log",
      "--reverse",
      "--format=%s",
      `${pr.baseRef}..${pr.headRef}`,
    ])
      .split("\n")
      .filter(Boolean)
  }

  /** The open members of each stack, leaving out stacks with none */
  activeStacks(): number[][] {
    return [...this.gh.stacks.values()]
      .map((members) => this.gh.active(members))
      .filter((active) => active.length > 0)
  }

  requestCount(): number {
    return this.gh.requests.length
  }

  /** The write requests (POST, PATCH, and PUT) to the REST API since `from` */
  writesSince(from: number): string[] {
    return this.gh.requests
      .slice(from)
      .filter(
        (r) => ["POST", "PATCH", "PUT"].includes(r.method) && r.path.includes("/repos/"),
      )
      .map((r) => `${r.method} ${r.path}`)
  }

  /** The tree of a local revision */
  treeOf(rev: string): Promise<string> {
    return this.git(["rev-parse", `${rev}^{tree}`])
  }

  /** The tree of a pull request's head */
  treeOfPr(number: number): string {
    return this.remoteGit(["rev-parse", `${this.headOf(number)}^{tree}`])
  }

  async localBranches(): Promise<string[]> {
    const listing = await this.git([
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads/",
    ])
    return listing.split("\n").filter(Boolean).sort()
  }

  currentBranch(): Promise<string> {
    return this.git(["symbolic-ref", "--short", "HEAD"])
  }

  /** Commit a new file on main from another clone and push it, as a colleague
   * would */
  async pushToMain(path: string, content: string): Promise<void> {
    await this.gitIn(this.seed, ["pull", "-q", "origin", "main"])
    await writeFile(join(this.seed, path), content)
    await this.gitIn(this.seed, ["add", path])
    await this.gitIn(this.seed, ["commit", "-q", "-m", `Add ${path}`])
    await this.gitIn(this.seed, ["push", "-q", "origin", "main"])
  }

  /** Commit a file on a pull request's branch from another clone and push it,
   * as a colleague would. Returns the branch's new head. */
  async pushToPrBranch(number: number, path: string, content: string): Promise<string> {
    const branch = this.pr(number).headRef
    await this.gitIn(this.seed, ["fetch", "-q", "origin", branch])
    await this.gitIn(this.seed, ["checkout", "-q", "-B", "colleague", "FETCH_HEAD"])
    await writeFile(join(this.seed, path), content)
    await this.gitIn(this.seed, ["add", path])
    await this.gitIn(this.seed, ["commit", "-q", "-m", `Change ${path}`])
    await this.gitIn(this.seed, ["push", "-q", "origin", `HEAD:${branch}`])
    await this.gitIn(this.seed, ["checkout", "-q", "main"])
    return this.headOf(number)
  }
}

async function command(
  cwd: string,
  env: Record<string, string>,
  program: string,
  args: string[],
): Promise<Outcome & { stdout: string }> {
  const output = await run(program, args, { cwd, env: { ...process.env, ...env } })
  const text = output.stdout + output.stderr
  if (verbose) console.error(`$ ${program} ${args.join(" ")}\n${text}`)
  return { ...outcome(output.success, text), stdout: output.stdout }
}

/** Every pull request targets the one below, shows only its own branch's
 * files, and has that branch's tree, and the pull requests form one active
 * stack */
export async function checkChain(
  env: TestEnv,
  branches: string[],
  prs: number[],
): Promise<void> {
  for (const [i, number] of prs.entries()) {
    const pr = env.pr(number)
    const base = i === 0 ? "main" : env.pr(prs[i - 1]).headRef
    expect(pr.state, `PR #${number} is ${pr.state} (${pr.closedReason})`).toBe("open")
    expect(pr.baseRef, `PR #${number}'s base`).toBe(base)
    const below = i === 0 ? "origin/main" : branches[i - 1]
    expect(env.prFiles(number), `files in PR #${number}'s diff`).toEqual(
      await env.filesIn(below, branches[i]),
    )
    expect(env.treeOfPr(number), `PR #${number}'s tree vs local branch`).toBe(
      await env.treeOf(branches[i]),
    )
  }
  if (prs.length > 1) {
    expect(env.activeStacks(), `expected stack ${prs.join(", ")}`).toContainEqual(prs)
  }
}
