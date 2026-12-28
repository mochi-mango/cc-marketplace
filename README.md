# cc-marketplace

A Claude Code marketplace with one plugin, **`cc-hub`**: the status line and the git row in one.

```
⎇ main ↑1,↓0 +1,~3,-2,?4 (+120,-34) ≡ 2 ⌥ 5
👾 Opus 5.5 high ϟ │ claude-statusline │ ◷ 1h 5m │ ► auto
ctx ▰▰▰▰▱▱▱▱▱▱ 42% (84k/200k) │ 5h ▰▰▰▰▰▰▰▱▱▱ 67% (1h 30m) │ 7d ▰▰▰▰▰▰▰▰▰▱ 91% (2d 7h)
```

- **Git row**: the current branch, with `*` (yellow) while tracked changes are not committed, commits ahead/behind (↑ ↓), in a linked worktree its name (`⧉ wt-name`, cyan), file counts (added +, modified ~, deleted -, untracked ?), lines added/removed in brackets (`(+120,-34)`), stashes (≡) and local branches (⌥). A git operation stopped midway shows in red after the branch, with the conflicts left: `REBASE 3/7`, `AM 1/2`, `MERGE`, `CHERRY-PICK`, `REVERT` or `BISECT`, then `✕2`; during a rebase the row names the branch being rebased. It follows the session into a worktree (EnterWorktree, `--worktree`) and back. It refreshes every 4 seconds (`gitRefresh`) and after every Bash, Edit or Write call, and is hidden outside a git repository.
- **Status line**: the model with its effort and a bolt `ϟ` in fast mode, the project folder, the session time, the permission mode with its icon (`○ manual`, `» accept edits`, `◇ plan`, `► auto`, `‼ bypass`); then the context window and the 5-hour and 7-day limits, green below 60%, yellow from 60% and red from 85%. A limit with no data yet shows `--`; rate limits come only with a Pro/Max subscription, after the first reply of the session. The effort shows once the first reply has come, or earlier when it is set in settings.

Both are drawn by Claude Code itself from the session's figures, with no statusline command to run, and indented to line up with the prompt's text.

## Clickable

The status line's pieces run the command that changes or explains them:

- the model: `/model`, the model picker;
- the effort: `/effort`, the effort picker;
- the bolt `ϟ`: `/fast`, turns fast mode off;
- the `ctx` meter: `/context`;
- the `5h` and `7d` meters: `/usage`.

A command run while Claude is answering waits for the answer to end.

## Git status pane

`/git-panel`, or the `[show]` button at the end of the git row above the prompt, opens a pane; the button then reads `[hide]` and closes it. Above its three tabs, the branch and its upstream, with commits ahead/behind and any operation stopped midway.

**Status**:

- the remotes and the local branches (upstream and ahead/behind), three rows each, with ▲ ▼ to move through longer lists;
- the files by state: `●` staged, `◐` partly staged, `○` not staged or untracked, `✕` conflict (the legend is in the pane);
- press a file to see its diff. The files scroll; the header stays put.

**History**: the current branch's last 100 commits, newest first, the ones not pushed yet in green. Each has its signature mark: `✓` signed and verified, `?` signed but not checkable here (no key, or no `gpg.ssh.allowedSignersFile` for SSH signatures), `·` unsigned, `✗` bad, expired or revoked. Press a commit to see its message, files and patch.

**Stash**: the stashes, newest first; press one to see its files and patch, untracked files included. The pane only shows them: it neither applies nor drops one.

What you press opens in place of its tab's list, under the branch line and the tabs: `← back` returns to the list, `◀` and `▶` move to the entry before or after it (newer and older on History and Stash, previous and next file on Status), and `3/100` says where you are. Each tab keeps its own: switching tabs and back finds it still open.

It refreshes every 4 seconds while open (`paneRefresh`) and after every Bash, Edit or Write call.

## Install

```sh
claude plugin marketplace add mochi-mango/cc-marketplace
claude plugin install cc-hub@cc-marketplace
```

## Options

In `/config`:

- `position`: where the status line draws: `below` (the default) under the prompt, above its hint line; or `above` the prompt.
- `gitPosition`: where the git row draws: `above` (the default) or `below`.
- `order`: when both share a place, `git-first` (the default) or `status-first`.
- `refresh`, `gitRefresh`, `paneRefresh`: seconds between reads of the status line (5 by default), the git row (4) and the git pane while open (4), from 1 to 600. Each also refreshes after replies and tool calls.
- `bar`: the bar width, 15 by default (`0` hides the bars).
- `barStyle`: `slim` (`▰▱`, the default), `block` (`█░`, full-height cells, the easiest to read) or `ascii` (`#-`, for any font).
- `fullPath`: the whole project path instead of the folder name.
- `git`: show the git row (on by default).
- `guardConventional`: the commit guard's Conventional Commits check, off by default. After a shell call of Claude's that made a commit, a subject that is not `type(scope): description` is reported to Claude, which amends it, and to you as a toast. Merge, revert, `fixup!` and `squash!` subjects pass.
- `guardTrailer`: the commit guard's co-author check, off by default: a `Co-Authored-By` line must be in the message's last paragraph, with no blank line after it, or git and GitHub do not read it as a co-author.


## Colors

Everything uses the terminal's own 16 colors, so when you change the terminal theme, the rows change with it. The git row: magenta for the branch and branch count, green for added lines and files and push (↑), blue for modified files and stashes, red for deleted, yellow for untracked, pull (↓) and the uncommitted `*`, cyan for the worktree. The status line: the model bright blue, the effort by level from cold to hot (low cyan, medium green, high yellow, xhigh magenta, max bold red), the folder green, the session time gray, the mode colored by risk (plan cyan, auto yellow, bypass red), and the bars green, yellow or red by use.
