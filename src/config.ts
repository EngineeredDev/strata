// The configuration, from flags, git config (strata.*), and the GitHub remote's
// URL, and the GitHub token.

import { StrataError, type Config, type ViewLayout } from "./model.ts"
import { run } from "./proc.ts"
import type { Repo } from "./repo.ts"

export interface Flags {
  token?: string
  repository?: string
  /** The git remote, over strata.remote */
  remote?: string
}

/** The `owner/repo` of a github.com remote URL, in its HTTPS or SSH form. null
 * for anything else, such as an SSH host alias or a GitHub Enterprise host:
 * those need strata.repository. */
export function repositoryFromRemoteUrl(url: string): string | null {
  return (
    url.match(/(?:^|[/@])github\.com[/:]([\w\-.]+\/[\w\-.]+?)(?:\.git)?\/?$/)?.[1] ?? null
  )
}

export type LocalConfig = Pick<Config, "main" | "remote" | "view">

/** The settings that need no GitHub: the remote, the main branch, and how
 * `strata view` draws a stack */
export async function loadLocalConfig(
  repo: Repo,
  settings?: Map<string, string>,
  flags: Pick<Flags, "remote"> = {},
): Promise<LocalConfig> {
  const values = settings ?? (await repo.settings())
  const remote = flags.remote ?? values.get("remote") ?? "origin"
  const main = values.get("trunk") ?? (await defaultTrunk(repo, remote))
  return { remote, main, view: viewLayout(values.get("view")) }
}

function viewLayout(value: string | undefined): ViewLayout {
  const layout = (value ?? "tree").toLowerCase()
  if (layout === "tree" || layout === "list") return layout
  throw new StrataError(
    "config",
    `strata.view is \`${value}\`; set it to \`tree\` or \`list\`.`,
  )
}

/** The remote's HEAD branch, else the first of main, master, and trunk that
 * the remote has, else "main" */
async function defaultTrunk(repo: Repo, remote: string): Promise<string> {
  const head = await repo.remoteHead(remote)
  if (head !== null) return head
  for (const name of ["main", "master", "trunk"]) {
    if ((await repo.ref(`refs/remotes/${remote}/${name}`)) !== null) return name
  }
  return "main"
}

/** The configuration and the GitHub token, from one read of git's config */
export async function loadConfig(
  repo: Repo,
  flags: Flags,
  env: Record<string, string> = {},
): Promise<{ config: Config; token: string }> {
  const settings = await repo.settings()
  const { remote, main, view } = await loadLocalConfig(repo, settings, flags)
  let repository = flags.repository ?? settings.get("repository") ?? null
  if (repository === null) {
    const url = await repo.git(["remote", "get-url", remote])
    if (!url.success) {
      throw new StrataError(
        "config",
        `strata.repository is not configured, and remote '${remote}' does not exist. ` +
          "Set strata.repository to OWNER/REPO, or strata.remote to the GitHub remote.",
      )
    }
    repository = repositoryFromRemoteUrl(url.stdout.trim())
    if (repository === null) {
      throw new StrataError(
        "config",
        `strata.repository is not configured. The URL of remote '${remote}' ` +
          `(${url.stdout.trim()}) is not a github.com URL, so the repository can't be read ` +
          "from it. Set it with `git config strata.repository OWNER/REPO`.",
      )
    }
  }
  const parts = repository.match(/^([\w\-.]+)\/([\w\-.]+)$/)
  if (!parts) {
    throw new StrataError(
      "config",
      `GitHub repository must be given as 'OWNER/REPO', but given value was '${repository}'`,
    )
  }
  const config: Config = {
    owner: parts[1],
    repo: parts[2],
    remote,
    main,
    draft: settings.get("draft")?.toLowerCase() === "true",
    apiUrl: (settings.get("apiurl") ?? "https://api.github.com").replace(/\/+$/, ""),
    view,
  }
  return { config, token: await authToken(flags, settings.get("token") ?? null, env) }
}

/** The flag, then strata.token, then `gh auth token` */
async function authToken(
  flags: Flags,
  setting: string | null,
  env: Record<string, string>,
): Promise<string> {
  const flag = flags.token?.trim()
  const token = flag ? flag : setting
  if (token !== null) return token
  const gh = await run("gh", ["auth", "token"], {
    env: { ...process.env, ...env },
  }).catch(() => null)
  if (gh?.success && gh.stdout.trim() !== "") return gh.stdout.trim()
  throw new StrataError(
    "config",
    "No GitHub token: pass --token, set strata.token, or log in with `gh auth login`.",
  )
}
