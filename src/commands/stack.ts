// Building stacks: `strata init` starts one from existing or new branches, `strata
// add` puts a new branch on top (and can commit to it), `strata remove` takes a
// branch out, and `strata unstack` forgets a whole stack, here and on GitHub.

import type { Ctx, LocalCtx } from "../context.ts"
import { StrataError, type StackResult } from "../model.ts"
import { stackConfig } from "../resolve.ts"
import { activePullRequests, stackContaining } from "../stacks.ts"
import {
  findStack,
  readState,
  stackOf,
  unpin,
  writeState,
  type BranchEntry,
  type Stack,
} from "../state.ts"
import { branchNameFrom, freeBranchName, trunkName } from "../text.ts"

export interface InitOptions {
  /** The main branch the stack's bottom pull request targets */
  trunk?: string
}

const describe = (stack: Stack): StackResult => ({
  trunk: stack.trunk,
  branches: stack.branches.map((b) => b.name),
})

/**
 * Start a stack. With no branches, from the checked-out branch, or on the
 * main branch, from a new branch the person names. With one branch that does
 * not exist, from a new branch at HEAD, which it checks out. Otherwise from
 * existing branches, bottom first.
 */
export async function init(
  ctx: LocalCtx,
  names: string[],
  options: InitOptions = {},
): Promise<StackResult> {
  const { repo, out, ui } = ctx
  const state = await readState(repo)
  const trunk = options.trunk ?? ctx.config.main
  const config = stackConfig(ctx.config, { trunk, branches: [] })
  const main = await repo.main(config)
  const current = await repo.currentBranch()

  if (names.length === 0) {
    if (current === null || current === trunk) {
      const name = (await ui.text("Name of the first branch of the stack:", "")).trim()
      if (name === "") {
        throw new StrataError(
          "usage",
          `You are on ${current ?? "a detached HEAD"}. Name the first branch: \`strata init <branch>\`.`,
        )
      }
      names = [name]
    } else names = [current]
  }

  const tips = new Map<string, string>()
  for (const name of names) {
    if (name === trunk) {
      throw new StrataError(
        "usage",
        `${trunk} is the stack's main branch; it can't be in the stack.`,
      )
    }
    const found = findStack(state, name)
    if (found !== null) {
      throw new StrataError(
        "exists",
        `\`${name}\` is already in a stack (${found.stack.branches.map((b) => b.name).join(" → ")}).`,
        { branch: name },
      )
    }
    const commit = await repo.branchCommit(name)
    if (commit !== null) tips.set(name, commit)
  }

  if (names.length === 1 && !tips.has(names[0])) {
    const head = await repo.ref("HEAD")
    if (head === null) throw new StrataError("git", "HEAD does not point to a commit yet.")
    await repo.createBranch(names[0], head)
    await repo.switchTo(names[0])
    tips.set(names[0], head)
    out.line("🌱", `Created \`${names[0]}\` and checked it out`)
  }
  const unknown = names.filter((n) => !tips.has(n))
  if (unknown.length > 0) {
    throw new StrataError(
      "usage",
      `No such branch: ${unknown.map((n) => `\`${n}\``).join(", ")}. To start a stack with a new branch, pass only its name.`,
    )
  }

  const branches: BranchEntry[] = []
  for (const [i, name] of names.entries()) {
    const tip = tips.get(name)!
    let base: string | null
    if (i === 0) base = await repo.mergeBase(main, tip)
    else {
      const below = tips.get(names[i - 1])!
      if (await repo.isAncestor(below, tip)) base = below
      else {
        base = await repo.mergeBase(below, tip)
        out.warn(
          `\`${name}\` is not on top of \`${names[i - 1]}\` yet. Run \`strata rebase\` to move it.`,
        )
      }
    }
    branches.push({ name, base })
  }
  const stack: Stack = { trunk, branches }
  state.stacks.push(stack)
  await writeState(repo, state)
  out.line("🧱", `Started a stack on ${trunkName(config)}: ${names.join(" → ")}`)
  return describe(stack)
}

export interface AddOptions {
  /** Commit with this message on the new branch */
  message?: string
  /** Stage every change first, untracked files too */
  all?: boolean
  /** Stage the changes to tracked files first */
  update?: boolean
}

/** Create a branch at HEAD on top of the stack, and check it out. With a
 * message (asked for when staging without one), commit the staged changes to
 * it; without a name, the branch is named after the message. */
