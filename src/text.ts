// Pure string functions: titles and bodies, branch names, and the small
// formatting helpers every layer uses.

import type { Config, PullRequest, Text, TextParts } from "./model.ts"

/** The main branch's remote-tracking ref */
export const mainRef = (config: Pick<Config, "main" | "remote">) =>
  `refs/remotes/${config.remote}/${config.main}`

/** The main branch's remote-tracking branch as people write it: origin/main */
export const trunkName = (config: Pick<Config, "main" | "remote">) =>
  `${config.remote}/${config.main}`

export const pullRequestUrl = (config: Pick<Config, "owner" | "repo">, number: number) =>
  `https://github.com/${config.owner}/${config.repo}/pull/${number}`

/** `arg` as one shell word, quoted when it has to be */
export const shellWord = (arg: string) =>
  /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`

/** The first eight characters of a commit ID, for messages */
export const short = (commit: string) => commit.slice(0, 8)

/** "#1, #2", with null for a pull request a dry run would create */
export const formatPrList = (numbers: (number | null)[]) =>
  numbers.map((n) => (n === null ? "a new pull request" : `#${n}`)).join(", ")

/** "1 commit", "2 commits" */
export const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`

/** A commit's title: the first line of its message */
export const firstLine = (description: string) => description.split("\n")[0].trim()

/**
 * A title and body normalized so they compare equal to GitHub's copy: a
 * trimmed title, and a body with `\n` line endings, without whitespace at the
 * end or blank lines at the start.
 */
export function normalizeText(title: string, body: string): Text {
  let rest = body.replaceAll("\r\n", "\n").trimEnd()
  for (;;) {
    const newline = rest.indexOf("\n")
    if (newline === -1 || rest.slice(0, newline).trim() !== "") break
    rest = rest.slice(newline + 1)
  }
  return { title: title.trim(), body: rest }
}

export const sameText = (a: Text, b: Text) => a.title === b.title && a.body === b.body

/** A pull request's title and body normalized like local text */
export const githubText = (pr: Pick<PullRequest, "title" | "body">): Text =>
  normalizeText(pr.title, pr.body)

/** Which of the title and body differ between `a` and `b`, or null */
export function differingParts(a: Text, b: Text): TextParts | null {
  const title = a.title !== b.title
  const body = a.body !== b.body
  return title && body ? "title and body" : title ? "title" : body ? "body" : null
}

/** A commit message's title and body */
export function descriptionText(description: string): Text {
  const [title, ...rest] = description.trimEnd().split("\n")
  return normalizeText(title, rest.join("\n"))
}

/** "fix-the-thing" → "Fix the thing" */
export function humanize(branch: string): string {
  const words = (branch.split("/").at(-1) ?? branch).replace(/[-_]+/g, " ").trim()
  return words === "" ? branch : words[0].toUpperCase() + words.slice(1)
}

/**
 * The text a new pull request gets by default: a single commit's message, or
 * for several, the branch name made readable and a list of the commits'
 * titles.
 */
export function defaultText(branch: string, descriptions: string[]): Text {
  if (descriptions.length === 1) return descriptionText(descriptions[0])
  const list = descriptions.map((d) => `- ${firstLine(d)}`).join("\n")
  return normalizeText(humanize(branch), list)
}

/**
 * Split a leading `# ` heading off markdown: the heading's text, and the
 * rest. Blank lines before the heading are allowed.
 */
export function splitHeading(markdown: string): { heading: string | null; body: string } {
  const start = markdown.trimStart()
  if (start.startsWith("# ")) {
    const rest = start.slice(2)
    const newline = rest.indexOf("\n")
    const line = newline === -1 ? rest : rest.slice(0, newline)
    const heading = line.trim().replace(/#+$/, "").trimEnd()
    if (heading !== "")
      return { heading, body: newline === -1 ? "" : rest.slice(newline + 1) }
  }
  return { heading: null, body: markdown }
}

/** A name for a new pull request's branch: `wanted`, with a number added
 * while the name is in `taken` */
export function freeBranchName(taken: Set<string>, wanted: string): string {
  let name = wanted
  for (let suffix = 2; taken.has(name); suffix++) name = `${wanted}-${suffix}`
  return name
}

/** A branch name made from a commit message's first line, as `strata add -m`
 * names a branch: "Fix the login bug" becomes `fix-the-login-bug` */
export function branchNameFrom(message: string): string {
  return firstLine(message)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 50)
    .replace(/-+$/, "")
}

/** Whether `text` has every word of `search`, ignoring case, so that
 * "cred table" finds `wif-credentials-grid-table` */
export function matchesSearch(search: string, text: string): boolean {
  const haystack = text.toLowerCase()
  return search
    .toLowerCase()
    .split(/\s+/)
    .every((word) => haystack.includes(word))
}
