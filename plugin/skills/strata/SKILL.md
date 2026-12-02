---
name: strata
description: "Build, submit, update, merge, and sync stacks of GitHub pull requests from plain git branches with strata (also installed as `st`), which never force-pushes and names its commands like gh stack's: `strata init`, `add`, `up`/`down`, `checkout`, `rebase`, `submit`, `push`, `sync`, `merge`, `view`, `diff`, `import`. Use when the user wants stacked or dependent PRs with strata, asks to split work into reviewable branches in a repo that uses strata, when a strata command refuses, or when moving a gh stack over to strata."
---

# Stacked PRs with strata

strata keeps a stack as a list of local git branches in
`.git/strata/stacks.json`. The **bottom** branch targets main (the trunk) and
merges first; each branch above targets the one below. `strata submit` opens
or updates one pull request per branch and registers them as a GitHub stack.
Updates only add commits to a pull request's branch, so reviewers see what
changed and nothing is force-pushed. `up` moves toward the top, `down` toward
the trunk.

## Setup

1. Run `strata --version`. If it is missing, install it:
   `curl -fsSL https://raw.githubusercontent.com/EngineeredDev/strata/main/install.sh | sh`
   (it installs to `~/.local/bin`), or `brew install engineereddev/tap/strata`
   if the user uses Homebrew.
2. strata needs a GitHub token: it runs `gh auth token`, or reads
   `git config strata.token`. If a command fails with `config`, ask the user
   to run `gh auth login`.
3. Call it `strata` in commands, not `st`: on some machines `st` is another
   program.

## Non-interactive use

Pass `--json` to every strata command. It turns off every prompt (each one
takes its default), prints one JSON document on stdout, and sends the log to
stderr:

```
{ "ok": true,  "command": "submit", "result": {...}, "warnings": [] }
{ "ok": false, "command": "submit", "error": { "code", "message", "branch"?, "pr"?, "fix"? }, "warnings": [] }
```

Exit code 0 is success, 1 a refusal or failure, 2 a usage error. When
`error.fix` is present, it lists the commands that fix the problem, in order.

Without a person to ask, defaults apply, so:

- `strata merge` with no target merges the **whole** stack, without asking.
  Only merge when the user asks, and name the pull request:
  `strata merge 42 --json` merges #42 and the ones below it.
- `strata checkout` and `strata switch` need a target (a branch, a PR number,
  or a GitHub stack number). Without one they fail with `usage`.
- `strata add` needs a branch name, or `-m "message"` to name it from the
  message.
- `strata submit` takes each new pull request's title from its commits.
- `strata diff --json` returns the `git` arguments, not the diff. To read the
  diff, run `strata diff <branch>` without `--json`.

Never push a stack branch yourself (`git push`), and never run
`gh stack push`, `submit`, or `sync` on a stack strata manages: they
force-push over strata's updates. With the strata Claude Code plugin, a hook
(`strata guard`) denies those commands; when it does, run `strata push` or
`strata submit` instead, and don't try to get around it. If the user wants
the push anyway, ask them to run it.

## Branch placement

- **Starting multi-part work:** create the stack before writing files, one
  concern per branch, foundations at the bottom. Don't build everything on
  one branch and split it later.
- **Changing an existing stack:** check out the branch that owns the change,
  commit there, then move the branches above onto it. Never commit a lower
  branch's change on the top branch. If ownership is unclear, run
  `git log --oneline main..<branch> -- <path>` for each branch.

## Building a stack

```sh
strata init auth --json               # new branch at HEAD, checked out
git add … && git commit -m "Add auth middleware"
strata add -Am "Add API routes" --json  # next branch on top, staged and committed
strata submit --json                  # open the pull requests
```

`strata init a b c` makes a stack of existing branches, bottom first.
`strata add` only works on the top branch (`strata top` first). New pull
requests open ready for review unless `strata.draft` is true or you pass
`--draft`. `strata checkout <pr-number>` pulls down a stack that isn't tracked
locally.

## Updating

```sh
strata checkout api --json            # or: strata down
git add … && git commit -m "Add get-user endpoint"   # or --amend
strata rebase --upstack --json        # move the branches above onto it
strata top --json
strata push --json                    # update the existing pull requests
```

`strata push` updates pull requests that exist and opens none; `strata submit`
does both. `strata rebase` never moves the stack onto the newest main unless
you pass `--trunk`, because that adds a merge of main to every pull request.

## Reading state

`strata view --json` returns `result` as a list of stacks: the current one, or
every stack with `--all`. Pass `--local` to skip GitHub (then `status` is
null).

```
trunk                 string
branches[]            bottom first
  name                string
  commit              string | null   (null when the branch is gone)
  commits             number          (the branch's own commits)
  current             boolean
  needsRestack        boolean         (run `strata rebase`)
  since.kind          "new" | "unchanged" | "ahead" | "edited" | "rebased" | "unknown"
                      (how the branch compares with the last submit)
  pr                  number | null
  status              { number, state, isDraft, reviewDecision, checks, url } | null
    state             "open" | "merged" | "closed"
    reviewDecision    "approved" | "changes_requested" | "required" | "none"
    checks            "success" | "failure" | "pending" | "none"
```

## Merging and syncing

`strata merge <pr> --json` merges that pull request and the ones below it on
GitHub, all or none, then syncs. `--squash`, `--merge`, or `--rebase` picks
the method.

After pull requests merge in GitHub's web UI, run `strata sync --json`: it
deletes the merged branches, moves the rest onto main, fast-forwards local
main, and submits the rest (`--no-submit` skips that).

## When a command refuses

| `error.code`                | What to do                                                                                                                              |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `no_stack`                  | `strata init`, or `strata checkout <pr>`                                                                                                |
| `needs_restack`             | `strata rebase`                                                                                                                         |
| `conflicts`                 | Resolve the files, `git add` them, then `strata continue`; or `strata abort`                                                            |
| `rebase_in_progress`        | `strata continue` or `strata abort`                                                                                                     |
| `dirty`                     | Commit or stash first                                                                                                                   |
| `needs_sync`                | `strata sync`                                                                                                                           |
| `merged`                    | `strata sync`, then submit again                                                                                                        |
| `closed`                    | Ask the user: reopen the pull request on GitHub, or pass `--recreate-closed`                                                            |
| `remote_changes`            | Someone else pushed to a pull request. Bring their commits into the local branch, or pass `--discard-remote-changes` if the user agrees |
| `not_mergeable`             | A pull request is closed, merged, or a draft. `strata submit --open` takes drafts out of draft                                          |
| `local_differs_from_merged` | The branch has commits that did not merge. Ask the user where they belong before changing anything                                      |
| `config`                    | No GitHub token or a bad `strata.*` setting: ask the user to run `gh auth login`                                                        |

## Moving from gh stack

On a branch of the gh stack, run `strata import --json`. It records the
branches and pull requests and runs `gh stack unstack --local`, so gh stack
stops managing them. The stack stays on GitHub.

## More detail

`strata <command> --help` lists every flag. The README in the strata
repository (https://github.com/EngineeredDev/strata) describes every command
and setting.