export async function add(
  ctx: LocalCtx,
  name: string | undefined,
  options: AddOptions = {},
): Promise<StackResult> {
  const { repo, out, ui } = ctx
  const state = await readState(repo)
  const { stack, index, branch } = await stackOf(repo, state)
  const top = stack.branches.length - 1
  if (index !== top) {
    throw new StrataError(
      "usage",
      `\`strata add\` puts a branch on top of the stack, and \`${branch}\` is not its top. Run \`strata top\` first.`,
      { fix: ["strata top"] },
    )
  }
  let message = options.message
  if (message === undefined && (options.all || options.update)) {
    message = (await ui.text("Commit message:", "")).trim()
    if (message === "") throw new StrataError("usage", "Pass the commit message with -m.")
  }
  if (message !== undefined) {
    if (options.all) await repo.gitOk(["add", "--all"])
    else if (options.update) await repo.gitOk(["add", "--update"])
    if ((await repo.git(["diff", "--cached", "--quiet"])).success) {
      throw new StrataError(
        "usage",
        "Nothing is staged to commit. Stage changes with `git add`, or pass -A or -u.",
      )
    }
  }
  let wanted = name?.trim()
  if (wanted === undefined && message !== undefined) {
    const taken = new Set((await repo.localBranches()).keys())
    const fromMessage = branchNameFrom(message)
    if (fromMessage !== "") wanted = freeBranchName(taken, fromMessage)
  }
  wanted ??= (await ui.text("Name of the new branch:", "")).trim()
  if (wanted === "")
    throw new StrataError("usage", "Name the new branch: `strata add <branch>`.")
  if ((await repo.branchCommit(wanted)) !== null) {
    throw new StrataError(
      "exists",
      `\`${wanted}\` already exists. To put an existing branch in a stack, use \`strata init\` with every branch.`,
    )
  }
  const head = (await repo.ref("HEAD"))!
  await repo.createBranch(wanted, head)
  await repo.switchTo(wanted)
  stack.branches.push({ name: wanted, base: head })
  await writeState(repo, state)
  out.line("🌱", `Created \`${wanted}\` on top of \`${branch}\` and checked it out`)
  if (message !== undefined) {
    const commit = await repo.git(["commit", "--quiet", "-m", message])
    if (!commit.success) {
      throw new StrataError(
        "git",
        `Created \`${wanted}\`, but \`git commit\` failed: ${(commit.stderr || commit.stdout).trim()}`,
      )
    }
    out.line("📝", `Committed "${message.split("\n")[0]}"`)
  }
  return describe(stack)
}

/** Take a branch out of its stack, leaving the branch and its pull request.
 * Its commits stay in the branch above, which now counts them as its own. */
export async function remove(
  ctx: LocalCtx,
  name: string | undefined,
): Promise<StackResult> {
  const { repo, out } = ctx
  const state = await readState(repo)
  const { stack, index, branch } = await stackOf(repo, state, name)
  if (index === null)
    throw new StrataError("usage", `Name the branch to remove: \`strata remove <branch>\`.`)
  const [entry] = stack.branches.splice(index, 1)
  // The branch above now sits on what this one sat on
  const above = stack.branches[index]
  if (above !== undefined) above.base = entry.base
  if (stack.branches.length === 0) state.stacks = state.stacks.filter((s) => s !== stack)
  await writeState(repo, state)
  await unpin(repo, entry.name)
  out.line("✂️", `Removed \`${branch}\` from the stack. The branch itself is unchanged.`)
  if (above !== undefined) {
    out.line("  ", `Its commits now count as part of \`${above.name}\`.`)
  }
  return describe(stack)
}

export interface UnstackOptions {
  /** Only stop tracking it here; leave the stack on GitHub */
  local?: boolean
  /** The GitHub stack's number, instead of the current branch's stack */
  stack?: number
}

export interface UnstackResult {
  /** The branches no longer tracked here, bottom first; empty when no stack
   * here had the GitHub stack's pull requests */
  branches: string[]
  /** The GitHub stack unstacked, or null */
  github: number | null
}

/**
 * Stop tracking the current stack, or the one with the pull requests of
 * GitHub stack `options.stack`, and unstack it on GitHub unless
 * `options.local`. Branches and pull requests stay as they are. `connect`
 * opens GitHub, only when needed.
 */
export async function unstack(
  ctx: LocalCtx,
  options: UnstackOptions,
  connect: () => Promise<Ctx>,
): Promise<UnstackResult> {
  const { repo, out, ui } = ctx
  const state = await readState(repo)
  let stack: Stack | null = null
  let github: number | null = null
  let gh: Ctx["gh"] | null = null
  if (options.stack !== undefined) {
    gh = (await connect()).gh
    const remote = (await gh.listStacks())?.find((s) => s.number === options.stack)
    if (remote === undefined) {
      throw new StrataError("usage", `GitHub has no stack #${options.stack}.`)
    }
    github = remote.number
    const members = remote.pull_requests.map((p) => p.number)
    stack =
      state.stacks.find((s) => s.branches.some((b) => members.includes(b.pr ?? -1))) ?? null
  } else {
    stack = (await stackOf(repo, state)).stack
    const numbers = stack.branches.flatMap((b) => (b.pr === undefined ? [] : [b.pr]))
    if (!options.local && numbers.length > 0) {
      gh = (
        await connect().catch((e) => {
          if (e instanceof StrataError)
            e.context("Pass --local to only stop tracking it here.")
          throw e
        })
      ).gh
      const stacks = await gh.listStacks()
      const remote = stacks === null ? null : stackContaining(stacks, numbers[0])
      github = remote?.number ?? null
      if (remote !== null && activePullRequests(remote).length === 0) github = null
    }
  }
  const names = stack?.branches.map((b) => b.name) ?? []
  const what = [
    github !== null && !options.local ? `unstack GitHub stack #${github}` : null,
    stack !== null ? `stop tracking ${names.join(" → ")} here` : null,
  ].filter(Boolean)
  if (what.length === 0) {
    throw new StrataError(
      "usage",
      `No stack here has the pull requests of #${options.stack}.`,
    )
  }
  const sure = await ui.confirm(
    `${what.join(" and ").replace(/^./, (c) => c.toUpperCase())}? Branches and pull requests stay as they are.`,
    true,
  )
  if (!sure) throw new StrataError("cancelled", "Nothing changed.")
  if (github !== null && !options.local) {
    await gh!.unstack(github)
    out.line("🧱", `Unstacked GitHub stack #${github}`)
  } else github = null
  if (stack !== null) {
    state.stacks = state.stacks.filter((s) => s !== stack)
    await writeState(repo, state)
    for (const name of names) await unpin(repo, name)
    out.line("👋", `Stopped tracking ${names.join(" → ")}`)
  }
  return { branches: names, github }
}
