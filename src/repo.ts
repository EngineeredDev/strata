// Every git call. Commands run at the worktree's root; the stack state lives
// in the common git directory, so every worktree of a repository shares it.

import { existsSync } from "node:fs"
import { isAbsolute, join } from "node:path"

import { StrataError, type Change, type Config } from "./model.ts"
import { run, type Output } from "./proc.ts"
import { mainRef } from "./text.ts"

const OID = /^[0-9a-f]{40}$/

export type RebaseOutcome = { ok: true } | { ok: false; output: string }

export class Repo {
  /** The worktree root */
  readonly root: string
  /** This worktree's git directory */
  readonly gitDir: string
  /** The git directory every worktree shares */
  readonly commonDir: string
  /** The GitHub remote, which `openContext` sets from the config */
  remote = "origin"
  readonly #env: NodeJS.ProcessEnv
  #trees = new Map<string, string>()

  private constructor(
    root: string,
    gitDir: string,
    commonDir: string,
    env: NodeJS.ProcessEnv,
  ) {
    this.root = root
    this.gitDir = gitDir
    this.commonDir = commonDir
    this.#env = env
  }

  /** `env` is merged over `process.env` for every child process */
  static async open(cwd: string, env: Record<string, string> = {}): Promise<Repo> {
    const merged = { ...process.env, ...env }
    const output = await run(
      "git",
      ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
      { cwd, env: merged },
    )
    if (!output.success) {
      throw new StrataError(
        "not_a_repository",
        "strata needs a git repository with a working tree. Could not find one in the current directory.",
      )
    }
    const [root, gitDir, commonDir] = output.stdout.trim().split("\n")
    const absolute = (path: string) => (isAbsolute(path) ? path : join(cwd, path))
    return new Repo(root, absolute(gitDir), absolute(commonDir), merged)
  }

  /** The environment of every child process */
  get env(): NodeJS.ProcessEnv {
    return this.#env
  }

  /** Where strata keeps its state */
  get stateDir(): string {
    return join(this.commonDir, "strata")
  }

