// The types every layer shares: the error every command throws, and the
// results the commands return. Nothing here imports anything, so any module
// can use it.

/** Why a command refused or failed. Each refusal a caller would handle in its
 * own way has its own code. */
export type ErrorCode =
  /** Bad arguments: exit code 2 on the command line */
  | "usage"
  /** Missing or invalid strata.* settings, or no GitHub token */
  | "config"
  | "not_a_repository"
  /** A git or GitHub call failed */
  | "git"
  | "github"
  /** Anything unexpected */
  | "internal"
  /** The stack state in .git/strata can't be read or written */
  | "state"
  /** The current branch is in no stack */
  | "no_stack"
  /** A branch is already in a stack, or a name is taken */
  | "exists"
  /** The working tree has uncommitted changes a rebase would need */
  | "dirty"
  /** A rebase is in progress, or stopped on a conflict */
  | "rebase_in_progress"
  | "conflicts"
  /** A branch no longer contains the branch below it */
  | "needs_restack"
  /** A branch of a stack no longer exists */
  | "branch_missing"
  /** The branches of a stack are not in a line */
  | "not_a_line"
  | "no_changes"
  | "merged"
  | "closed"
  | "remote_changes"
  /** A pull request on GitHub is on a newer main commit than the local stack */
  | "needs_sync"
  | "head_not_fetched"
  | "stack_rebuild_incomplete"
  | "local_differs_from_merged"
  /** A pull request can't be merged as it is: closed, merged, or a draft */
  | "not_mergeable"
  /** The person cancelled a prompt */
  | "cancelled"

export interface ErrorDetails {
  pr?: number
  branch?: string
  /** Commands that fix it, in the order to run them */
  fix?: string[]
  /** For code "github": the HTTP status */
  status?: number
  /** What the command did before it failed, in its result's shape */
  partial?: unknown
}

export class StrataError extends Error implements ErrorDetails {
  code: ErrorCode
  /** One line each: the message, then context lines */
  messages: string[]
  pr?: number
  branch?: string
  fix?: string[]
  status?: number
  partial?: unknown

  constructor(code: ErrorCode, message: string, details: ErrorDetails = {}) {
    super(message)
    this.code = code
    this.messages = [message]
    Object.assign(this, details)
  }

  /** Add a line of context after the existing ones */
  context(message: string): this {
    this.messages.push(message)
    this.message = this.messages.join("\n")
    return this
  }

  toJSON(): ErrorJson {
    const { code, message, pr, branch, fix, status } = this
    return { code, message, pr, branch, fix, status }
  }
}

/** An error as the JSON output has it, with every line in `message` */
export type ErrorJson = Pick<ErrorDetails, "pr" | "branch" | "fix" | "status"> & {
  code: ErrorCode
  message: string
}

/** `e` as a StrataError: unexpected errors get code "internal" */
export const toStrataError = (e: unknown) =>
  e instanceof StrataError
    ? e
    : new StrataError("internal", e instanceof Error ? e.message : String(e))

export interface Config {
  owner: string
  repo: string
  /** strata.remote, default "origin" */
  remote: string
  /** strata.trunk. By default the remote's HEAD branch, or "main". */
  main: string
  /** strata.draft, default false: open new pull requests as drafts */
  draft: boolean
  /** strata.apiUrl, default "https://api.github.com", no trailing slash */
  apiUrl: string
  /** strata.view, default "tree": how `strata view` draws a stack */
  view: ViewLayout
}

/** "tree": each branch two columns right of the one below it, joined by
 * lines. "list": one straight column. */
export type ViewLayout = "tree" | "list"

export type PrState = "open" | "merged" | "closed"
export type ReviewDecision = "approved" | "changes_requested" | "required" | "none"

/** A pull request as GitHub reports it. */
export interface PullRequest {
  number: number
  state: PrState
  title: string
  body: string
  /** Branch names */
  base: string
  head: string
  /** headRefOid from GitHub, known even after the branch is deleted */
  headOid: string | null
  isDraft: boolean
  reviewDecision: ReviewDecision
}

export type ChecksState = "success" | "failure" | "pending" | "none"

/** What `strata view` shows of a pull request */
export interface PullRequestStatus {
  number: number
  state: PrState
  isDraft: boolean
  reviewDecision: ReviewDecision
  checks: ChecksState
  url: string
}

/** One commit of a branch, as git lists it */
export interface Change {
  /** Full commit ID */
  commit: string
  /** Commit IDs */
  parents: string[]
  /** The full commit message */
  description: string
}

