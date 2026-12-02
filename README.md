# strata

`strata` manages stacked GitHub pull requests from plain git branches and never force-pushes.

Rebase your local branches freely. When you submit, `strata` appends new commits to each pull request branch instead of rewriting it, so reviewers see only what changed since their last look and inline comments stay attached.

`strata` is a fork of [`jjack`](https://github.com/david-crespo/jjack), which does the same for [jj](https://jj-vcs.github.io/jj/). It replaces jj with git branches and adds commands for building and navigating stacks. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for attribution.

## Quick start

```sh
curl -fsSL https://raw.githubusercontent.com/EngineeredDev/strata/main/install.sh | sh

strata init auth-middleware     # start a stack on a new branch
git commit -am "Add auth middleware"
strata add -Am "Add API routes" # stack branch add-api-routes on top and commit all changes
strata submit                   # open PRs and register the stack on GitHub
strata                          # view the stack, reviews, and checks
```

After review feedback on a lower branch:

```sh
strata down                     # switch to the branch that needs changes
git commit --amend              # amend, or add a new commit
strata rebase --upstack         # rebase the branches above onto it
strata push                     # push incremental commits to each PR (no force-push)
```

When the bottom pull requests are approved:

```sh
strata merge                    # merge them atomically on GitHub, then sync
```

If you merge in GitHub's web UI instead, run `strata sync` to delete the merged branches, rebase the rest onto trunk, and update their PRs.

## Why no force-pushes

Say you have a stack of three pull requests (`A`, `B`, and `C`), and `A` has three commits:

```mermaid
%%{init: {"gitGraph": {"mainBranchName": "A", "rotateCommitLabel": false}}}%%
gitGraph
  commit id: "A1"
  commit id: "A2"
  commit id: "A3"
  branch B
  commit id: "B1"
  branch C
  commit id: "C1"
```

You amend `A2` locally and run `strata rebase`:

```mermaid
%%{init: {"gitGraph": {"mainBranchName": "A", "rotateCommitLabel": false}}}%%
gitGraph
  commit id: "A1"
  commit id: "A2'" type: HIGHLIGHT
  commit id: "A3"
  branch B
  commit id: "B1"
  branch C
  commit id: "C1"
```

To git, everything from `A2'` onward is new. Pushing these branches directly would force-push all three PRs and break GitHub's incremental diff. `strata submit` pushes this instead:

```mermaid
%%{init: {"gitGraph": {"mainBranchName": "A", "rotateCommitLabel": false}}}%%
gitGraph
  commit id: "A1"
  commit id: "A2"
  commit id: "A3"
  branch B
  commit id: "B1"
  branch C
  commit id: "C1"
  checkout A
  commit id: "U"
  checkout B
  merge A id: "MB"
  checkout C
  merge B id: "MC"
```

`U` is an ordinary commit on `A` with your edit. `MB` merges `A` into `B`, and `MC` merges `B` into `C`. Every commit already on GitHub stays in place, so each PR shows the update as new commits. Your local branches stay linear: `strata` builds the PR branches on the side with `git merge-tree` and `git commit-tree`, and every push is a fast-forward.

## Installing

On macOS or Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/EngineeredDev/strata/main/install.sh | sh
```

The script downloads the latest release binary for your platform, verifies its SHA-256, and installs it to `~/.local/bin/strata` with a short-name symlink at `~/.local/bin/st` (skipped if another `st` is already on your `PATH`). Run it again to upgrade. Environment variables:

| Variable             | Effect                                      |
| -------------------- | ------------------------------------------- |
| `STRATA_VERSION`     | install a specific release, like `v0.2.0`   |
| `STRATA_INSTALL_DIR` | install somewhere other than `~/.local/bin` |
| `STRATA_NO_ST=1`     | don't create the `st` symlink               |

With [Homebrew](https://brew.sh), on macOS or Linux:

```sh
brew install engineereddev/tap/strata
```

Homebrew's own `st` formula owns that name, so the formula installs only `strata`; add `alias st=strata` to your shell profile for the short name. It installs shell completions too.

On Windows, download `strata-windows-x64.exe` from the [releases page](https://github.com/EngineeredDev/strata/releases).

The binary runs without Node or Bun. It needs `git` and a GitHub token: `strata` uses `gh auth token` when the [GitHub CLI](https://cli.github.com/) is logged in, otherwise `git config strata.token`.

### From source

`npm install && npm run install-local` compiles a standalone binary to `bin/strata` with [Bun](https://bun.sh) and symlinks it to `~/.local/bin/strata` and `~/.local/bin/st`. After pulling updates, run `npm run compile` to rebuild it in place.

Without Bun, run `npm run build && npm install --global .` to install the bundled `dist/strata.js` (requires Node 24+).

### For AI agents

`strata` ships an [agent skill](plugin/skills/strata/SKILL.md) that teaches coding agents to drive it: always pass `--json`, commit to the branch that owns a change, and recover when a command refuses. Install the binary first (above), then pick one:

**Claude Code plugin.** The skill, plus a hook that stops Claude from pushing a stack's branches behind strata's back: it denies `git push` to a stack branch and `gh stack push`, `submit`, and `sync` on a strata stack, and tells Claude to run `strata push` or `strata submit` instead. In Claude Code:

```
/plugin marketplace add EngineeredDev/strata
/plugin install strata@strata
```

Or from a shell: `claude plugin marketplace add EngineeredDev/strata && claude plugin install strata@strata`. The hook runs `strata guard` and lets every command through when `strata` isn't installed.

**Any agent** (Claude Code, Codex, Cursor, and others), the skill alone:

```sh
npx skills add EngineeredDev/strata -g -y
```

Or paste this to your agent:

> Install strata, a CLI for stacked GitHub pull requests. Run `curl -fsSL https://raw.githubusercontent.com/EngineeredDev/strata/main/install.sh | sh`, then `npx skills add EngineeredDev/strata -g -y`, then check that `strata --version` works. If `~/.local/bin` is not on my PATH, tell me what to add to my shell profile.

## Commands

Run `strata <command> --help` for all options. In an interactive terminal, `strata` confirms before pushing and prompts for missing inputs; pass `-y` to accept all defaults, or `--json` for JSON output on stdout.

Command names match [`gh stack`](https://github.com/github/gh-stack) where possible. See [Coming from gh stack](#coming-from-gh-stack) for behavioral differences.

**Viewing**

| Command                  | Description                                                                                                                                                                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `strata` / `strata view` | Show the current stack (top first) with each PR's review status, checks, and unsubmitted changes. Branch names turn green when approved with passing checks, or red when checks fail or changes are requested. Flags: `-a` (all stacks), `-l` (offline), `--list` / `-s` or `--tree` (layout). Alias: `strata ls`. |
| `strata diff [branch]`   | Show changes on a branch since its last submit, excluding changes from lower branches—matching what reviewers will see. Pass `--commits` for `git range-diff`, or `--stat` for changed files only.                                                                                                                 |
| `strata open [branch]`   | Open a branch's PR in your browser (defaults to the current branch).                                                                                                                                                                                                                                               |

**Building a stack**

| Command                     | Description                                                                                                                                                                                                      |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strata init [branches...]` | Start a stack from the current branch, a new branch at `HEAD` (`strata init new-name`), or existing branches listed bottom-first. `-b` / `--base` sets the trunk branch.                                         |
| `strata add [branch]`       | Create and check out a new branch at `HEAD` on top of the stack. Pass `-m "msg"` to commit staged changes (deriving the branch name if omitted), plus `-A` (all changes) or `-u` (tracked files) to stage.       |
| `strata remove [branch]`    | Remove a branch from stack tracking while keeping the branch and its PR. Its commits become part of the branch above. Alias: `strata rm`.                                                                        |
| `strata unstack [stack]`    | Unregister the stack on GitHub and stop tracking it locally, keeping all branches and PRs. Pass a stack number to target a specific GitHub stack, or `--local` to keep the GitHub stack. Alias: `strata delete`. |
| `strata import`             | Import the current branch's [`gh stack`](https://github.com/github/gh-stack) into `strata`.                                                                                                                      |

**Navigating**

| Command                           | Description                                                                                                                                                                                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `strata up [n]` / `down [n]`      | Move `n` branches up or down the stack (default: `1`), stopping at the top or bottom.                                                                                                                                                      |
| `strata top` / `bottom` / `trunk` | Check out the stack's top branch, bottom branch, or trunk.                                                                                                                                                                                 |
| `strata checkout [target]`        | Check out a branch, a PR (`12`, `#12`, or URL), or the top of a GitHub stack (by number). Untracked stacks are fetched from GitHub automatically. With no target, opens a filterable branch picker. Aliases: `strata co`, `strata switch`. |

**Updating and merging**

| Command                            | Description                                                                                                                                                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `strata rebase [branch]`           | Rebase each branch onto the one below it. Scope with `--upstack` (from branch up) or `--downstack` (up to branch). Pass `--trunk` to also rebase onto the latest trunk, or `--continue` / `--abort` on a conflict. Aliases: `strata restack`, `strata rs`.               |
| `strata submit`                    | Open or update every PR in the stack and register the stack on GitHub. Flags: `--dry-run`, `--draft` / `--no-draft`, `--open` (mark ready for review), `--auto` (use commit titles without prompting), `-m <msg>` (update commit message). Alias: `strata s`.            |
| `strata push`                      | Update existing PRs in the stack without opening new ones.                                                                                                                                                                                                               |
| `strata sync`                      | Clean up after PRs merge on GitHub: delete merged branches, fast-forward local trunk, rebase remaining branches onto trunk, and submit updates (`--no-submit` to skip).                                                                                                  |
| `strata merge [target]`            | Atomically merge stack PRs on GitHub from the bottom up, then sync (`--no-sync` to skip). Pass a PR to merge up through it, a stack number to merge the whole stack, or omit `target` to pick interactively. Flags: `--squash`, `--merge`, `--rebase`, `--merge-method`. |
| `strata continue` / `strata abort` | Resume or cancel a `rebase` or `sync` paused on a conflict.                                                                                                                                                                                                              |
| `strata complete <shell>`          | Print a completion script for zsh, bash, fish, or PowerShell.                                                                                                                                                                                                            |

### Completions

```sh
strata complete zsh > ~/.strata-completion.zsh
printf 'source ~/.strata-completion.zsh\ncompdef _strata st\n' >> ~/.zshrc
```

## Coming from gh stack

`gh stack` (`push`, `submit`, `sync`) force-pushes local branches onto their PRs. To switch a local stack over, run `strata import`: it records the branches and PRs, keeps the GitHub stack intact, and offers to run `gh stack unstack --local` so `gh stack` stops managing them. To pull down a stack you don't have locally, run `strata checkout <pr>`.

From there, the commands work the same, with a few intentional differences:

| Command  | gh stack                                             | strata                                                                                                                                              |
| -------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rebase` | Rebases onto the latest trunk (`--no-trunk` to skip) | Keeps the current trunk base unless `--trunk` is passed (without force-pushes, rebasing onto trunk adds a trunk merge commit to every open PR)      |
| `sync`   | Rebases onto trunk, then force-pushes                | Rebases onto trunk only when PRs merged or GitHub updated the stack, then pushes new commits; always deletes merged branches (`--prune` is a no-op) |
| `submit` | Opens one editor buffer for all new PRs              | Prompts for each new PR title in turn (`--auto` uses commit titles)                                                                                 |
| `push`   | Pushes branches without opening PRs                  | Updates open PRs only; branches aren't pushed to GitHub until `submit` opens their PRs                                                              |

`strata` does not include `modify`, `link`, or `alias`. If you already pushed branches and opened PRs manually, `strata init` followed by `strata submit` adopts open PRs with matching branch names.

## How it works

- A stack is a trunk branch plus an ordered list of local branches (bottom first), stored in `.git/strata/stacks.json` and shared across worktrees.
- Each PR branch on GitHub uses the local branch's name (with `-2`, `-3`, etc. appended if already taken). Don't `git push` PR branches directly—`strata submit` and `strata push` construct their commits.
- Each branch records the commit it was last rebased onto, so after you amend a lower branch, `strata rebase` replays only each upper branch's own commits.
- Each branch pins its last-submitted commit under `refs/strata/pushed/` so `git gc` preserves it. `strata` and `strata diff` compare against this ref to show unsubmitted changes, and `submit` uses it to detect commits pushed to the PR by others—stopping instead of overwriting them unless `--discard-remote-changes` is passed.
- `strata sync` rebases onto trunk only when a PR merges or GitHub moves the stack (via "Update branch" or the stack rebase button). Because rebasing onto trunk adds a trunk merge commit to every open PR on the next submit, `sync` skips rebasing when trunk merely advances. Run `strata rebase --trunk` whenever you want to incorporate new trunk commits.

## Configuration

Settings are read from `git config`:

| Key                 | Default                    | Description                                     |
| ------------------- | -------------------------- | ----------------------------------------------- |
| `strata.repository` | inferred from remote URL   | GitHub repository (`owner/repo`)                |
| `strata.remote`     | `origin`                   | Git remote to fetch from and push to            |
| `strata.trunk`      | remote `HEAD`, else `main` | Default base branch for new stacks              |
| `strata.draft`      | `false`                    | Open new pull requests as drafts                |
| `strata.token`      | `gh auth token` output     | GitHub API token                                |
| `strata.apiUrl`     | `https://api.github.com`   | GitHub REST API base URL                        |
| `strata.view`       | `tree`                     | Default `strata view` layout (`tree` or `list`) |

```sh
git config --global strata.draft true
git config --global strata.view list   # flat column instead of a tree
```

Pass `--token`, `--repository`, or `--remote` to override these for a single run. Registering stacks on GitHub requires stacked pull requests to be enabled on the repository; if disabled, `strata` still chains each PR's base branch onto the branch below it.

## Development

```sh
npm run ci   # typecheck, lint, format check, and tests
```

Node 24 runs the TypeScript source directly. Tests run against [`test/fake_github.ts`](test/fake_github.ts), an in-process fake of GitHub's REST and stacks APIs backed by a bare git repository (inherited from `jjack`).

### Releasing

```sh
npm run release minor   # or patch, major, or a version like 0.3.0
```

It refuses unless you're on `main`, with a clean tree that matches `origin/main`, and `npm run ci` passes. Then it sets the version in `package.json` and the plugin's `plugin.json`, commits, tags `vX.Y.Z`, and pushes both.

The tag triggers the [release workflow](.github/workflows/release.yml): it runs CI, compiles and smoke-tests a binary on each platform (Linux and macOS on x64 and arm64, Windows on x64), publishes them with a `SHA256SUMS` file as a GitHub release, and updates the formula in [`EngineeredDev/homebrew-tap`](https://github.com/EngineeredDev/homebrew-tap). The install script fetches the latest release unless `STRATA_VERSION` names another. Claude Code plugin users get the new skill and hook when they update the marketplace, since the plugin's version changes with each release.

The Homebrew step pushes to the tap with a deploy key, stored in this repository's `HOMEBREW_TAP_DEPLOY_KEY` secret; without it, the release still publishes and the step warns.
