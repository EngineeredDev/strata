// The command line. Each command opens a context and calls the function that
// does the work. In a terminal, the log and the questions are drawn with
// Clack; otherwise (pipes, scripts, tests, --yes) the log is plain text and
// every question takes its default. With --json, the log goes to stderr and
// stdout gets the result or the error as one JSON document.

import { execFileSync, spawn } from "node:child_process"

import tab from "@bomb.sh/tab/commander"
import {
  Command,
  CommanderError,
  InvalidArgumentError,
  Option,
} from "@commander-js/extra-typings"

import pkg from "../package.json" with { type: "json" }

import { diff } from "./commands/diff.ts"
import { guardHook } from "./commands/guard.ts"
import { importGhStack } from "./commands/import.ts"
import { merge } from "./commands/merge.ts"
import { checkout, move, type Direction } from "./commands/navigate.ts"
import { abortOperation, continueOperation, restack } from "./commands/restack.ts"
import { add, init, remove, unstack } from "./commands/stack.ts"
import { submit } from "./commands/submit.ts"
import { renderView, view } from "./commands/view.ts"
import type { Flags } from "./config.ts"
import { openContext, openLocalContext, type Ctx, type LocalCtx } from "./context.ts"
import { StrataError, toStrataError, type MergeMethod, type SyncResult } from "./model.ts"
import { captureOut, defaultsUi, printError, type Out, type Ui } from "./output.ts"
import { readState, stackOf } from "./state.ts"
import { sync } from "./sync.ts"
import { pullRequestUrl } from "./text.ts"
import { clackOut, clackUi, errorLine, intro, outro } from "./ui.ts"

export interface Deps {
  cwd?: string
  env?: Record<string, string>
  fetch?: typeof fetch
  /** Takes one line or block of text at a time, like console.log. Passing it
   * makes the run non-interactive. */
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  sleep?: Ctx["sleep"]
  /** What `strata guard` reads, instead of the process's stdin */
  stdin?: string
}

/** The commands that show a Clack intro and outro in a terminal */
const FRAMED = new Set(["submit", "push", "sync", "rebase", "continue", "import", "merge"])

/** A pull request's or stack's number, as `12`, `#12`, or a pull request's
 * URL */
