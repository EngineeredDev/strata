// `strata guard`, the Claude Code plugin's PreToolUse hook for the Bash tool.
// It reads the hook's JSON and refuses shell commands that would push a
// stack's branches behind strata's back: `git push` to a stack branch, and
// `gh stack push`, `submit`, or `sync` on a stack strata manages. Anything it
// can't read, it lets through: it is a guardrail for agents, not a sandbox.

import { homedir } from "node:os"
import { basename, resolve } from "node:path"

import { Repo } from "../repo.ts"
import { headOf, readState } from "../state.ts"

/** Split a shell script into its simple commands, each a list of words.
 * Quotes and backslashes are honored, redirections are dropped, and
 * `$(…)` and backquotes stay in their word as written. */
export function splitScript(script: string): string[][] {
  const commands: string[][] = []
  let words: string[] = []
  let word: string | null = null
  // The next word is a redirection's target
  let target = false
  const endWord = () => {
    if (word !== null && !target) words.push(word)
    if (word !== null) target = false
    word = null
  }
  const endCommand = () => {
    endWord()
    if (words.length > 0) commands.push(words)
    words = []
  }
  const closing = (from: number, open: string, close: string) => {
    let depth = 0
    for (let j = from; j < script.length; j++) {
      if (script[j] === open) depth++
      else if (script[j] === close && --depth === 0) return j
    }
    return script.length - 1
  }

  for (let i = 0; i < script.length; i++) {
    const c = script[i]!
    if (c === "'") {
      const end = script.indexOf("'", i + 1)
      const stop = end === -1 ? script.length : end
      word = (word ?? "") + script.slice(i + 1, stop)
      i = stop
    } else if (c === '"') {
      word ??= ""
      for (i++; i < script.length && script[i] !== '"'; i++) {
        if (script[i] === "\\" && '"\\$`'.includes(script[i + 1] ?? "")) i++
        word += script[i]
      }
    } else if (c === "\\") {
      if (script[i + 1] !== undefined && script[i + 1] !== "\n") {
        word = (word ?? "") + script[i + 1]
      }
      i++
    } else if (c === "$" && script[i + 1] === "(") {
      const end = closing(i + 1, "(", ")")
      word = (word ?? "") + script.slice(i, end + 1)
      i = end
    } else if (c === "`") {
      const end = script.indexOf("`", i + 1)
      const stop = end === -1 ? script.length - 1 : end
      word = (word ?? "") + script.slice(i, stop + 1)
      i = stop
    } else if (c === "#" && word === null) {
      while (i + 1 < script.length && script[i + 1] !== "\n") i++
    } else if (c === ">" || c === "<") {
      // `2>&1`, `>> file`: drop a file descriptor number and the target
      if (word !== null && /^\d+$/.test(word)) word = null
      endWord()
      while ("<>&|".includes(script[i + 1] ?? " ")) i++
      target = true
    } else if (c === " " || c === "\t") {
      endWord()
    } else if (";&|\n()".includes(c)) {
      endCommand()
    } else {
      word = (word ?? "") + c
    }
  }
  endCommand()
  return commands
}

/** The words that run a command before its own: `env`, `sudo`, `VAR=value`… */
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "time", "sudo", "builtin"])
const SHELLS = new Set(["sh", "bash", "zsh", "dash"])

/** `words` without the variable assignments and wrappers before the command */
function unwrap(words: string[]): string[] {
  let i = 0
  while (i < words.length) {
    const w = words[i]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) i++
    else if (WRAPPERS.has(basename(w))) {
      i++
      while (i < words.length && words[i]!.startsWith("-")) i++
    } else break
  }
  return words.slice(i)
}

/** What a `git push` would update, from its arguments (after `push`) */
export interface PushTargets {
  /** Every branch: `--all`, `--branches`, `--mirror`, or `:` */
  all: boolean
  /** The current branch: no refspec, or `HEAD` */
  current: boolean
  /** A refspec git would expand (`$(…)`), so it may be the current branch */
  unknown: boolean
  /** Branch names, as on the remote */
  branches: string[]
}

/** The branches a `git push` would update, or null for a dry run */
export function pushTargets(args: string[]): PushTargets | null {
  const targets: PushTargets = { all: false, current: false, unknown: false, branches: [] }
  const positional: string[] = []
  let tagsOnly = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--") {
      positional.push(...args.slice(i + 1))
      break
    }
    if (arg === "--dry-run") return null
    if (arg === "--all" || arg === "--branches" || arg === "--mirror") targets.all = true
    else if (arg === "--tags") tagsOnly = true
    else if (["--push-option", "--repo", "--receive-pack", "--exec"].includes(arg)) i++
    else if (arg.startsWith("--")) continue
    else if (arg.startsWith("-") && arg.length > 1) {
      if (arg.includes("n")) return null
      if (arg.endsWith("o")) i++
    } else positional.push(arg)
  }
  const refspecs = positional.slice(1)
  if (refspecs.length === 0 && !targets.all && !tagsOnly) targets.current = true
  for (const refspec of refspecs) {
    const spec = refspec.replace(/^\+/, "")
    if (spec === ":") {
      targets.all = true
      continue
    }
    const colon = spec.indexOf(":")
    let dst =
      colon === -1 || colon === spec.length - 1
        ? spec.replace(/:$/, "")
        : spec.slice(colon + 1)
    if (dst === "HEAD" || dst === "@") targets.current = true
    else if (dst.includes("$") || dst.includes("`")) targets.unknown = true
    else {
      dst = dst.replace(/^refs\/heads\//, "")
      if (!dst.startsWith("refs/")) targets.branches.push(dst)
    }
  }
  return targets
}

