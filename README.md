# Claude usage

See how much Claude Code you've used in a folder: tokens, estimated cost, which models, which
sessions. Run one command in your terminal and get the overview straight away. Nothing to set up,
no server, and nothing leaves your machine.

```
Claude Code usage · /Users/you/projects
 Today   7 days  [ 30 days ]  90 days   All time    r to cycle
▸ Overview     Folders     Models     Accounts     Sessions
──────────────────────────────────────────────────────────────────
≈ Cost (API rates)   $142.18
Total tokens         381,204,557
Output tokens        1,402,311
Messages             1,630
Sessions             12

Daily cost · one bar per day
   $31.40 │            ██                ▃▃
          │      ▅▅    ██    ▂▂          ██    ▇▇
       $0 │▁▁    ██    ██ ▅▅ ██    ▁▁    ██ ▃▃ ██
          └──────────────────────────────────────
           23 Nov                         22 Dec

Folders · top 3 of 3
Folder        Messages  Input  Cache write  Cache read  Output   ≈ Cost
website          1,204   8.1k        6.2M     301.0M    1.1M  $118.40
scripts            380   2.2k        1.4M      60.3M  250.0k   $21.06
docs                46    310      120.5k       4.1M   21.0k    $2.72
```

_(Example output. Your numbers will differ.)_

## Before you start

You need:

1. **Node.js 18 or newer.** Check with `node -v`. If it's missing, install it from
   <https://nodejs.org> (the LTS version is fine).
2. **Claude Code used on this computer.** The tool reads Claude Code's own history files in
   `~/.claude/projects`, so it only shows work done on this machine.

## Run it

Go to the folder you want to check (subfolders are included) and run:

```sh
cd ~/path/to/your/project
npx github:shahzaib3120/claude-usage
```

The first run downloads the tool, which takes a few seconds. It then opens full screen in your
terminal. Use these keys:

| Key | What it does |
|---|---|
| `r` | next date range: Today → 7 days → 30 days → 90 days → All time |
| `R` (Shift+r) | previous date range |
| `←` `→` (or `1`–`5`) | switch tab: Overview, Folders, Models, Accounts, Sessions |
| `↑` `↓`, PgUp, PgDn | scroll long lists |
| `q` or Esc | quit |

**The tabs:**

- **Overview**: totals, a daily cost chart, top folders and top models.
- **Folders**: usage per subfolder of the folder you're in.
- **Models**: usage per Claude model (Opus, Sonnet, Haiku…).
- **Accounts**: usage per Claude account, if you've signed in with more than one.
- **Sessions**: every conversation, named by its title, most expensive first.

## Install it as a command (optional)

To type `claude-usage` instead of the `npx …` line:

```sh
npm install -g github:shahzaib3120/claude-usage
```

Run the same command again to update to the latest version. To remove it, run
`npm uninstall -g claude-usage`.

## Options

```sh
claude-usage                      # interactive view of the current folder
claude-usage ~/projects/website   # a different folder
claude-usage --days 7             # start on the last 7 days
claude-usage --print              # print a report once and exit (no interactive view)
claude-usage --print --all        # same, listing every session instead of the top 10
claude-usage --json               # raw data, for scripts
claude-usage --help               # all options
```

When the output goes to a file or another program (for example `claude-usage > report.txt`), it
prints the report automatically instead of opening the interactive view.

## Good to know

- **Cost is an estimate.** It uses Claude Code's own records of what each session would cost at API
  prices. If you're on a Pro, Max, Team or Enterprise plan, you aren't billed this amount; treat it as a
  measure of how much of your plan you've used.
- **Token counts are exact.** They come from each response Claude Code recorded.
- **"No Claude Code activity found"** means no Claude Code sessions were started in that folder (or
  its subfolders) during the selected range. Run it from the folder you actually work in, or press
  `r` to widen the range.
- **"Unknown account" / "Account 1a2b3c4d"**: account names are picked up from the account you're
  currently signed in to. Older sessions from other accounts show a short ID instead.
- **More than one Claude config folder?** Point it at all of them:
  `CLAUDE_CONFIG_DIRS=~/.claude,~/.claude-work claude-usage`. `CLAUDE_CONFIG_DIR` is honoured too.
- **The first run reads all your history, so it can take a few seconds.** After that it remembers
  what it has read and only reads new lines, so it opens almost instantly. The cache lives in
  `~/.cache/claude-usage` (`%LOCALAPPDATA%\claude-usage` on Windows) and is safe to delete.
- **Works on macOS, Linux and Windows**, from any folder, including the top of a drive (`/` or `C:\`)
  to see everything.
- **Privacy:** it only reads files on your computer (and writes its cache there) and makes no
  network requests.

---

## Browser dashboard (optional)

The repo also has a small local web dashboard with the same Claude Code data, plus OpenAI API spend.
Clone the repo and run:

```sh
git clone https://github.com/shahzaib3120/claude-usage.git
cd claude-usage
npm start            # → http://localhost:4321   (PORT=xxxx to change)
```

### Claude Code tab

Pick a folder in the page (default `~`, your whole home folder). Account names are saved to `accounts.json`
(gitignored); edit that file to rename an `Account 1a2b3c4d` entry. Extra config dirs work the
same way: `CLAUDE_CONFIG_DIRS=~/.claude,~/.claude-work npm start`.

### API keys tab

Add keys in the page under **Manage keys**, or set `OPENAI_ADMIN_KEY` in the environment.

The OpenAI usage/costs API only accepts **Admin keys** (`sk-admin-…`), created by an org owner at
<https://platform.openai.com/settings/organization/admin-keys>. Normal project keys (`sk-proj-…`)
are rejected with a permissions error. One admin key shows the whole organisation, broken down
by project and model.

### Security

- Binds to `127.0.0.1` only and rejects requests whose `Host` isn't localhost.
- Keys live in `keys.json` (mode 600, gitignored) and are never sent to the browser, only masked.
- Results are cached in memory for 5 minutes; **Refresh** bypasses the cache.

### Adding a provider

Create `providers/<name>.js` exporting `id`, `name`, `keyHint` and
`fetchUsage(key, { days })` → `{ currency, total, daily: [{date, value}], stats, breakdowns, warnings }`
(see `providers/openai.js`), then register it in `providers/index.js`.
