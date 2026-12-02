# strata

`strata` manages stacked GitHub pull requests from plain git branches, and never force-pushes.

You rebase your branches locally as much as you like. When you submit, `strata` adds new commits to each pull request's branch instead of replacing them, so reviewers see exactly what changed since they last looked, and their comments stay attached.

It is a fork of [`jjack`](https://github.com/david-crespo/jjack), which does the same for [jj](https://jj-vcs.github.io/jj/) users. `strata` swaps jj for git branches and adds a full command line for building and moving around stacks. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for attribution.

## Quick start

```sh
npm install
npm run install-local        # compile bin/strata with Bun, link it into ~/.local/bin as strata and st

strata init auth-middleware     # start a stack with a new branch
git commit -am "Add auth middleware"
strata add -Am "Add API routes" # next branch, on top, named add-api-routes, committed
strata submit                   # open the pull requests and register a GitHub stack
strata                          # see the stack, with reviews and checks
```

After review feedback on a lower branch:

```sh
strata down                     # go to the branch that needs the fix
git commit --amend           # or a new commit
strata rebase --upstack         # move the branches above onto it
strata push                     # each PR gets new commits, not a force-push
```

When the bottom pull requests are approved:

```sh
strata merge                    # merge them on GitHub, all at once, then sync
```

`strata sync` does the same after a merge in GitHub's web UI: it deletes the merged branches, moves the rest onto main, and submits.

## Why no force-pushes

Say you have a stack of three pull requests, A, B, and C, and the bottom one has three commits:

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

You amend A2 locally, and run `strata rebase`:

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

To git, everything from A2' on is new, so pushing the branches as they are means force-pushing all three, and GitHub can't show reviewers what changed. `strata submit` pushes this instead:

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

`U` is an ordinary commit on top of A's branch with your edit. `MB` merges it into B, and `MC` merges that into C. Every commit already on GitHub stays, so each pull request shows the update as new commits. Your local branches stay clean: the pull request branches are a projection of them, built with `git merge-tree` and `git commit-tree`, and every push is a fast-forward.

## Installing

`npm run install-local` compiles a standalone executable with [Bun](https://bun.sh) (`bun build --compile`) to `bin/strata`, and symlinks it as `~/.local/bin/strata` and as the short form `~/.local/bin/st`. The executable needs neither Node nor Bun to run. After pulling changes, run `npm run compile` again; the symlink picks up the new build.

Without Bun, `npm run build && npm install --global .` installs the bundled `dist/strata.js`, which needs Node 24.

## Commands

Run `strata <command> --help` for every flag. In a terminal, `strata` asks before it pushes and prompts for anything it needs; pass `-y` to take every default, and `--json` for one JSON document on stdout.

The commands are named like [`gh stack`](https://github.com/github/gh-stack)'s, so the same habits work. [Coming from gh stack](#coming-from-gh-stack) lists where they act differently.

**Seeing the stack**

| Command                  | What it does                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strata` / `strata view` | Show the current stack, top first: each branch's PR, review, checks, and what changed since the last submit. A name is green when its PR is approved and its checks pass, red when checks fail or changes are requested. `-a` shows every stack, `-l` skips GitHub. `--list` (or `-s`) draws one straight column instead of a tree, and `--tree` the tree (default: `strata.view`). Also `strata ls`. |
| `strata diff [branch]`   | Show what changed in a branch since the last submit, without the changes that came from below. This is what reviewers will see as new. `--commits` compares commit by commit (`git range-diff`), `--stat` lists files.                                                                                                                                                                                |
| `strata open [branch]`   | Open the branch's pull request in the browser.                                                                                                                                                                                                                                                                                                                                                        |

**Building a stack**

| Command                     | What it does                                                                                                                                                                                                                      |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strata init [branches...]` | Start a stack: from the current branch, from a new branch at HEAD (`strata init new-name`), or from existing branches, bottom first. `-b`/`--base` sets the target branch.                                                        |
| `strata add [branch]`       | Create a branch at HEAD on top of the stack and check it out. `-m "message"` commits the staged changes to it, `-A` stages every change first and `-u` the tracked files'; without a name, the branch is named after the message. |
| `strata remove [branch]`    | Take a branch out of the stack. Its commits then count as part of the branch above.                                                                                                                                               |
| `strata unstack [stack]`    | Unstack the stack on GitHub and stop tracking it here. Branches and pull requests stay. `--local` leaves the GitHub stack; a number unstacks that GitHub stack. Also `strata delete`.                                             |
| `strata import`             | Take over the current branch's [`gh stack`](https://github.com/github/gh-stack).                                                                                                                                                  |

**Moving around**

| Command                           | What it does                                                                                                                                                                                                                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strata up [n]` / `down [n]`      | Check out the branch `n` above or below (default 1), stopping at the top or bottom.                                                                                                                                                                                                 |
| `strata top` / `bottom` / `trunk` | Check out the top or bottom branch, or the stack's main branch.                                                                                                                                                                                                                     |
| `strata checkout [target]`        | Check out a branch, a pull request (`12`, `#12`, or its URL), or a GitHub stack's top (its number). A stack no local stack has is pulled down from GitHub and tracked. Without a target, pick a branch from a list: type words to narrow it. Also `strata co`, and `strata switch`. |

**Updating**

| Command                            | What it does                                                                                                                                                                                                                                                                                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strata rebase [branch]`           | Move each branch onto the one below it, after a lower branch changed. `--upstack` moves only the branch and those above it, `--downstack` only those up to it. `--trunk` also moves the bottom onto the newest main. `--continue` and `--abort` finish or stop one that stopped on a conflict. Also `strata restack`. |
| `strata submit`                    | Open or update every pull request in the stack, and register them as a GitHub stack. `--dry-run`, `--draft` / `--no-draft`, `--open` (new PRs ready for review, and drafts taken out of draft), `--auto` (titles from the commits, no questions), `-m` for the update commit's message.                               |
| `strata push`                      | `strata submit` for the pull requests that exist: it opens none.                                                                                                                                                                                                                                                      |
| `strata sync`                      | After pull requests merge on GitHub: delete their branches, move the rest onto main, fast-forward local main, and submit (`--no-submit` skips that).                                                                                                                                                                  |
| `strata merge [target]`            | Merge the stack's pull requests on GitHub, bottom first, all or none: up to the one you pick, a pull request and those below it, or a GitHub stack's number. `--squash`, `--merge`, `--rebase`, or `--merge-method`. Then it syncs (`--no-sync` skips that).                                                          |
| `strata continue` / `strata abort` | Finish or stop a `rebase` or `sync` that stopped on a conflict.                                                                                                                                                                                                                                                       |
| `strata complete <shell>`          | Print a completion script for zsh, bash, fish, or PowerShell.                                                                                                                                                                                                                                                         |

### Completions

```sh
strata complete zsh > ~/.strata-completion.zsh
printf 'source ~/.strata-completion.zsh\ncompdef _strata st\n' >> ~/.zshrc
```

## Coming from gh stack

`gh stack push`, `submit`, and `sync` force-push your local branches over their pull requests. `strata import` reads the current gh stack, records its branches and pull requests, and then offers to run `gh stack unstack --local`, so gh stack stops touching those branches. The stack stays registered on GitHub. To pick up a stack you don't have locally, `strata checkout <pr>` pulls it down from GitHub.

After that, use `strata` with the commands you know. Where they act differently:

| Command  | gh stack                                           | strata                                                                                                                                                       |
| -------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rebase` | moves onto the newest trunk (`--no-trunk` to skip) | leaves trunk out (`--trunk` to include): without force-pushes, moving onto main adds a merge of main to every pull request                                   |
| `sync`   | rebases, then force-pushes                         | moves onto main only when something merged (or GitHub moved the stack), then submits new commits; merged branches are always deleted (`--prune` is accepted) |
| `submit` | one editor for every new pull request              | asks for each new title in turn (`--auto` takes them from the commits)                                                                                       |
| `push`   | pushes branches, opening nothing                   | updates the pull requests that exist; a branch has no copy on GitHub until its pull request opens                                                            |

`strata` has no `modify`, `link`, or `alias`. `strata submit` also takes over an open pull request whose branch has the same name as a stack branch, so a stack made with `strata init` on top of branches you already pushed works too.

## How it works

- A stack is a trunk and a list of local branches, bottom first. `strata` keeps them in `.git/strata/stacks.json`, shared by every worktree.
- Each pull request's branch on GitHub has the same name as the local branch (with `-2` added if that name is taken). Don't push those branches yourself: `strata submit` builds what goes on them.
- Each branch remembers the commit it was last rebased onto, so after you amend a lower branch, `rebase` moves only the branch's own commits.
- Each branch also remembers the commit the last submit pushed, pinned under `refs/strata/pushed/` so garbage collection keeps it. `submit` uses it to tell your own edits from someone else's push: if someone else pushed to a pull request, `submit` stops instead of dropping their commits (`--discard-remote-changes` overrides). `strata` and `strata diff` use it to show what changed since the last submit.
- `sync` only moves the stack onto main when something merged, or when GitHub already moved it (the stack's rebase button, or "Update branch"). Moving onto main means every pull request gets a merge of main on the next submit, so it doesn't do that just because main moved. Run `strata rebase --trunk` when you want it.

## Configuration

Settings are git config keys:

| Key                 | Default                                              |
| ------------------- | ---------------------------------------------------- |
| `strata.repository` | from the remote's URL (`owner/repo`)                 |
| `strata.remote`     | `origin`                                             |
| `strata.trunk`      | the remote's HEAD branch, else `main`                |
| `strata.draft`      | `false`: open new pull requests as drafts            |
| `strata.token`      | the output of `gh auth token`                        |
| `strata.apiUrl`     | `https://api.github.com`                             |
| `strata.view`       | `tree`: how `strata` draws a stack, `tree` or `list` |

```sh
git config --global strata.draft true
git config --global strata.view list   # a straight list instead of a tree
```

`--token`, `--repository`, and `--remote` override these for one run. Registering GitHub stacks needs stacked pull requests turned on for the repository; without them, the pull requests still target each other.

## Development

```sh
npm run ci   # typecheck, lint, format check, and tests
```

Node 24 runs the TypeScript directly. The tests run against [`test/fake_github.ts`](test/fake_github.ts), an in-process fake of GitHub's REST and stacks APIs backed by a bare git repository, inherited from `jjack`.