  /** git …, run at the root. Never throws for a nonzero exit. */
  git(args: string[], options: { input?: string; env?: Record<string, string> } = {}) {
    return run("git", args, {
      cwd: this.root,
      env: { ...this.#env, ...options.env },
      input: options.input,
    })
  }

  /** Like `git`, but throws on a nonzero exit, and returns stdout */
  async gitOk(args: string[], env?: Record<string, string>): Promise<string> {
    const output = await this.git(args, { env })
    if (!output.success) {
      throw new StrataError("git", `git ${args[0]} failed: ${output.stderr.trim()}`)
    }
    return output.stdout
  }

  // -- reading ---------------------------------------------------------------

  /** The commits reachable from `tip` and not from `base`, bottom first */
  async commits(base: string, tip: string): Promise<Change[]> {
    const listing = await this.gitOk([
      "log",
      "-z",
      "--topo-order",
      "--reverse",
      "--format=%H%x1f%P%x1f%B",
      tip,
      `^${base}`,
      "--",
    ])
    return listing
      .split("\0")
      .filter((record) => record.trim() !== "")
      .map((record) => {
        const [commit, parents, description] = record.split("\x1f")
        return {
          commit: commit.trim(),
          parents: parents.trim() === "" ? [] : parents.trim().split(" "),
          description: description.replace(/\n+$/, "\n"),
        }
      })
  }

  async ref(name: string): Promise<string | null> {
    const output = await this.git(["rev-parse", "--verify", "--quiet", `${name}^{commit}`])
    return output.success ? output.stdout.trim() : null
  }

  /** The commit a local branch points to, or null */
  branchCommit(name: string): Promise<string | null> {
    return this.ref(`refs/heads/${name}`)
  }

  /** The checked-out branch, or null when HEAD is detached */
  async currentBranch(): Promise<string | null> {
    const output = await this.git(["symbolic-ref", "--short", "-q", "HEAD"])
    return output.success ? output.stdout.trim() : null
  }

  /** Every local branch with its commit */
  async localBranches(): Promise<Map<string, string>> {
    const listing = await this.gitOk([
      "for-each-ref",
      "--format=%(objectname) %(refname)",
      "refs/heads/",
    ])
    const branches = new Map<string, string>()
    for (const line of listing.split("\n")) {
      const space = line.indexOf(" ")
      if (space === -1) continue
      // Not refname:short, which says heads/<name> when a tag has the name too
      branches.set(line.slice(space + 1 + "refs/heads/".length), line.slice(0, space))
    }
    return branches
  }

  async tree(commit: string): Promise<string> {
    const tree = await this.treeIfPresent(commit)
    if (tree === null)
      throw new StrataError(
        "git",
        `git rev-parse failed: ${commit} is not a commit in this repository`,
      )
    return tree
  }

  /** A commit's tree never changes, so the trees of commit IDs are cached */
  async treeIfPresent(commit: string): Promise<string | null> {
    const cached = this.#trees.get(commit)
    if (cached !== undefined) return cached
    const output = await this.git(["rev-parse", "--verify", "--quiet", `${commit}^{tree}`])
    if (!output.success) return null
    const tree = output.stdout.trim()
    if (OID.test(commit)) this.#trees.set(commit, tree)
    return tree
  }

  /** Look up the trees of many commits in one git call, into the cache
   * `treeIfPresent` reads. Commits not in the repository are skipped. */
  async loadTrees(commits: Iterable<string>): Promise<void> {
    const wanted = [...new Set(commits)].filter((c) => OID.test(c) && !this.#trees.has(c))
    if (wanted.length === 0) return
    const output = await this.git(
      ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      {
        input: wanted.map((c) => `${c}^{tree}\n`).join(""),
      },
    )
    const lines = output.stdout.split("\n")
    for (const [i, commit] of wanted.entries()) {
      const [oid, type] = (lines[i] ?? "").split(" ")
      if (type === "tree") this.#trees.set(commit, oid)
    }
  }

  /** The commits only `b` has (`ahead`), and only `a` has (`behind`).
   * `behind` is empty when `a` is an ancestor of `b`. */
  async compare(a: string, b: string): Promise<{ ahead: string[]; behind: string[] }> {
    const output = await this.gitOk(["rev-list", "--left-right", `${a}...${b}`, "--"])
    const ahead: string[] = []
    const behind: string[] = []
    for (const line of output.split("\n")) {
      if (line.startsWith(">")) ahead.push(line.slice(1))
      else if (line.startsWith("<")) behind.push(line.slice(1))
    }
    return { ahead, behind }
  }

  /** How many commits `tip` has that `base` doesn't */
  async count(base: string, tip: string): Promise<number> {
    return Number((await this.gitOk(["rev-list", "--count", tip, `^${base}`, "--"])).trim())
  }

  async mergeBase(a: string, b: string): Promise<string | null> {
    const output = await this.git(["merge-base", a, b])
    if (output.code === 1 && output.stdout.trim() === "") return null
    if (!output.success)
      throw new StrataError("git", `git merge-base failed: ${output.stderr.trim()}`)
    return output.stdout.trim()
  }

  /** `ancestor` is `descendant` or one of its ancestors */
  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    const output = await this.git(["merge-base", "--is-ancestor", ancestor, descendant])
    if (output.code === 0 || output.code === 1) return output.code === 0
    throw new StrataError("git", `git merge-base failed: ${output.stderr.trim()}`)
  }

  /** Three-way merge of trees: `ours` with the changes from `base` to
   * `theirs` applied. null when the merge conflicts. */
  async mergeTrees(base: string, ours: string, theirs: string): Promise<string | null> {
    const output = await this.git([
      "merge-tree",
      "--write-tree",
      "--no-messages",
      `--merge-base=${base}`,
      ours,
      theirs,
    ])
    if (output.code === 0) return output.stdout.split("\n")[0].trim()
    if (output.code === 1) return null
    throw new StrataError("git", `git merge-tree failed: ${output.stderr.trim()}`)
  }

  /** Whether `tree` already has the changes from `from` to `to`: applying
   * them changes nothing and does not conflict. Unlike comparing trees, this
   * still holds when `tree` also has other changes, such as a newer main. */
  async treeContainsDiff(tree: string, from: string, to: string): Promise<boolean> {
    return (await this.mergeTrees(from, tree, to)) === tree
  }

  /** The non-merge commits of `head` not in `base`, oldest first */
  async nonMergeCommits(
    head: string,
    base: string,
  ): Promise<{ commit: string; parent: string; tree: string }[]> {
    const listing = await this.gitOk([
      "rev-list",
      "--topo-order",
      "--reverse",
      "--min-parents=1",
      "--max-parents=1",
      "--no-commit-header",
      "--format=%H %P %T",
      head,
      `^${base}`,
    ])
    return listing
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => {
        const [commit, parent, tree] = line.trim().split(" ")
        return { commit, parent, tree }
      })
  }

