// What every command works with: the repository, GitHub, the configuration,
// and where output goes.

import { loadConfig, loadLocalConfig, type Flags, type LocalConfig } from "./config.ts"
import { GitHub } from "./github.ts"
import type { Config } from "./model.ts"
import { consoleOut, defaultsUi, type Out, type Ui } from "./output.ts"
import { Repo } from "./repo.ts"

/** What a command that needs no GitHub works with */
export interface LocalCtx {
  repo: Repo
  config: LocalConfig
  out: Out
  ui: Ui
}

export interface Ctx extends LocalCtx {
  gh: GitHub
  config: Config
  /** Tests pass a no-op */
  sleep(ms: number): Promise<void>
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** A context for a directory in a git repository: its repository, its config
 * and token, and a GitHub client. */
export async function openContext(
  cwd: string,
  options: {
    flags?: Flags
    env?: Record<string, string>
    fetch?: typeof fetch
    out?: Out
    ui?: Ui
    sleep?: Ctx["sleep"]
  } = {},
): Promise<Ctx> {
  const flags = options.flags ?? {}
  const repo = await Repo.open(cwd, options.env)
  const { config, token } = await loadConfig(repo, flags, options.env)
  repo.remote = config.remote
  return {
    repo,
    gh: new GitHub({ config, token, fetch: options.fetch }),
    config,
    out: options.out ?? consoleOut,
    ui: options.ui ?? defaultsUi,
    sleep: options.sleep ?? sleep,
  }
}

/** A context without GitHub: the repository, the main branch, and the
 * remote. It needs no token. */
export async function openLocalContext(
  cwd: string,
  options: { flags?: Flags; env?: Record<string, string>; out?: Out; ui?: Ui } = {},
): Promise<LocalCtx> {
  const repo = await Repo.open(cwd, options.env)
  const config = await loadLocalConfig(repo, undefined, options.flags)
  repo.remote = config.remote
  return { repo, config, out: options.out ?? consoleOut, ui: options.ui ?? defaultsUi }
}