function parseNumber(value: string): number {
  const digits = value.match(/^#?(\d+)$/)?.[1] ?? value.match(/\/pull\/(\d+)\/?$/)?.[1]
  if (digits === undefined) {
    throw new InvalidArgumentError("Give a number, like 12 or #12.")
  }
  return Number(digits)
}

/** Run strata with `argv` (without the node and script paths). Returns the exit
 * code: 0 when the command did what it was asked, 1 when it refused or
 * failed, and 2 for a usage error. */
export async function main(argv: string[], deps: Deps = {}): Promise<number> {
  const stdout = deps.stdout ?? console.log
  const stderr = deps.stderr ?? console.error
  const cwd = deps.cwd ?? process.cwd()
  const terminal =
    deps.stdout === undefined &&
    Boolean(process.stdout.isTTY && process.stdin.isTTY) &&
    process.env.CI !== "true"

  const program = new Command("strata")
    .description(
      "Stacked GitHub pull requests from plain git branches, without force-pushes",
    )
    .version(pkg.version)
    .option("-y, --yes", "don't ask anything: take every default")
    .option("--json", "print the result or the error as JSON, and the log on stderr")
    .option("--token <token>", "GitHub token (default: strata.token, then `gh auth token`)")
    .option(
      "--repository <owner/repo>",
      "GitHub repository (default: strata.repository, then the remote's URL)",
    )
    .option(
      "--remote <name>",
      "the git remote to fetch from and push to (default: strata.remote)",
    )
    .addOption(
      new Option(
        "--tree",
        "strata view: each branch indented past the one below it",
      ).conflicts("list"),
    )
    .addOption(new Option("--list", "strata view: the stack as one straight column"))
    .configureHelp({ showGlobalOptions: true })
    .exitOverride()
    .configureOutput({
      writeOut: (text) => stdout(text.replace(/\n$/, "")),
      writeErr: (text) => stderr(text.replace(/\n$/, "")),
    })

  const json = () => !!program.opts().json
  const interactive = () => terminal && !json() && !program.opts().yes
  let framed = false
  let command: string | null = null
  let result: unknown
  // Options are parsed before a command logs anything, so the log can pick
  // its form then
  let clackLog: (Out & { warnings: string[] }) | null = null
  const plain = captureOut((text) => (json() ? stderr : stdout)(text))
  const out: Out & { warnings: string[] } = {
    get warnings() {
      return clackLog?.warnings ?? plain.warnings
    },
    line: (icon, text) => (clackLog ?? plain).line(icon, text),
    warn: (text) => (clackLog ?? plain).warn(text),
    raw: (text) => (clackLog ?? plain).raw(text),
  }
  const ui = (): Ui => (interactive() ? clackUi(() => framed) : defaultsUi)

  program.hook("preAction", (_program, action) => {
    command = action.name() === "strata" ? "view" : action.name()
    if (interactive()) {
      clackLog = clackOut()
      if (FRAMED.has(command)) {
        intro(`strata ${command}`)
        framed = true
      }
    }
  })

  const flags = (): Flags => {
    const { token, repository, remote } = program.opts()
    return { token, repository, remote }
  }
  const local = (): Promise<LocalCtx> =>
    openLocalContext(cwd, { flags: flags(), env: deps.env, out, ui: ui() })
  const remote = (): Promise<Ctx> =>
    openContext(cwd, {
      flags: flags(),
      env: deps.env,
      fetch: deps.fetch,
      out,
      ui: ui(),
      sleep: deps.sleep,
    })
  const color = () =>
    deps.stdout === undefined && Boolean(process.stdout.isTTY) && !process.env.NO_COLOR

  /** After a sync that moved branches with pull requests: submit, unless the
   * person says no, so they update as after `gh stack sync` */
  const afterSync = async (ctx: Ctx, synced: SyncResult, wanted: boolean) => {
    if (synced.dryRun || !synced.rebased || synced.remaining.length === 0) return synced
    const go =
      wanted &&
      (await ctx.ui.confirm("Submit now, to update the remaining pull requests?", true))
    if (!go) {
      out.line("👉", "Run `strata submit` to update the remaining pull requests.")
      return synced
    }
    return { ...synced, submitted: await submit(ctx, { draft: ctx.config.draft }) }
  }

  const showView = async (options: { all?: boolean; local?: boolean; short?: boolean }) => {
    const ctx = await local()
    let gh = null
    if (!options.local) {
      try {
        gh = (await remote()).gh
      } catch (e) {
        if (!(e instanceof StrataError && e.code === "config")) throw e
        out.warn(`${e.message} Showing the local state only.`)
      }
    }
    const stacks = await view(ctx, gh, options)
    result = stacks
    if (json()) return
    // Piped, there is no width: 100 columns suits a pager or an agent
    const columns = deps.stdout === undefined ? (process.stdout.columns ?? 100) : 100
    const { tree, list } = program.opts()
    const layout = tree ? "tree" : list || options.short ? "list" : ctx.config.view
    for (const line of renderView(stacks, { color: color(), columns, layout })) stdout(line)
  }

  program.action(() => showView({}))

  program
    .command("view")
    .alias("ls")
    .description("Show the current stack, with each pull request's review and checks")
    .option("-a, --all", "show every stack")
    .option("-l, --local", "don't ask GitHub for pull request status")
    .option("-s, --short", "the stack as one straight column (like --list)")
    .action(showView)

  program
    .command("init")
    .description(
      "Start a stack from the current branch, a new branch, or existing branches",
    )
    .argument(
      "[branches...]",
      "branches, bottom first (a single new name creates it at HEAD)",
    )
    .option("-b, --base <branch>", "the branch the bottom pull request targets")
    .addOption(new Option("--trunk <branch>", "the same as --base").hideHelp())
    .action(async (branches, options) => {
      const trunk = options.base ?? options.trunk
      result = await init(await local(), branches, { trunk })
    })

  program
    .command("add")
    .description("Create a branch at HEAD on top of the stack and check it out")
    .argument("[branch]", "the new branch's name (default: from the -m message)")
    .option("-m, --message <message>", "commit the staged changes to it with this message")
    .addOption(
      new Option("-A, --all", "stage every change first, untracked files too").conflicts(
        "update",
      ),
    )
    .option("-u, --update", "stage the changes to tracked files first")
    .action(async (branch, options) => {
      result = await add(await local(), branch, options)
    })

  program
    .command("remove")
    .alias("rm")
    .description("Take a branch out of its stack (the branch and its pull request stay)")
    .argument("[branch]", "the branch (default: the current one)")
    .action(async (branch) => {
      result = await remove(await local(), branch)
    })

  program
    .command("unstack")
    .alias("delete")
    .description(
      "Unstack the current stack on GitHub and stop tracking it (branches and pull requests stay)",
    )
    .argument(
      "[stack]",
      "a GitHub stack's number, instead of the current stack",
      parseNumber,
    )
    .option("--local", "only stop tracking it here; leave the stack on GitHub")
    .action(async (stack, options) => {
      result = await unstack(await local(), { ...options, stack }, remote)
    })

  const directions: [Direction, string][] = [
    ["up", "Check out the branch above"],
    ["down", "Check out the branch below"],
    ["top", "Check out the top branch of the stack"],
    ["bottom", "Check out the bottom branch of the stack"],
    ["trunk", "Check out the stack's main branch"],
  ]
  for (const [direction, description] of directions) {
    const command = program.command(direction).description(description)
    if (direction === "up" || direction === "down") {
      command.argument("[n]", "how many branches to move (default: 1)", parseNumber)
    }
    command.action(async (n?: unknown) => {
      result = await move(await local(), direction, typeof n === "number" ? n : 1)
    })
  }

  for (const [name, description] of [
    [
      "checkout",
      "Check out a branch, a pull request, or a GitHub stack (pick a branch when not named)",
    ],
    ["switch", "Check out a branch of a stack (pick one when not named)"],
  ]) {
    const command = program.command(name)
    if (name === "checkout") command.alias("co")
    command
      .description(description)
      .argument(
        "[target]",
        "a branch, a pull request's number or URL, or a GitHub stack's number",
      )
      .action(async (target) => {
        result = await checkout(await local(), target, remote)
      })
  }

  program
    .command("rebase")
    .aliases(["restack", "rs"])
    .description("Move each branch onto the one below it, after a lower branch changed")
    .argument(
      "[branch]",
      "the branch --upstack and --downstack count from (default: the current one)",
    )
    .option("--trunk", "also move the bottom branch onto the newest main branch")
    .option("--no-trunk", "leave the bottom branch where it is (the default)")
    .addOption(
      new Option("--upstack", "only the branch and the branches above it").conflicts(
        "downstack",
      ),
    )
    .option("--downstack", "only the branches from the bottom up to the branch")
    .addOption(
      new Option(
        "--continue",
        "finish a rebase that stopped on a conflict, like `strata continue`",
      ).conflicts(["abort", "upstack", "downstack", "trunk"]),
    )
    .addOption(
      new Option(
        "--abort",
        "stop a rebase that stopped on a conflict, like `strata abort`",
      ).conflicts(["upstack", "downstack", "trunk"]),
    )
    .action(async (branch, options) => {
      if (options.continue) return resume()
      if (options.abort) {
        result = await abortOperation(await local())
        return
      }
      const { trunk, upstack, downstack } = options
      result = await restack(await local(), { trunk, upstack, downstack, branch })
    })

  /** Finish the rebase that stopped, then the restack or sync it was part of */
  const resume = async () => {
    const ctx = await remote()
    const kind = (await readState(ctx.repo)).operation?.kind
    const resumed = await continueOperation(ctx)
    result = kind === "sync" ? await afterSync(ctx, resumed as SyncResult, true) : resumed
  }

  program
    .command("continue")
    .description("Finish a rebase or sync that stopped on a conflict")
    .action(resume)

  program
    .command("abort")
    .description("Stop a rebase or sync that stopped on a conflict")
    .action(async () => {
      result = await abortOperation(await local())
    })

  program
    .command("submit")
    .alias("s")
    .description(
      "Open or update the stack's pull requests, adding commits (never force-pushing)",
    )
    .option("--dry-run", "show what would happen, changing nothing")
    .option("--draft", "open new pull requests as drafts (default: strata.draft)")
    .option("--no-draft", "open new pull requests ready for review, despite strata.draft")
    .option(
      "--open",
      "open new pull requests ready for review, and take drafts out of draft",
    )
    .option("--auto", "ask nothing: titles from the commits, and push without confirming")
    .option(
      "-m, --message <message>",
      "message for the last commit of each update (default: Update, or Merge … for a merge)",
    )
    .option(
      "--recreate-closed",
      "open new pull requests for branches whose pull requests were closed",
    )
    .option(
      "--discard-remote-changes",
      "push even if someone else pushed to a pull request; their commits stay in its history but leave its diff",
    )
    .action(async (options) => {
      const ctx = await remote()
      const draft = options.open ? false : (options.draft ?? ctx.config.draft)
      result = await submit(ctx, { ...options, draft })
    })

  program
    .command("push")
    .description(
      "Update the pull requests that exist, adding commits (opens no new ones: see submit)",
    )
    .option("--dry-run", "show what would happen, changing nothing")
    .option(
      "-m, --message <message>",
      "message for the last commit of each update (default: Update, or Merge … for a merge)",
    )
    .option(
      "--discard-remote-changes",
      "push even if someone else pushed to a pull request; their commits stay in its history but leave its diff",
    )
    .action(async (options) => {
      const ctx = await remote()
      result = await submit(ctx, {
        ...options,
        existingOnly: true,
        draft: ctx.config.draft,
      })
    })

  program
    .command("sync")
    .description(
      "Delete branches whose pull requests merged, move the rest onto main, and submit",
    )
    .option("--dry-run", "show what would happen, changing nothing")
    .option("--no-submit", "don't submit afterwards")
    .addOption(
      new Option(
        "--prune",
        "accepted for gh stack: merged branches are always deleted",
      ).hideHelp(),
    )
    .action(async (options) => {
      const ctx = await remote()
      const synced = await sync(ctx, { dryRun: options.dryRun })
      result = await afterSync(ctx, synced, options.submit)
    })

  program
    .command("merge")
    .description(
      "Merge the stack's pull requests on GitHub, bottom first, all at once or none",
    )
    .argument(
      "[target]",
      "a pull request, merged with the ones below it, or a GitHub stack's number (default: pick from the current stack)",
      parseNumber,
    )
    .addOption(new Option("--squash", "squash and merge").conflicts(["merge", "rebase"]))
    .addOption(new Option("--merge", "create a merge commit").conflicts("rebase"))
    .option("--rebase", "rebase and merge")
    .addOption(
      new Option("--merge-method <method>", "squash, merge, or rebase")
        .choices(["squash", "merge", "rebase"] as const)
        .conflicts(["squash", "merge", "rebase"]),
    )
    .option("--no-sync", "don't run `strata sync` afterwards")
    .action(async (target, options) => {
      const ctx = await remote()
      const method: MergeMethod | undefined =
        options.mergeMethod ??
        (options.squash
          ? "squash"
          : options.merge
            ? "merge"
            : options.rebase
              ? "rebase"
              : undefined)
      const merged = await merge(ctx, { target, method })
      result = merged
      if (merged.queued || !merged.current || !options.sync) return
      const go = await ctx.ui.confirm("Sync now, to delete the merged branches?", true)
      if (!go) {
        out.line("👉", "Run `strata sync` to delete the merged branches.")
        return
      }
      const synced = await afterSync(ctx, await sync(ctx), true)
      result = { ...merged, synced }
    })

  program
    .command("diff")
    .description(
      "Show what changed in a branch since the last submit (what reviewers will see)",
    )
    .argument("[branch]", "the branch (default: the current one)")
    .option("--commits", "compare commit by commit with git range-diff")
    .option("--stat", "show only which files changed")
    .action(async (branch, options) => {
      const ctx = await local()
      const planned = await diff(ctx, branch, options)
      result = planned
      if (json()) return
      out.line("🔍", planned.note)
      if (planned.empty) return
      const args = [...planned.args]
      if (options.stat && args[0] === "diff") args.splice(1, 0, "--stat")
      if (terminal) await inherit("git", args, ctx.repo.root)
      else {
        const output = await ctx.repo.git(args)
        if (output.stdout !== "") stdout(output.stdout.replace(/\n$/, ""))
      }
    })

  program
    .command("guard", { hidden: true })
    .description(
      "The Claude Code plugin's PreToolUse hook: deny Bash commands that push a stack's branches behind strata's back",
    )
    .action(async () => {
      const reason = await guardHook(deps.stdin ?? (await readStdin()), cwd, deps.env)
      if (reason === null) return
      stdout(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: reason,
          },
        }),
      )
    })

  program
    .command("import")
    .description("Take over the current branch's gh stack")
    .action(async () => {
      result = await importGhStack(await local())
    })

  program
    .command("open")
    .description("Open a branch's pull request in the browser")
    .argument("[branch]", "the branch (default: the current one)")
    .action(async (branch) => {
      const ctx = await remote()
      const state = await readState(ctx.repo)
      const found = await stackOf(ctx.repo, state, branch)
      const entry = found.index === null ? undefined : found.stack.branches[found.index]
      if (entry?.pr === undefined) {
        throw new StrataError(
          "usage",
          `\`${found.branch}\` has no pull request yet. Run \`strata submit\`.`,
        )
      }
      const url = pullRequestUrl(ctx.config, entry.pr)
      result = { url }
      if (!json()) stdout(url)
      if (terminal) openInBrowser(url)
    })

  const completion = tab(program as unknown as Parameters<typeof tab>[0])
  for (const [name, arg] of [
    ["switch", "target"],
    ["checkout", "target"],
    ["rebase", "branch"],
    ["init", "branches"],
    ["remove", "branch"],
    ["diff", "branch"],
    ["open", "branch"],
  ]) {
    const argument = completion.commands.get(name)?.arguments.get(arg)
    if (argument) {
      argument.handler = (complete) => {
        for (const branch of localBranchesSync(cwd)) complete(branch, "")
      }
    }
  }

  const print = (document: object) =>
    stdout(JSON.stringify({ ...document, warnings: out.warnings }, null, 2))
  try {
    await program.parseAsync(argv, { from: "user" })
    if (json()) print({ ok: true, command, result })
    if (framed) outro("Done")
    return 0
  } catch (e) {
    if (e instanceof CommanderError) {
      // Help and --version end with exit code 0, and commander has printed
      // why anything else failed
      if (e.exitCode === 0) return 0
      if (json())
        print({ ok: false, command, error: { code: "usage", message: e.message } })
      return 2
    }
    const error = toStrataError(e)
    if (clackLog !== null) {
      errorLine(error.messages.join("\n"))
      if (framed) outro(error.code === "cancelled" ? "Cancelled" : "Stopped")
    } else printError(plain, error)
    if (json()) {
      const partial = error.partial === undefined ? {} : { partial: error.partial }
      print({ ok: false, command, error: error.toJSON(), ...partial })
    }
    return error.code === "usage" ? 2 : 1
  }
}

/** Everything on stdin, or nothing when it is a terminal */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return ""
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

/** Run a command attached to the terminal, so a pager works, and wait */
function inherit(cmd: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: "inherit" })
    child.on("error", reject)
    child.on("exit", () => resolve())
  })
}

function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]]
  spawn(cmd, args, { stdio: "ignore", detached: true }).unref()
}

/** The local branches, for completions, which can't wait for a promise */
function localBranchesSync(cwd: string): string[] {
  try {
    return execFileSync(
      "git",
      ["for-each-ref", "--format=%(refname:short)", "refs/heads/"],
      {
        cwd,
        encoding: "utf8",
      },
    )
      .split("\n")
      .filter(Boolean)
  } catch {
    return []
  }
}
