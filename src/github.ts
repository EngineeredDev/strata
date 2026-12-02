// GitHub's REST and GraphQL APIs over `fetch`.

import pkg from "../package.json" with { type: "json" }
import {
  StrataError,
  type ChecksState,
  type Config,
  type GitHubStack,
  type MergeMethod,
  type PrState,
  type PullRequest,
  type PullRequestStatus,
  type ReviewDecision,
} from "./model.ts"

/** `X-GitHub-Api-Version` for the Stacks API. The plain pull request
 * endpoints get no version header. */
const STACKS_API_VERSION = "2026-03-10"

const VERSION = pkg.version

const PULL_REQUEST_QUERY = `query PullRequestQuery($name: String!, $owner: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number state reviewDecision title body baseRefName headRefName headRefOid isDraft
    }
  }
}`

/** The fields `strata view` shows of a pull request */
const STATUS_FIELDS = `number state isDraft reviewDecision url
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`

/** Pull requests per status query. GitHub resolves a query's fields one
 * after another, so small queries sent at once finish sooner: for 54 pull
 * requests, about 1s in queries of 5, and 2.4s in queries of 25. */
const STATUSES_PER_QUERY = 5

const CHECKS: Record<string, ChecksState> = {
  SUCCESS: "success",
  FAILURE: "failure",
  ERROR: "failure",
  PENDING: "pending",
  EXPECTED: "pending",
}

const PULL_REQUEST_ID_QUERY = `query PullRequestIdQuery($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`

const MARK_READY_MUTATION = `mutation MarkReadyForReview($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } }
}`

const PULL_REQUESTS_FOR_BRANCH_QUERY = `query PullRequestsForBranchQuery($owner: String!, $name: String!, $head: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(headRefName: $head, states: [OPEN, CLOSED, MERGED], first: 100) {
      nodes { number state isCrossRepository }
    }
  }
}`

const prState = (state: string): PrState =>
  state === "OPEN" ? "open" : state === "MERGED" ? "merged" : "closed"

const REVIEW_DECISIONS: Record<string, ReviewDecision> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  REVIEW_REQUIRED: "required",
}

type Json = Record<string, any>

function statusOf(pr: Json): PullRequestStatus {
  const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state
  return {
    number: pr.number,
    state: prState(pr.state),
    isDraft: Boolean(pr.isDraft),
    reviewDecision: REVIEW_DECISIONS[pr.reviewDecision] ?? "none",
    checks: (typeof rollup === "string" ? CHECKS[rollup] : undefined) ?? "none",
    url: pr.url,
  }
}

export class GitHub {
  readonly #config: Config
  readonly #token: string
  readonly #fetch: typeof fetch

  constructor(options: { config: Config; token: string; fetch?: typeof fetch }) {
    this.#config = options.config
    this.#token = options.token
    this.#fetch = options.fetch ?? fetch
  }

  #headers(versioned: boolean): Record<string, string> {
    return {
      Authorization: `Bearer ${this.#token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": `strata/${VERSION}`,
      "Content-Type": "application/json",
      ...(versioned ? { "X-GitHub-Api-Version": STACKS_API_VERSION } : {}),
    }
  }

  /** A REST request. A 2xx or a 404 returns the status and JSON; anything
   * else throws with GitHub's message. */
  async #rest(
    method: string,
    path: string,
    body?: unknown,
    options: { versioned?: boolean; notFoundIsError?: boolean } = {},
  ): Promise<{ status: number; json: any }> {
    const { response, text, json } = await this.#send(this.#config.apiUrl + path, {
      method,
      headers: this.#headers(options.versioned ?? true),
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const ok = response.ok || (response.status === 404 && !options.notFoundIsError)
    if (ok) return { status: response.status, json }
    let message = typeof json?.message === "string" ? json.message : text
    // A 422 says why in `errors`, for example the base change of a stacked
    // pull request
    if (response.status === 422 && Array.isArray(json?.errors)) {
      const reasons = json.errors.flatMap((e: Json) =>
        typeof e?.message === "string" ? [e.message] : [],
      )
      if (reasons.length > 0) message += `: ${reasons.join("; ")}`
    }
    throw new StrataError(
      "github",
      `GitHub returned ${response.status} for ${method} ${path}: ${message}`,
      { status: response.status },
    )
  }

  /** A request, with its response's text and JSON (null when it has none).
   * A request that gets no response throws. */
  async #send(url: string, init: RequestInit) {
    let response: Response
    let text: string
    try {
      response = await this.#fetch(url, init)
      text = await response.text()
    } catch (e) {
      throw new StrataError(
        "github",
        `${init.method} ${url} failed: ${(e as Error).message}`,
      )
    }
    let json: any = null
    if (text.trim() !== "") {
      try {
        json = JSON.parse(text)
      } catch {}
    }
    return { response, text, json }
  }

  #pullsPath(number?: number) {
    const path = `/repos/${this.#config.owner}/${this.#config.repo}/pulls`
    return number === undefined ? path : `${path}/${number}`
  }

  #stacksPath() {
    return `/repos/${this.#config.owner}/${this.#config.repo}/stacks`
  }

