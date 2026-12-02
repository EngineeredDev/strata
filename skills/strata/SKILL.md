---
name: strata
description: "Build, submit, update, merge, and sync stacks of GitHub pull requests from plain git branches with strata, which never force-pushes and names its commands like gh stack's: `strata init`, `add`, `up`/`down`, `checkout`, `rebase`, `submit`, `push`, `sync`, `merge`, `view`, `diff`, `import`. Use when the user wants stacked PRs pushed or updated with strata, when an strata command refuses, or when moving a gh stack over to strata."
---

# Stacked PRs with strata

strata keeps a stack as a list of local git branches, bottom first, in
`.git/strata/stacks.json`. `strata submit` opens or updates one pull request per
branch, each based on the branch below, and registers them as a GitHub stack.
Updates only add commits to a pull request's branch; nothing is force-pushed.
The README at the root of the strata repository has every command and setting.

## Before you start

- Check that `strata --help` works.
- Always pass `-y` (take every default, ask nothing) when you run strata, since
  prompts would block. Pass `--json` when you read the result: stdout then has
  one JSON document with `ok`, `result` or `error`, and `warnings`; the log goes
  to stderr. Exit code 0 is success, 1 a refusal or failure, 2 a usage error.
- Never push a stack branch yourself (`git push`), and never run
  `gh stack push`, `submit`, or `sync` on a stack strata manages: they force-push.

## Building a stack

```sh
strata init first-branch -y          # new branch at HEAD, checked out
git commit -m "…"
strata add second-branch -y          # new branch on top, checked out
git commit -m "…"                 # or both at once: strata add -Am "…" -y
strata submit -y
```

`strata init a b c` makes a stack of existing branches, bottom first. `strata add`
only works on the top branch (`strata top` first). Put each change on the branch
that owns it: `strata checkout <branch>`, commit or amend, then `strata rebase`.
`strata checkout <pr-number>` also pulls down a stack that isn't tracked locally.

## Updating

1. Check out the branch that needs the change and commit (or amend).
2. Run `strata rebase --upstack -y` so the branches above move onto it.
3. Run `strata submit -y` (or `strata push -y`, which opens no new pull requests).

`strata rebase` never moves the stack onto the newest main unless you pass
`--trunk`, unlike `gh stack rebase`.

`strata view --local --json` shows each branch's `needsRestack` and `since`
(what changed since the last submit). `strata diff <branch>` shows the edit
reviewers will see.

## Merging

`strata merge -y` merges the whole stack on GitHub at once (`strata merge <pr> -y`
merges that pull request and the ones below it), then syncs. Only merge when
the user asks.

After a merge in GitHub's web UI, run `strata sync -y`: it deletes the branches
whose pull requests merged, moves the rest onto the new main, fast-forwards
local main, and submits the rest (`--no-submit` skips that).

## When a command refuses

- `needs_restack`: run `strata rebase`.
- `conflicts`: a rebase stopped. Resolve the files, `git add` them, then run
  `strata rebase --continue`; or `strata rebase --abort`.
- `not_mergeable`: a pull request is closed, merged, or a draft
  (`strata submit --open` takes drafts out of draft).
- `dirty`: commit or stash first.
- `remote_changes`: someone else pushed to a pull request. Bring their commits
  into the local branch, or pass `--discard-remote-changes` if the user agrees
  to drop them from the diff.
- `merged`: run `strata sync`, then submit again.
- `closed`: reopen the pull request on GitHub, or pass `--recreate-closed`.
- `local_differs_from_merged`: the branch has commits that did not merge. Ask
  the user where they belong before changing anything.

## Moving from gh stack

On a branch of the gh stack, run `strata import -y`. It records the branches and
pull requests and runs `gh stack unstack --local`, so gh stack stops managing
them; the stack stays on GitHub.