/** A normalized title and body (text.ts). */
export interface Text {
  title: string
  body: string
}

/** One pull request for the push core. */
export interface Planned {
  /** How messages refer to it: the local branch's name */
  label: string
  /** Its commits, bottom first, a line, at least one */
  changes: Change[]
  /** The existing pull request, already fetched, or null for a new one */
  pullRequest: PullRequest | null
  /** The title and body it should have on GitHub after the run */
  text: Text
  /** The name a new pull request's branch should get, when it is free */
  branch: string
  /** The local tip at the last submit, and where its own commits started:
   * the version of the branch GitHub was last given. null when not known. */
  pushed: { tip: string; base: string } | null
}

export interface GitHubStack {
  number: number
  pull_requests: { number: number; state?: string | null; merged_at?: string | null }[]
}

// -- results ------------------------------------------------------------------

/** The parts of a title and body that differ */
export type TextParts = "title" | "body" | "title and body"

export interface PullRequestResult {
  /** The local branch */
  label: string
  /** null only for one a dry run would create */
  number: number | null
  url: string | null
  /** Done, or planned in a dry run */
  action: "create" | "update" | "none"
  /** For an update, what it does. "push" adds commits for edits to its own
   * commits, "merge" merges the pull request below or the main branch into
   * its branch, and "retarget" changes its base. Empty for a create or none. */
  updates: ("push" | "merge" | "retarget")[]
  /** What changed, or would change, on GitHub besides commits */
  text: TextParts | null
  /** The title it has after the run */
  title: string
  /** The local commit at the top of its commits */
  commit: string
  /** Branches on GitHub */
  head: string
  base: string
  /** null in a dry run for a create or update */
  headOid: string | null
}

export interface StackChange {
  kind: "dissolve" | "create" | "add" | "rebuild"
  /** The stack: the new one for create and rebuild, null in a dry run */
  stack: number | null
  /** Bottom first: the members dissolved, the stack's members after create or
   * rebuild, or the ones added. null for one a dry run would create. */
  pullRequests: (number | null)[]
}

export interface SubmitResult {
  dryRun: boolean
  pullRequests: PullRequestResult[]
  stacks: StackChange[]
}

export interface SyncItem {
  branch: string
  number: number | null
  state: "merged" | "open" | "closed" | "unsubmitted"
}

export interface SyncResult {
  dryRun: boolean
  items: SyncItem[]
  /** Branches whose pull requests merged, deleted (or that would be) */
  deleted: string[]
  /** The rest moved, or would move, onto the main branch */
  rebased: boolean
  /** Open pull requests left, which the next submit updates */
  remaining: number[]
  /** The submit that followed, when it did */
  submitted?: SubmitResult
}

export interface StackResult {
  trunk: string
  /** Bottom first */
  branches: string[]
}

export type MergeMethod = "squash" | "merge" | "rebase"

export interface MergeResult {
  /** The pull requests merged (or queued), bottom first */
  pullRequests: number[]
  method: MergeMethod
  /** The base branch has a merge queue, and GitHub queued them instead */
  queued: boolean
  /** The GitHub stack they were in, or null for one pull request outside one */
  stack: number | null
  /** Whether they are pull requests of the current stack, so `strata sync`
   * applies to them */
  current: boolean
}

export interface RestackResult {
  /** The branches rebased, bottom first */
  rebased: string[]
}

/** How a branch compares with what the last submit pushed */
export type SinceSubmit =
  /** Never submitted */
  | { kind: "new" }
  | { kind: "unchanged" }
  /** Only new commits on top of what was pushed */
  | { kind: "ahead"; commits: number }
  /** Rewritten, so the pull request's own diff changes */
  | { kind: "edited" }
  /** Rebased onto a new base without changing its own diff */
  | { kind: "rebased" }
  /** The commit last pushed is gone from the repository */
  | { kind: "unknown" }

/** One branch of a stack as `strata view` shows it */
export interface ViewBranch {
  name: string
  /** null when the branch is gone */
  commit: string | null
  /** Commits on the branch above the one below it */
  commits: number
  current: boolean
  /** The branch no longer contains the one below it */
  needsRestack: boolean
  since: SinceSubmit
  pr: number | null
  /** null without GitHub (`--local`), or before a pull request exists */
  status: PullRequestStatus | null
}

export interface ViewResult {
  trunk: string
  /** Bottom first */
  branches: ViewBranch[]
}