  /** A GraphQL query. Errors throw "<what> failed" with GitHub's messages,
   * unless `partial` and GitHub still answered, as it does when one of
   * several pull requests is missing. */
  async #graphql(
    operationName: string,
    query: string,
    variables: Json,
    what: string,
    { partial = false } = {},
  ): Promise<Json> {
    const { response, text, json } = await this.#send(`${this.#config.apiUrl}/graphql`, {
      method: "POST",
      headers: this.#headers(false),
      body: JSON.stringify({ operationName, query, variables }),
    })
    const errors = Array.isArray(json?.errors) ? json.errors : []
    const answered = partial && json?.data != null
    if (!response.ok || json === null || (errors.length > 0 && !answered)) {
      const error = new StrataError("github", `${what} failed`, { status: response.status })
      if (json === null) error.context(text)
      else if (!response.ok && errors.length === 0) {
        error.context(typeof json.message === "string" ? json.message : text)
      }
      for (const e of errors) error.context(String(e?.message ?? JSON.stringify(e)))
      throw error
    }
    return json.data ?? {}
  }

  #repositoryVariables() {
    return { owner: this.#config.owner, name: this.#config.repo }
  }

  /** A pull request as GitHub reports it */
  async pullRequest(number: number): Promise<PullRequest> {
    const data = await this.#graphql(
      "PullRequestQuery",
      PULL_REQUEST_QUERY,
      { ...this.#repositoryVariables(), number },
      `fetching PR #${number}`,
    )
    if (!data.repository) throw new StrataError("github", "failed to find repository")
    const pr = data.repository.pullRequest
    if (!pr) throw new StrataError("github", `failed to find PR #${number}`, { pr: number })
    return {
      number: pr.number,
      state: prState(pr.state),
      title: pr.title,
      body: pr.body ?? "",
      base: pr.baseRefName,
      head: pr.headRefName,
      headOid: /^[0-9a-f]{40}$/.test(pr.headRefOid ?? "") ? pr.headRefOid : null,
      isDraft: Boolean(pr.isDraft),
      reviewDecision: REVIEW_DECISIONS[pr.reviewDecision] ?? "none",
    }
  }

  /** Several pull requests, concurrently, in order. null stays null. */
  pullRequests(numbers: (number | null)[]): Promise<(PullRequest | null)[]> {
    return Promise.all(numbers.map((n) => (n === null ? null : this.pullRequest(n))))
  }

  /** What `strata view` shows of a pull request: its state, review, and the
   * combined state of its head's checks */
  async pullRequestStatus(number: number): Promise<PullRequestStatus> {
    const status = (await this.pullRequestStatuses([number])).get(number)
    if (!status)
      throw new StrataError("github", `failed to find PR #${number}`, { pr: number })
    return status
  }

  /** `pullRequestStatus` of many pull requests, by number, in a few queries
   * at once. Pull requests GitHub can't find are left out. */
  async pullRequestStatuses(numbers: number[]): Promise<Map<number, PullRequestStatus>> {
    const unique = [...new Set(numbers)]
    const statuses = new Map<number, PullRequestStatus>()
    const queries: Promise<void>[] = []
    for (let i = 0; i < unique.length; i += STATUSES_PER_QUERY) {
      const chunk = unique.slice(i, i + STATUSES_PER_QUERY)
      const fields = chunk
        .map((n) => `pr${n}: pullRequest(number: ${n}) { ${STATUS_FIELDS} }`)
        .join("\n    ")
      const query = `query PullRequestStatusesQuery($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    ${fields}
  }
}`
      queries.push(
        this.#graphql(
          "PullRequestStatusesQuery",
          query,
          this.#repositoryVariables(),
          "fetching the status of pull requests",
          { partial: true },
        ).then((data) => {
          for (const n of chunk) {
            const pr = data.repository?.[`pr${n}`]
            if (pr) statuses.set(n, statusOf(pr))
          }
        }),
      )
    }
    await Promise.all(queries)
    return statuses
  }

  async createPullRequest(p: {
    title: string
    body: string
    base: string
    head: string
    draft: boolean
  }): Promise<number> {
    const { json } = await this.#rest("POST", this.#pullsPath(), p, {
      versioned: false,
      notFoundIsError: true,
    })
    return json.number
  }

  async updatePullRequest(
    number: number,
    update: { title?: string; body?: string; base?: string; state?: "closed" },
  ): Promise<void> {
    await this.#rest("PATCH", this.#pullsPath(number), update, {
      versioned: false,
      notFoundIsError: true,
    })
  }

  /** The pull requests in any state whose head is `branch` of this
   * repository (not of a fork) */
  async pullRequestsForBranch(
    branch: string,
  ): Promise<{ number: number; state: PrState }[]> {
    const data = await this.#graphql(
      "PullRequestsForBranchQuery",
      PULL_REQUESTS_FOR_BRANCH_QUERY,
      { ...this.#repositoryVariables(), head: branch },
      `finding the pull requests of ${branch}`,
    )
    if (!data.repository) throw new StrataError("github", "failed to find repository")
    return (data.repository.pullRequests?.nodes ?? [])
      .filter((node: Json | null) => node && !node.isCrossRepository)
      .map((node: Json) => ({ number: node.number, state: prState(node.state) }))
  }

  /** The repository's stacks, or null when stacked pull requests are not
   * enabled (GitHub answers 404) */
  async listStacks(): Promise<GitHubStack[] | null> {
    const stacks: GitHubStack[] = []
    for (let page = 1; ; page++) {
      const { status, json } = await this.#rest(
        "GET",
        `${this.#stacksPath()}?per_page=100&page=${page}`,
      )
      if (status === 404) return null
      if (!Array.isArray(json))
        throw new StrataError("github", "GitHub returned an invalid stack list")
      stacks.push(...json)
      if (json.length !== 100) return stacks
    }
  }

  async #stackRequest(path: string, numbers: number[], what: string): Promise<GitHubStack> {
    const { status, json } = await this.#rest("POST", path, { pull_requests: numbers })
    if (status === 404) {
      throw new StrataError(
        "github",
        `GitHub answered 404 while ${what}; stacked pull requests may not be enabled for ` +
          "this repository",
        { status },
      )
    }
    return json
  }

  /** A stack of `numbers`, bottom first */
  createStack(numbers: number[]): Promise<GitHubStack> {
    return this.#stackRequest(this.#stacksPath(), numbers, "creating a stack")
  }

  /** Append `numbers`, bottom first, to the top of a stack */
  addToStack(stack: number, numbers: number[]): Promise<GitHubStack> {
    return this.#stackRequest(
      `${this.#stacksPath()}/${stack}/add`,
      numbers,
      "adding to a stack",
    )
  }

  /** Remove the open pull requests from a stack. They and their branches stay
   * as they are. */
  async unstack(stack: number): Promise<void> {
    const { status } = await this.#rest("POST", `${this.#stacksPath()}/${stack}/unstack`)
    if (status === 404) {
      throw new StrataError("github", `GitHub stack #${stack} was not found`, { status })
    }
  }

  /** Take a draft pull request out of draft. REST can't; GraphQL needs its
   * node ID. */
  async markReadyForReview(number: number): Promise<void> {
    const what = `marking PR #${number} ready for review`
    const data = await this.#graphql(
      "PullRequestIdQuery",
      PULL_REQUEST_ID_QUERY,
      { ...this.#repositoryVariables(), number },
      what,
    )
    const id = data.repository?.pullRequest?.id
    if (typeof id !== "string") {
      throw new StrataError("github", `failed to find PR #${number}`, { pr: number })
    }
    await this.#graphql("MarkReadyForReview", MARK_READY_MUTATION, { id }, what)
  }

  /** Merge a pull request outside a stack, if its head is still `sha`.
   * Returns the merge commit. */
  async mergePullRequest(
    number: number,
    p: { sha: string; method: MergeMethod },
  ): Promise<string | null> {
    const { json } = await this.#rest(
      "PUT",
      `${this.#pullsPath(number)}/merge`,
      { merge_method: p.method, sha: p.sha },
      { versioned: false, notFoundIsError: true },
    )
    if (!json?.merged) {
      throw new StrataError(
        "github",
        `GitHub could not merge #${number}: ${json?.message ?? ""}`,
        {
          pr: number,
        },
      )
    }
    return json.sha ?? null
  }

  /**
   * Merge pull request `number` of a stack, with the open ones below it, in
   * one operation that merges all of them or none, and wait for it. GitHub
   * merges stacked pull requests only through this asynchronous endpoint.
   * "queued" when the base branch has a merge queue and GitHub queued them.
   */
  async mergeStacked(
    number: number,
    p: { sha: string; method: MergeMethod },
    sleep: (ms: number) => Promise<void>,
  ): Promise<"merged" | "queued"> {
    const path = `${this.#pullsPath(number)}/merge-async`
    const { status, json } = await this.#rest("PUT", path, {
      merge_action: "direct_merge",
      merge_method: p.method,
      sha: p.sha,
    })
    if (status === 404) {
      throw new StrataError("github", `GitHub could not find #${number} to merge`, {
        pr: number,
        status,
      })
    }
    let merge = json ?? {}
    for (let poll = 0; poll < 240; poll++) {
      const details = merge.details ?? {}
      if (merge.status === "merged") return "merged"
      if (merge.status === "enqueued") return "queued"
      if (merge.status === "failed") {
        throw new StrataError(
          "github",
          `GitHub could not merge #${number}: ${details.message ?? ""}`,
          { pr: number },
        )
      }
      if (!details.uuid) {
        throw new StrataError(
          "github",
          "GitHub's merge response did not identify the merge",
        )
      }
      await sleep(500)
      merge = (await this.#rest("GET", `${path}/${details.uuid}`)).json ?? {}
    }
    throw new StrataError("github", `Timed out waiting for GitHub to merge #${number}`, {
      pr: number,
    })
  }
}