/** One command that must not run, and why */
interface Push {
  kind: "git push" | "gh stack"
  words: string[]
  cwd: string
}

/** The pushes in a script, with the directory each runs in */
function findPushes(script: string, cwd: string, depth = 0): Push[] {
  const pushes: Push[] = []
  for (const command of splitScript(script)) {
    const words = unwrap(command)
    const name = basename(words[0] ?? "")
    if (name === "cd" || name === "pushd") {
      const dir = words[1]
      if (dir === undefined || dir === "~") cwd = homedir()
      else if (dir !== "-") cwd = resolve(cwd, dir.replace(/^~(?=\/)/, homedir()))
    } else if (SHELLS.has(name) && depth < 3) {
      const flag = words.findIndex((w, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(w))
      const inner = flag === -1 ? undefined : words[flag + 1]
      if (inner !== undefined) pushes.push(...findPushes(inner, cwd, depth + 1))
    } else if (name === "git") {
      let dir = cwd
      let i = 1
      for (; i < words.length; i++) {
        const w = words[i]!
        if (w === "-C") dir = resolve(dir, words[++i] ?? ".")
        else if (
          ["-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(w)
        )
          i++
        else if (!w.startsWith("-")) break
      }
      if (words[i] === "push")
        pushes.push({ kind: "git push", words: words.slice(i + 1), cwd: dir })
    } else if (name === "gh" && words[1] === "stack") {
      if (["push", "submit", "sync"].includes(words[2] ?? "")) {
        pushes.push({ kind: "gh stack", words: words.slice(2), cwd })
      }
    }
  }
  return pushes
}

/** The stack branches of the repository `cwd` is in, and its current branch */
async function stackBranches(cwd: string, env: Record<string, string>) {
  const repo = await Repo.open(cwd, env)
  const state = await readState(repo)
  const names = new Set(
    state.stacks.flatMap((s) => s.branches.flatMap((b) => [b.name, headOf(b)])),
  )
  return { names, current: await repo.currentBranch() }
}

const quote = (words: string[]) => `\`${words.join(" ")}\``

/** Why the Bash command must not run, or null to let it run */
export async function checkCommand(
  command: string,
  cwd: string,
  env: Record<string, string> = {},
): Promise<string | null> {
  if (!/\bpush\b|\bstack\b/.test(command)) return null
  for (const push of findPushes(command, cwd)) {
    let repo: Awaited<ReturnType<typeof stackBranches>>
    try {
      repo = await stackBranches(push.cwd, env)
    } catch {
      continue
    }
    const { names, current } = repo
    if (names.size === 0) continue
    // The current branch, when it is a stack's
    const here = current !== null && names.has(current) ? current : null

    if (push.kind === "gh stack") {
      if (here === null) continue
      return (
        `strata guard: ${quote(["gh", "stack", ...push.words])} force-pushes the branches of a stack that strata manages (\`${here}\` is in it), replacing the commits on its pull requests. ` +
        "Use `strata push` (update the pull requests), `strata submit` (also open new ones), or `strata sync` instead."
      )
    }

    const targets = pushTargets(push.words)
    if (targets === null) continue
    const hit = new Set(targets.branches.filter((b) => names.has(b)))
    if (here !== null && (targets.current || targets.unknown)) hit.add(here)
    if (targets.all) for (const name of names) hit.add(name)
    if (hit.size === 0) continue
    const listed = [...hit].map((b) => `\`${b}\``).join(", ")
    return (
      `strata guard: ${quote(["git", "push", ...push.words])} pushes ${listed}, ${hit.size === 1 ? "a branch" : "branches"} of a strata stack. ` +
      "strata builds what goes on a stack's pull request branches, and a direct push would replace those commits or fail against them. " +
      "Run `strata push` to update the existing pull requests, or `strata submit` to also open new ones. " +
      "If the user wants this push anyway, ask them to run it themselves."
    )
  }
  return null
}

/** The hook: given the PreToolUse JSON from Claude Code, why to deny the
 * Bash call, or null. Never throws. */
export async function guardHook(
  input: string,
  cwd: string,
  env: Record<string, string> = {},
): Promise<string | null> {
  try {
    const event = JSON.parse(input)
    const command = event?.tool_input?.command
    if (event?.tool_name !== "Bash" || typeof command !== "string") return null
    return await checkCommand(command, typeof event.cwd === "string" ? event.cwd : cwd, env)
  } catch {
    return null
  }
}