  /** The working tree has changes to tracked files */
  async isDirty(): Promise<boolean> {
    const output = await this.gitOk(["status", "--porcelain", "--untracked-files=no"])
    return output.trim() !== ""
  }

  /** A rebase is stopped in this worktree */
  rebaseInProgress(): boolean {
    return (
      existsSync(join(this.gitDir, "rebase-merge")) ||
      existsSync(join(this.gitDir, "rebase-apply"))
    )
  }

  /** The strata.* settings, by name without the prefix. Empty values count as
   * unset. */
  async settings(): Promise<Map<string, string>> {
    const output = await this.git(["config", "--get-regexp", "^strata\\."])
    const values = new Map<string, string>()
    for (const line of output.stdout.split("\n")) {
      const space = line.indexOf(" ")
      if (space === -1) continue
      const value = line.slice(space + 1).trim()
      if (value !== "") values.set(line.slice("strata.".length, space).toLowerCase(), value)
    }
    return values
  }

  /** The branch the remote's HEAD points to, such as "main", or null */
  async remoteHead(remote: string): Promise<string | null> {
    const output = await this.git([
      "symbolic-ref",
      "--short",
      "-q",
      `refs/remotes/${remote}/HEAD`,
    ])
    if (!output.success) return null
    const name = output.stdout.trim()
    return name.startsWith(`${remote}/`) ? name.slice(remote.length + 1) : null
  }

  // -- writing ---------------------------------------------------------------

  /** A commit with `like`'s author and committer, and the time now, so that
   * it shows up in GitHub's timeline in the right place */
  async commitTree(like: string, message: string, tree: string, parents: string[]) {
    const identity = await this.gitOk([
      "log",
      "-1",
      "--format=%an%x00%ae%x00%cn%x00%ce",
      like,
    ])
    const [authorName, authorEmail, committerName, committerEmail] = identity
      .replace(/\n$/, "")
      .split("\0")
    const output = await this.git(
      ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"],
      {
        input: message,
        env: {
          GIT_AUTHOR_NAME: authorName,
          GIT_AUTHOR_EMAIL: authorEmail,
          GIT_COMMITTER_NAME: committerName,
          GIT_COMMITTER_EMAIL: committerEmail,
        },
      },
    )
    if (!output.success)
      throw new StrataError("git", `git commit-tree failed: ${output.stderr.trim()}`)
    return output.stdout.trim()
  }

  async createBranch(name: string, at: string): Promise<void> {
    await this.gitOk(["branch", "--no-track", "--", name, at])
  }

  async switchTo(name: string): Promise<void> {
    const output = await this.git(["switch", "--quiet", "--", name])
    if (!output.success) {
      throw new StrataError("git", `Could not switch to ${name}: ${output.stderr.trim()}`)
    }
  }

  async deleteLocalBranch(name: string): Promise<void> {
    await this.gitOk(["branch", "-D", "--", name])
  }

  async updateRef(ref: string, commit: string): Promise<void> {
    await this.gitOk(["update-ref", ref, commit])
  }

  async deleteRef(ref: string): Promise<void> {
    await this.git(["update-ref", "-d", ref])
  }

  /** Rebase the commits of `branch` above `upstream` onto `onto`, checking
   * `branch` out. Stops, with the rebase in progress, on a conflict. */
  async rebaseOnto(onto: string, upstream: string, branch: string): Promise<RebaseOutcome> {
    const output = await this.git(
      ["rebase", "--no-update-refs", "--no-autosquash", "--onto", onto, upstream, branch],
      { env: { GIT_EDITOR: "true" } },
    )
    if (output.success) return { ok: true }
    if (!this.rebaseInProgress()) {
      throw new StrataError("git", `git rebase failed: ${output.stderr.trim()}`)
    }
    return { ok: false, output: (output.stdout + output.stderr).trim() }
  }

