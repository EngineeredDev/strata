// The stacks strata tracks, in `<common git dir>/strata/stacks.json`, shared by every
// worktree. A stack is a trunk and its branches, bottom first; each branch
// remembers what it was last rebased onto and what the last submit pushed.
//
//   { "version": 1,
//     "stacks": [ { "trunk": "main",
//                   "branches": [ { "name": "auth", "base": "<sha>", "pr": 41,
//                                   "pushed": "<sha>", "pushedBase": "<sha>" },
//                                 { "name": "api", "base": "<sha>" } ] } ] }

import { randomBytes } from "node:crypto"
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { StrataError } from "./model.ts"
import type { Repo } from "./repo.ts"

export interface BranchEntry {
  name: string
  /** The commit this branch was last rebased onto: the tip of the branch
   * below, or a main commit for the bottom one. `restack` moves the branch's
   * commits above it. null when not known. */
  base: string | null
  pr?: number
  /** The pull request's branch on GitHub, when it is not `name` */
  head?: string
  /** The local tip when `submit` last pushed the branch or found it up to date */
  pushed?: string
  /** Where the branch's own commits started at that submit */
  pushedBase?: string
}

export interface Stack {
  /** The main branch the bottom pull request targets */
  trunk: string
  /** Bottom first */
  branches: BranchEntry[]
}

/** A rebase strata stopped in the middle of, which `strata continue` resumes */
export interface Operation {
  kind: "restack" | "sync"
  /** The branch to return to when it finishes */
  returnTo: string | null
  /** For a restack of part of a stack, its branches, bottom first */
  only?: string[]
}

export interface State {
  version: 1
  stacks: Stack[]
  operation?: Operation
}

const empty = (): State => ({ version: 1, stacks: [] })

const statePath = (repo: Repo) => join(repo.stateDir, "stacks.json")

export async function readState(repo: Repo): Promise<State> {
  let text: string
  try {
    text = await readFile(statePath(repo), "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return empty()
    throw new StrataError(
      "state",
      `Could not read ${statePath(repo)}: ${(e as Error).message}`,
    )
  }
  try {
    const value = JSON.parse(text)
    if (value?.version !== 1 || !Array.isArray(value.stacks))
      throw new Error("not version 1")
    return value as State
  } catch (e) {
    throw new StrataError(
      "state",
      `${statePath(repo)} is not a valid strata state file (${(e as Error).message}).`,
    )
  }
}

/** Write the state atomically: to a temporary file, then renamed over */
export async function writeState(repo: Repo, state: State): Promise<void> {
  const path = statePath(repo)
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`
  try {
    await mkdir(repo.stateDir, { recursive: true })
    await writeFile(temp, JSON.stringify(state, null, 2) + "\n")
    await rename(temp, path)
  } catch (e) {
    await unlink(temp).catch(() => {})
    throw new StrataError("state", `Could not write ${path}: ${(e as Error).message}`)
  }
}

/** The stack that has `branch`, and the branch's index in it */
export function findStack(
  state: State,
  branch: string,
): { stack: Stack; index: number } | null {
  for (const stack of state.stacks) {
    const index = stack.branches.findIndex((b) => b.name === branch)
    if (index !== -1) return { stack, index }
  }
  return null
}

/** The stack of the checked-out branch, or of `branch`. A stack's trunk
 * counts as being in the stack when exactly one stack has it. */
export async function stackOf(
  repo: Repo,
  state: State,
  branch?: string,
): Promise<{ stack: Stack; index: number | null; branch: string }> {
  const name = branch ?? (await repo.currentBranch())
  if (name === null) {
    throw new StrataError(
      "no_stack",
      "HEAD is detached, so there is no current stack. Check out a branch of a stack, or run `strata init`.",
    )
  }
  const found = findStack(state, name)
  if (found !== null) return { ...found, branch: name }
  const onTrunk = state.stacks.filter((s) => s.trunk === name)
  if (onTrunk.length === 1) return { stack: onTrunk[0], index: null, branch: name }
  throw new StrataError(
    "no_stack",
    `${name} is not in a stack. Run \`strata init\` to start one, or \`strata checkout\` to pick a branch of one.`,
    { branch: name },
  )
}

/** The pull request's branch on GitHub */
export const headOf = (entry: BranchEntry) => entry.head ?? entry.name

/** The ref that keeps the commit an entry last pushed in the repository, so
 * that garbage collection does not remove it once the branch moves on */
const pinRef = (name: string) => `refs/strata/pushed/${name}`

/** Record what a submit pushed for `entry`, and keep the commit */
export async function recordPushed(
  repo: Repo,
  entry: BranchEntry,
  tip: string,
  base: string,
): Promise<void> {
  entry.pushed = tip
  entry.pushedBase = base
  await repo.updateRef(pinRef(entry.name), tip)
}

/** Forget a branch's pushed commit, as when it leaves its stack */
export async function unpin(repo: Repo, name: string): Promise<void> {
  await repo.deleteRef(pinRef(name))
}
