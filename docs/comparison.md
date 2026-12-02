# Differences from other stack tools

## `jjack`

`strata` is a fork of [`jjack`](https://github.com/david-crespo/jjack), and pushes updates the same way: each update adds commits to a pull request's branch, with merge commits carrying changes from below, so nothing is force-pushed. What's different:

- **git branches instead of jj changes.** A stack is a list of local branches. jj's change IDs and evolution log are replaced by what strata records per branch: the commit it was last restacked onto, and the commit the last submit pushed.
- **A command line for the whole loop.** `init`, `add`, `up`/`down`/`top`/`bottom`, `checkout`, `rebase`, `continue`/`abort`, `view`, `diff`, `merge`, and `import`, named like gh stack's, with Clack prompts in a terminal and completions.
- **No stack files or `Pull Request:` lines.** Titles and bodies of new pull requests come from commit messages (and a prompt); after that, GitHub's copy is the one that counts.
- **`merge` instead of `land`, and no `close`.** `strata merge` uses GitHub's stack merge, then syncs.

## `gh stack`

[`gh stack`](https://github.com/github/gh-stack) manages the same kind of stack (one branch per pull request, registered as a GitHub stack), and `strata`'s commands and most flags are named like its. The difference is the push: `gh stack push`, `submit`, and `sync` force-push your local branches over their pull requests, so after a rebase, reviewers can't see what changed. `strata` keeps the pull request branches append-only. `strata import` takes over a gh stack, and `strata checkout <pr>` pulls one down from GitHub.

Because of that, a few defaults differ: `strata rebase` leaves trunk out unless you pass `--trunk` (moving onto main adds a merge of main to every pull request), and `strata sync` moves onto main only when something merged. `strata` has no `modify`, `link`, or `alias`.

## `git-spice`

[`git-spice`](https://github.com/abhinav/git-spice) also stacks plain git branches, and restacks and submits them, but submitting a rebased branch force-pushes it (with a lease). It supports GitLab, and doesn't register GitHub stacks.

## `spr`

[`spr`](https://github.com/getcord/spr), the git tool `jj-spr` (and so `jjack`) came from, also never force-pushes, but makes one pull request per commit on a single branch, with an extra base branch for each.