  /** Continue a stopped rebase after its conflicts are resolved */
  async rebaseContinue(): Promise<RebaseOutcome> {
    const output = await this.git(["rebase", "--continue"], {
      env: { GIT_EDITOR: "true" },
    })
    if (output.success) return { ok: true }
    if (!this.rebaseInProgress()) {
      throw new StrataError("git", `git rebase --continue failed: ${output.stderr.trim()}`)
    }
    return { ok: false, output: (output.stdout + output.stderr).trim() }
  }

  async rebaseAbort(): Promise<void> {
    await this.gitOk(["rebase", "--abort"])
  }

  // -- the remote --------------------------------------------------------------

  /** Push `commit` to `branch`. A commit that is not a descendant of the
   * branch's head is rejected, which is what keeps pushes append-only. */
  async push(commit: string, branch: string): Promise<void> {
    const output = await this.git([
      "push",
      "--atomic",
      "--no-verify",
      "--",
      this.remote,
      `${commit}:refs/heads/${branch}`,
    ])
    if (!output.success) {
      const error = new StrataError("git", "git push failed")
      for (const line of output.stderr.trim().split("\n"))
        if (line.trim()) error.context(line)
      throw error
    }
  }

  deleteRemoteBranch(branch: string): Promise<Output> {
    return this.git([
      "push",
      "--no-verify",
      "--delete",
      "--",
      this.remote,
      `refs/heads/${branch}`,
    ])
  }

  fetch(refspecs: string[]): Promise<Output> {
    return this.git([
      "fetch",
      "--quiet",
      "--no-write-fetch-head",
      "--",
      this.remote,
      ...refspecs,
    ])
  }

  /** Fetch the main branch into its remote-tracking ref */
  async fetchMain(config: Pick<Config, "main" | "remote">): Promise<void> {
    const output = await this.fetch([
      `+refs/heads/${config.main}:refs/remotes/${config.remote}/${config.main}`,
    ])
    if (!output.success) {
      throw new StrataError(
        "git",
        `Could not fetch ${config.main} from ${config.remote}: ${output.stderr.trim()}`,
      )
    }
  }

  /**
   * Fetch each remote branch in `branches` (deduplicated) into
   * `refs/remotes/<remote>/<branch>` and return each branch's local commit
   * OID, or null when missing. Forced refspecs follow rewritten pull request
   * branches (after a stacked merge, for example). A deleted branch on the
   * remote does not stop the remaining branches from being fetched.
   */
  async fetchBranches(branches: Iterable<string>): Promise<Map<string, string | null>> {
    const unique = [...new Set(branches)]
    if (unique.length === 0) return new Map()
    const refspec = (branch: string) =>
      `+refs/heads/${branch}:refs/remotes/${this.remote}/${branch}`
    const output = await this.fetch(unique.map(refspec))
    if (!output.success && unique.length > 1) {
      // One missing branch makes a multi-refspec fetch abort without updating
      // the rest. Find the branches that exist on the remote and fetch those.
      try {
        const existing = await this.remoteHeads(unique.map((b) => `refs/heads/${b}`))
        if (existing.size > 0) await this.fetch([...existing.keys()].map(refspec))
      } catch {
        // The refs stay as they were. Callers compare them with GitHub's heads.
      }
    }
    const oids = await Promise.all(
      unique.map((branch) => this.ref(`refs/remotes/${this.remote}/${branch}`)),
    )
    return new Map(unique.map((branch, i) => [branch, oids[i]]))
  }

  /** The branches on the remote that match one of `patterns` (globs of full
   * ref names), with their heads, by branch name */
  async remoteHeads(patterns: string[]): Promise<Map<string, string>> {
    const output = await this.git(["ls-remote", "--heads", "--", this.remote, ...patterns])
    if (!output.success)
      throw new StrataError("git", `git ls-remote failed: ${output.stderr.trim()}`)
    const heads = new Map<string, string>()
    for (const line of output.stdout.split("\n")) {
      const [oid, name] = line.split("\t")
      if (name?.startsWith("refs/heads/")) heads.set(name.slice("refs/heads/".length), oid)
    }
    return heads
  }

  /** The commit the main branch's remote-tracking ref points to */
  async main(config: Pick<Config, "main" | "remote">): Promise<string> {
    const main = await this.ref(mainRef(config))
    if (main === null)
      throw new StrataError(
        "git",
        `${config.remote}/${config.main} was not found. Run \`git fetch ${config.remote}\`, or set strata.trunk to the branch pull requests target.`,
      )
    return main
  }
}
