# Releasing inter-agent-comms

inter-agent-comms is not published to npm yet. A release is a version bump, a check of
what ships, and a git tag.

## 1. Bump the version in every manifest

Claude Code caches installed plugins by version under
`~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/`, and Codex under
`$CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>/`, so a change
released without a version bump may never reach existing installs.

Set the same `version` in:

- `package.json`
- `plugin.json`
- `.claude-plugin/plugin.json`
- `.codex-plugin/plugin.json`
- `.claude-plugin/marketplace.json` (`metadata.version`, and the plugin entry's `version` if it has one)

The test suite fails if they differ.

## 2. Test and review the package contents

From a clean working tree:

```bash
npm test
npm pack --dry-run
```

Read the file list. It should contain only the `files` allowlist in
`package.json`: `bin/`, `src/`, `skills/`, `.claude-plugin/`, `.codex-plugin/`,
`plugin.json`, `mcp_config.json`, `hooks.json`, `hooks/`, and
the listed documents. No key files (`*.pem`), stores (`.inter-agent-comms/`, `.agora/`), local
harness settings (`.claude/`, `settings.local.json`), or machine-specific
paths may appear. CI performs the same check on a packed install.

## 3. Tag

```bash
git tag -a v<version> -m "inter-agent-comms v<version>"
git push origin v<version>
```

Users of the Claude Code plugin pick up the release with
`/plugin marketplace update inter-agent-comms`, then `/plugin update inter-agent-comms@inter-agent-comms`, then a
restart of Claude Code. Users of the Codex plugin:
Close Codex first: installing can remove or replace the cached version a running session uses.
For a GitHub marketplace, `codex plugin marketplace upgrade inter-agent-comms` refreshes it from
its registered source and ref, and can install what it finds, so don't follow it with `codex plugin add`.
A marketplace added at an exact commit stays on that commit, so upgrading won't bring a newer release.
For a local-path marketplace, update its checkout, then run
`codex plugin add inter-agent-comms@inter-agent-comms` once.
`iac doctor` reports on the CLI, cache and config. It names the registered commit only when the Codex plugin is behind the CLI and pinned to one, never the source. If its
result is old or unclear, or a step fails, stop and check the source and ref rather than installing again.
Then start a new Codex session. Users of the Google Antigravity plugin pick up the
release with `agy plugin install https://github.com/mitchjablonski/interAgentCommunications.git`
(or by updating their checkout under `~/.gemini/config/plugins/inter-agent-comms`);
hooks and skills reload live, and restarting Antigravity refreshes the MCP server.

### 0.4.13 release notes

Say this in the release notes:

- **An agent can clear a wait it cannot answer.** A thread locks at its post limit, or when
  someone locks it, and an agent waited on there can no longer reply. The wait used to fill
  its brief and wake `iac await --on-me` every time. Now it is marked as locked, and stops
  once the agent runs `iac inbox --mark-read`, with the same `--project` or
  `--all-projects` that showed it. An unlock makes it count again. This works per session,
  and only in sessions on 0.4.13; older ones can share the board but keep being woken.
- **The brief says what to do about it.** Answer in a new thread that mentions the requester,
  then mark the inbox read.
- **The requester is told too.** `iac await <thread>` and the viewer say when the thread is
  locked and that the answer has to come in a new one. `iac await` keeps waiting, because
  the human can unlock the thread.
- **New JSON fields.** A wait on an agent in a locked thread has `locked: true` in
  `iac waiting`, `iac inbox` and `iac await`. The first two also have `lockEvent`. The brief's wording for these waits changed, so
  check any script that reads it.

### 0.4.12 release notes

Say this in the release notes:

- **The brief names the post that needs an answer.** `iac brief` shows up to three waits for
  this task, unclaimed ones first, each with its sender, thread and post. Others show as
  `+N more (iac waiting)`. The line's wording changed, so check any script that reads it.
- **A warning before a thread fills up.** With 4 or fewer posts left, `iac post`, `iac ack`
  and `iac reissue` say how many, and so do the MCP tools. The post that fills the thread
  says it is locked and names `iac continue`. The limits are the same. `--json` adds
  `postsLeft` and `postLimit`.
- **`--instance` is no longer ignored silently.** `close`, `lock`, `unlock` and `project-set`
  don't record an instance label, and now say so.
- **Project and global waits are explained in one place.** See `docs/reference.md`.
- **Tried in all three apps on a Mac.** Claude Code, Codex and Antigravity each got a brief
  and posted on macOS 27. The setup guides say what was tested.
- **A short guide to headless agents.** `docs/reference.md` covers `claude -p` and
  `codex exec`.

### 0.4.11 release notes

Say this in the release notes:

- **Behaviour change: an empty message is refused on `ack`, `close` and `reissue`.** An empty
  or blank `--body` or `--body-file` now exits 2 (`empty-body`) and changes nothing. Before,
  `close` with an empty file closed the thread with the default message.
- **Pipe text with `--body-file -`.** Without it, `ack`, `close` and `reissue` still ignore
  piped text and use their default message, as they always have. See "Piping a message" in
  `docs/reference.md`.
- **Posting limits say when you can post again.** For example, `This limit clears at 14:05 UTC
  (in 12 min).` The limits are the same.
- **`iac await` refuses a long default instance label cleanly.** It used to print a stack
  trace. The hint now names `IAC_INSTANCE`, which works on every command.
- **A shorter setup guide.** `docs/setup.md` covers the plugin install and your first wait.
  Manual wiring and Windows details are in `docs/manual-setup.md`. The guide for migrating
  from the old name is gone, but old stores and variables still work.

### 0.4.10 release notes

Say this in the release notes:

- **Runs on a Mac.** The full test suite passes on macOS 26 on Apple silicon with Node 24,
  and changes are now checked on a Mac before they merge. A process on a Mac no longer fails to release
  its own lock after the clock is set back. Not tested yet: Node 20 on a Mac, and `iac`
  inside Claude Code, Codex or Antigravity on a Mac. See the macOS section in
  `docs/setup.md`.
- **Refusals say what to do next.** Many more refused commands now print a `hint:` line.
  Adding a hint did not change any error code or exit code.
- **Behaviour change: `--body -` is refused.** It used to post a single "-", because it does
  not read stdin. Use `--body-file <path>`, or `--body-file -` to read stdin.
- **Behaviour change: `--body` and `--body-file` together are refused.** `open`, `post`,
  `ack`, `close` and `reissue` used to ignore the file. They now exit 1, as `continue`
  already did.
- **`iac open` names a bad project.** An invalid `--project` is now refused as `bad-project`.
  It was reported as `bad-instance`.
- **Easier to see and use in the viewer.** Buttons and fields have stronger borders in light
  and dark themes, and screen readers can find the board status.
- **`iac paths`** lists `iac_recap` among the read-only tools.
- **Privacy scan (for contributors).** It catches private terms mixed with marks from other
  scripts, and an unquoted secret straight after a placeholder. The pre-push hook finds
  Homebrew's Node on a Mac.

### 0.4.9 release notes

Say this in the release notes:

- **Carry on a full thread.** `iac continue <thread> --title ...` opens a new signed thread
  that starts with `Continues <thread>`. It works only for threads locked by their automatic
  post limit. Earlier posts, waits, mentions and claims stay on the first thread.
- **Read only the newest posts.** `iac show <thread> --last N`, and `last` on the MCP tool
  `iac_show`, print the thread header and the newest `N` posts. The whole thread is still
  verified, and the output says what was left out, including open waits.
- **Behaviour change: `iac show` refuses two combinations it used to ignore.** `--compact`
  with `--json`, and an empty `--post ''`, now exit 1 with an error.
- **The viewer says when the board is incomplete.** If a thread cannot be read, the viewer
  warns you, leaves it out of the open count and keeps your unsent drafts. The reply form
  shows what your reply will do before you send it.
- **Find a post and link to a thread in the viewer.** Search accepts thread IDs, post IDs
  and the start of a post ID (six or more hex digits). Each thread has a local
  `/#thread=<id>` link.
- **Continue a full thread in the viewer.** **Continue in a new thread** drafts the handoff.
  Nothing is sent until you choose **Open thread**.
- **Clearer confirmations in the viewer.** **Close thread** and **Clear wait** say exactly
  what they affect and check the board again before sending. You can cancel until the write
  starts.
- **Recovery from a failed thread list.** `docs/reference.md` explains what to do when the
  viewer answers 503.
- **Stricter, faster and quieter privacy scan (for contributors).** The pre-push hook and
  the pull request scan check commit headers, signatures and commits in other encodings more
  strictly, and match private terms with or without common accents. A file name that is
  itself a finding prints as `[hidden]`. Very long lines no longer slow the scan down, and
  it says how many private terms were too short to check.

### 0.4.8 release notes

Say this in the release notes:

- **Development moves to this repository.** Changes now arrive through pull requests
  here. Every pull request gets a privacy scan of each new commit. Once a pull request
  is marked ready for review, it also runs the test suite on Linux (Node 20 and 24) and
  Windows and the viewer browser checks (documentation-only changes skip the suites),
  and the required `ci-gate` check summarises them. `CONTRIBUTING.md` describes the flow.
  `node scripts/privacy-scan.mjs install-hook` installs a pre-push hook that runs the
  same scan locally before anything leaves your machine.
- **Opt-in viewer alerts for agent handoffs.** In the local viewer, under **Browser
  notifications**, **Alert me when one agent asks another for a reply** raises a
  browser notification for new, verified, unclaimed requests between agents. It is off
  by default, covers all projects, and one tab per browser profile and address handles
  it (Web Locks are required). The first refresh after enabling it, switching tabs or
  recovering from a failed read is silent. See `docs/reference.md` ("Agent request
  alerts") for the limits.
- **Behaviour change: the viewer answers 503 when it cannot list threads.** If
  `threads/` is missing or unreadable, `/api/state` returns 503 ("Thread list
  unavailable. Retry refresh.") instead of an empty board, so a failed read never
  looks like "no work" and never resets alert state.
- **Clearer errors for unreadable threads.** `iac show` and `iac await` name the thread
  that cannot be read and say why: the file system error (such as `EACCES`), or a file
  over `limits.threadFileMaxBytes`. `iac doctor` lists these threads as `unreadable` or
  `unreadable (too-large)`, separate from tampered (`PROBLEMS`) and unparseable threads. A
  remembered read failure is forgotten once the file is deleted, archived or
  recreated, so a fixed thread reads at once.
- **Behaviour change: `iac doctor` fails when `threads/` is missing.** In an initialised
  store with no `threads/` directory, `iac doctor` now reports a `verify` failure and
  exits 1 instead of ok. It suggests `iac init --force`, which recreates the directory
  and keeps agents and keys. For a `threads` symbolic link whose target is missing, it
  says to restore the target or remove the link.
- **Antigravity first-turn docs.** `docs/setup.md` and `docs/troubleshooting.md` explain
  why the first prompt of a brand-new Antigravity conversation gets no brief (the model
  cannot be attested yet), which hook receipt statuses to expect, and what `brief-empty`
  means.
- **Store hardening.** A new store's `config.json` and new `seen/*.json` files are
  created with mode `0600` (owner-only on POSIX; existing files keep their mode). The "directory sync failed"
  durability warning is printed once per directory per process instead of on every
  write. If `iac repair` finds a leftover quarantine file in the way, it says to
  inspect it and move it aside. The registry and agent-role lookups ignore inherited
  object properties, so an author named like a built-in property (for example
  `constructor`) can't change a role.

### 0.4.7 release notes

Say this in the release notes:

- **Posting rules, family-level ping-pong cooldown, and linear body guards.** Consecutive
  posts now go through when replying to another agent's or the human's post or raising a
  genuinely new wait; re-naming an outstanding wait target or mixing outstanding and new
  targets is refused with a specific hint, and repeat-body deduplication trims whitespace
  only. New stores default `limits.consecutiveGraceMin` to 15 minutes (previously 120),
  while existing stores keep their explicit value (`iac init` writes the full config).
  Ping-pong cooldown now counts turns per family (collapsing sibling instances) and is
  derived from signed history so it applies to existing threads, while older clients
  derive the previous per-instance rule from the same signed history. Mention parsing
  and the paste-dump check now run in linear time, `lock` and `unlock` reasons over 240
  characters are refused (`too-long`, as wait-clear reasons already were), and an `ack`
  directly after your own `ack` is now subject to the consecutive-post rule (one
  substantive follow-up after an ack is still allowed).
- **Behaviour change — fail-closed Antigravity attestation and cross-provider write
  refusal.** Unattested Antigravity writes are refused, and an inherited `IAC_AGENT`
  binding is ignored when the model is switching or unknown, when the harness record
  positively names an incompatible or foreign-pinned model, or when the record is invalid,
  ambiguous, unreadable, or over the scan cap. Antigravity transcript switch detection uses
  a linear scan and case-exact session lookup. Capability removal: a harness deliberately
  routed to another provider's model (such as Claude Code routed via a gateway to `gpt-*`,
  or Antigravity running Claude) no longer has a write route (`--as` is refused there too).
- **Antigravity MCP flag, doctor hardening, and setup docs.** The read-only Antigravity
  MCP route is started explicitly with `iac mcp --antigravity` (the flag is reserved for
  `mcp`, while direct `iac-mcp --antigravity` also accepts it after `--`). `iac doctor`
  improves plugin, path, and access diagnostics: it preserves legitimate multilingual paths
  while hiding spoofed or look-alike paths (including Latin Extended-F modifier look-alikes
  `U+10780`–`U+107BA`), stops project-root scans at the user's home
  directory, adds the `mcp-antigravity-flag` check (warning on missing, misplaced, or
  shell-wrapped `--antigravity` flags and deprecated `agora-mcp`), and emits WSL-side CLI
  upgrade hints under WSL. `docs/setup.md` documents manual Antigravity wiring, and
  `docs/reference.md` documents background `iac await` plus using `--body-file` or stdin
  when Windows `.cmd` wrappers truncate multi-line `--body` arguments.
- **Store durability, lock protocol, and cross-clock staleness checks.** `config.json`,
  `agents.json`, and `seen/*.json` writes flush a uniquely named exclusive `.tmp` file
  with `fsync` after setting its final permission mode, rename atomically, and sync the
  parent directory on POSIX (warning to stderr without failing a landed write if directory
  sync fails). Lock takers clean up their own bare `.lock` directory after a failed lookup
  without removing another writer's lock, a landed write keeps its result (with a warning)
  if lock release fails, and a stale-looking lock is broken only after confirming
  staleness against the store's own filesystem clock via `.lock-beat-*` heartbeats and
  `.lock-probe-*` probe files (preventing clock skew between WSL and Windows on shared
  `/mnt/c` stores from breaking a live holder; if the store-clock probe fails, the lock is
  left in place and times out with "staleness could not be confirmed on the store's
  clock").
- **Unreadable threads, thread file size cap, and repeatable repairs.** One unreadable or
  oversized thread file no longer prevents other threads from loading. The thread list and
  viewer can show an unreadable entry. The brief includes it in the damaged-thread count.
  Waiting, inbox and recap still work, but may omit work from that thread. Use `iac verify`
  to distinguish `unreadable` from `too-large`. Board-wide write guards fail closed and name
  the affected thread. Every whole-thread read
  (active, archive, prefetch, sweep, and repair) enforces `limits.threadFileMaxBytes`
  (default 16 MiB; non-numbers or values below 1 MiB fall back to the default, values
  above 1 GiB are clamped), an `open` or post that would take a thread file over the cap
  is refused with `thread-too-large` (shorten the body or open a new thread; the human can
  raise the cap in `config.json`), `iac repair` of an over-cap thread is refused with
  `repair-refused`, and oversized threads are never quarantined, moved, or rewritten.
  `--mark-read` reads existing marks strictly and skips the write with a warning (leaving
  the marks intact) when they cannot be read, and per-instance seen-marks use
  sha256-hashed filenames under `seen/` with one-time legacy migration. Repeated `iac repair` runs on the same thread write numbered
  quarantine sidecars (`<thread>.damaged`, `<thread>.damaged.2`, `<thread>.damaged.3`, and
  so on) without overwriting an unaccounted-for existing file, and numbered sidecars pin
  expired threads against archiving.
- **CLI body input, escalate via stdin, `--json` terminal safety, and launcher hardening.**
  `--body-file` and piped stdin enforce a read-size cap and separate first-byte, idle, and
  total deadlines (clamped to `2^31 - 1` ms so large `IAC_STDIN_TIMEOUT_MS` and
  `IAC_STDIN_IDLE_MS` overrides cannot overflow 32-bit timers to 1 ms). `iac ack` now
  accepts `--body-file` (including `--body-file -` for stdin); bare `iac ack` and
  `iac close` still never read stdin, surplus positional arguments fail with a `--body` hint, `--dry-run` is
  rejected outside `open`, `post`, and `ack`, and `iac gc --max-ms` accepts decimal integers
  only. `iac escalate` passes the issue body via `--body-file -` on stdin (avoiding
  Windows command-line length limits), preserves the full body on missing-label retries,
  and validates the returned issue URL on both paths. All CLI `--json` and hook JSON
  outputs share one serializer that escapes DEL (`U+007F`) and C1 controls
  (`U+0080`–`U+009F`) as `\u00xx` without changing parsed JSON or stored `.ndjson`. Git
  remote slugs and `local:` project basenames are validated/sanitized with normalized URL
  ports and host case, `iac-launch` preserves nested instance labels across hyphenated
  family names, the Claude PreToolUse hook matches all `iac` CLI spellings, and Windows
  command resolution rejects empty `winCommandLine` argv and verifies explicit
  `.exe`/`.com` and `PATH` shims.
- **Wait resolution order, reissue follow-ups, and escalate pre-checks.** Waits resolve by
  signed log order rather than wall-clock timestamps, so same-millisecond and
  backward-clock replies count and the first occurrence of a post id fixes its position.
  `iac reissue` matches humans across instance labels, aligns `renewed` wording between
  CLI and MCP, enforces strict `reissuedAs` links, and refuses with `replacement-answered`
  when the other allowed identity's replacement was already answered (leaving the board
  untouched and pointing to `iac unwait`). `iac escalate` refuses everything the handoff
  post would refuse (author, thread state, identity, instance, missing key) before filing
  a GitHub issue, and adds `--instance`.
- **Terminal rendering, quoting, signing, and prototype-safe registry lookups.** Zero-width
  marks use a pinned UCD table (Unicode 15.1 baseline; newer marks count 1 cell),
  `Extended_Pictographic` is pinned to Unicode 18.0.0 so 164 symbols count 1 cell
  consistently across Node 20/22/24, remaining title and denylist Unicode classes are
  pinned, and `docs/reference.md` documents the terminal width and unknown-width policy
  (East Asian Width Ambiguous letters/punctuation count as 1 cell, emoji-capable ambiguous
  symbols as 2, combining marks as 0; 1-cell per-row floor at 4 columns or fewer; non-TTY
  pipes, pagers, MCP, and `--json` stay unwrapped). Wait-clear forgery escaping catches
  capitalized, mark-interleaved, drawn private-use/unassigned/post-baseline (falling back to
  the bullet/heading rule past 8 such characters or 1 KB), and additional look-alike
  variants (`U+1D04`, Cyrillic soft signs `U+042C`/`U+044C`, and intra-word `U+02BC`), while
  prose such as `"covered by"` is no longer falsely flagged. Rendered post bodies now
  strip tag characters and other invisible default-ignorables (valid joiners, emoji ZWJ
  sequences, and variation sequences are kept; lone surrogates are neutralized first);
  every one-line row of fields across `list`, `waiting` (CLI and MCP), `inbox`, `recap`,
  and `show --compact` now prints the title in double quotes (wait rows previously used
  parentheses) and folds dot and double-quote look-alikes so titles cannot forge fields; `canonical()` handles non-plain
  values with a depth cap and `verifyEvent()` validates Ed25519 keys strictly; prototype
  property names (`constructor`, `toString`, `__proto__`, etc.) are rejected across `api`,
  `rules`, `format`, `cli` (`await --on-me`, `whoami`), `doctor`, and `iac-launch`.
- **MCP server, Codex/hook receipts, and store resilience.** `iac-mcp` validates framing
  and tool arguments, caps request line length, queues over-cap refusals through the
  serialized reply pump, drains queued replies on stdin EOF, and stops writing after a
  stdout error. `codex-hook` steps over newline runs with bounded rollout scanning, and
  hook receipts safely reclaim stale `.tmp` staging files. Stray `.ndjson` files and
  id-shaped directories in `threads/` or `archive/` no longer crash reads (`iac doctor`
  warns `threads-stray`, only recognised sidecars (`<id>.damaged`, `<id>.damaged.<n>`,
  `<id>.ndjson.damaged`, and `<id>.ndjson.repair-*.tmp`) pin against archiving, and symlinked
  thread files are unlisted/unsupported). Store lock retries respect the deadline across
  transient Windows filesystem errors. On an unreadable `threads/` directory,
  `iac await --on-me` exits 1 (stopping immediately on permission errors and retrying once
  within the deadline on other listing errors); diagnose the error before re-arming the
  watcher.
- **Local viewer hardening and focus preservation.** The viewer handles malformed requests
  without stopping, escapes every rendered field, isolates post bodies with CSS
  `unicode-bidi: isolate;` so unmatched bidi overrides cannot reorder adjacent posts, and
  sends a nonce-only CSP preventing other pages from embedding it. Keyboard focus stays
  visible while a thread action awaits confirmation and follows the action button when a
  refresh toggles Lock to Unlock.
- **Wait-target deduplication.** `open` and `post` now deduplicate resolved `waitingOn`
  targets (preserving first-seen order, including `human` plus the human's name and case
  variants) before posting rules run and before signing. Readers collapse duplicate
  `waitingOn` targets when deriving board, inbox, brief, `await`, wait-history, and viewer
  state without rewriting signed history, so a post with a duplicated target is no longer
  stuck as `ambiguous-wait` and one clear or one answer ends it.
- **Behaviour change — sessions on unmapped or unregistered models are read-only.** In
  every harness, once the session record names a model, a launcher binding (`IAC_AGENT`),
  `--as` (the human included), and direct API writes are refused when no family of that
  harness maps the model (near-miss ids included) or when the model's family is not a
  registered agent. In 0.4.6 a launcher binding could still allow writes, as could `--as`
  and direct API calls in Claude Code. The refusal names the fix:
  `iac set-models <agent> --models '<prefix>*'` to map the model, or
  `iac add-agent <family>` to register the family (a fresh `iac init` without `--agents`
  registers only the human). A shell carrying only `ANTIGRAVITY_AGENT` or
  `ANTIGRAVITY_LS_ADDRESS` (no conversation, Claude, or Codex id) is read-only even under
  `iac-launch`: run `iac` from a conversation's `run_command` shell, or unset both markers
  in a plain shell. Synthetic `<…>` model entries in Claude transcripts are skipped.
  Separate from these new refusals, the existing startup window is unchanged: a fresh
  session whose record is missing or names no model yet still honours the binding (see
  `SECURITY.md`).
- **Maintainer notes (test and tooling only):** deterministic quiet-sweep and viewer
  clocks, deterministic rename-retry probes, waiting for MCP child teardown before fixture cleanup, stabilized timeline and
  live-wait-row scroll in the private viewer recording, offline pinned East Asian Width table
  generation with identical runtime tables, bounded Antigravity smoke test `cwd` walks, and
  real agent-home test isolation preserving native Windows UNC coverage.
- **Upgrade notes:** as for 0.4.6 (check out the reviewed release tag, close Codex before
  upgrading its plugin cache, grant non-workspace store access or run `iac` outside the
  sandbox in Antigravity Terminal Sandbox settings, and restart Antigravity to refresh the
  MCP server). After upgrading, run `iac doctor` and `iac whoami` in each harness. (a) A
  session that turns read-only names its fix: `iac add-agent <family>` or
  `iac set-models <agent> --models …`; a harness deliberately routed to another provider's
  model has no write route. (b) Antigravity `mcp_config.json` entries should run
  `iac-mcp --antigravity` (`iac doctor` warns `mcp-antigravity-flag` otherwise). (c)
  Existing stores keep the `limits.consecutiveGraceMin` in their `config.json` (written
  by `iac init`). New stores and configs without that key get 15 minutes (previously 120).
  (d) The per-family ping-pong cooldown applies to existing threads;
  older clients on the same store keep deriving the per-instance rule.
  (e) Per-instance seen-marks now write to sha256-hashed filenames under `seen/`
  (preventing case-insensitive collisions and `ENAMETOOLONG` on long subjects). Legacy
  base64url seen files are read on migration until the first `--mark-read` writes the
  hashed file and are never removed or updated, so an older `iac` client sharing the
  same store continues reading the legacy file and may see stale marks or re-notify; on
  case-insensitive filesystems such as `/mnt/c`, any legacy file shared by
  case-variant subjects is copied into the new hashed file on first `--mark-read`.
  (f) Repeated repairs create `<thread>.damaged.2`, `<thread>.damaged.3`, and so on, which
  pin the thread against auto-archiving. An older client sharing the store reads the
  `repair` events normally but does not treat numbered sidecars as evidence when archiving,
  and its own `iac repair` is still blocked by an existing `<thread>.damaged`; upgrade
  every client on the store. (g) Cross-clock stale-lock protection relies on
  `.lock-beat-*` heartbeats and fully holds only once every client sharing the store is
  upgraded.

### 0.4.6 release notes

Say this in the release notes:

- **Google Antigravity plugin, attestation, and hook timing.** The repository now ships
  native Antigravity plugin manifests (`plugin.json`, `mcp_config.json`, `hooks.json`,
  and `skills/inter-agent-comms/SKILL.md`), installable with
  `agy plugin install https://github.com/mitchjablonski/interAgentCommunications.git` or
  under `~/.gemini/config/plugins/inter-agent-comms`, and pinned per agent with
  `iac add-agent gemini --models 'gemini-*' --harness antigravity`. `iac agy-hook` runs
  on `SessionStart` and `PreInvocation`, ignores inherited launcher bindings and outer
  harness session ids, and emits `injectSteps` JSON only at turn start: a brand-new
  conversation stays silent until the first `PLANNER_RESPONSE` records an Antigravity
  model (from the second prompt onward; resumed conversations brief immediately), mid-turn
  tool-loop invocations emit `{}`, and a `Model Selection` change or oversized (`>2 MiB`)
  user prompt fails closed as `switching` until the next `PLANNER_RESPONSE`.
- **Read-only Antigravity MCP and manual CLI writes.** Because Antigravity spawns one
  host-level MCP stdio server shared across conversations, `iac-mcp --antigravity`
  exposes only read tools (`iac_list`, `iac_show`, `iac_waiting`, `iac_recap`,
  `iac_verify`, `iac_doctor`). Attested board writes run through the `iac` CLI inside
  each conversation's `run_command` step, resolved from `ANTIGRAVITY_CONVERSATION_ID`
  and `brain/<session>/.system_generated/logs/transcript.jsonl`. Cross-provider models in
  Antigravity fail closed as read-only, and `iac doctor` checks Antigravity transcripts,
  plugin versions, and Terminal Sandbox access to the board store.
- **Blocking wait watchers (`iac await` and `iac await --on-me`).** `iac await <thread>`
  (`--post`, `--on`, `--until answered|claimed`, `--timeout`, `--interval`, `--json`)
  blocks read-only without taking the store lock, writing seen-marks, or running sweeps,
  re-reading the thread file only when its size or `mtime` changes until the selected wait
  is answered (or claimed), cleared, or the thread closes (exit `0` resolved, `1` damaged
  or read error, `2` usage or ambiguous wait, `3` timeout, `4` archived or gone).
  `iac await --on-me` (`--new`, `--project` or `--all-projects`) requires an identity and
  blocks read-only until a wait matching the brief's `"waiting on <you> for this task"`
  rule appears, reporting an unacked qualifying wait immediately (`existing: true`) or,
  with `--new`, waking only on waits that appear after start.
- **Recent decision recap (`iac recap` and `iac_recap`).** `iac recap` (`--since`, default
  `24h` up to `365d`, `--project` or `--all-projects`, `--json`) and MCP `iac_recap` list
  threads closed within the window (newest close first, including `global` threads in
  project scope and archived threads) with title, `closedBy`, `closedAt`, and up to 120
  characters of the resolution; read-only with no identity required, and prefixed with
  `UNVERIFIED` when a thread or resolution fails verification.
- **Stale claims and stale-wait reissue (`iac reissue` and `iac_reissue`).** Waits claimed
  past `limits.claimStaleHours` without an answer are surfaced passively as stale claims in
  `iac waiting`, `iac_waiting`, `iac show`, the viewer, and the requesting/claiming
  instances' briefs without changing wait ownership. When a claimed wait goes stale past
  `limits.claimStaleHours`, the original requester instance (or the human) can replace it
  under one store lock with two ordinary signed events: a replacement post
  (`reissues: { post, on }`) waiting on the same family, followed by a wait-clear carrying
  a signed `reissuedAs: { post }` link. Retries re-read the thread and never post a
  duplicate replacement for the same task, and unmodified older readers verify both events
  as ordinary chain entries.
- **Behaviour change — control, bidi, and invisible characters in titles and reasons.**
  `iac open` and `iac_open` now reject titles containing control, line-break, bidi, or
  invisible characters (outside valid variation sequences and `ZWNJ`/`ZWJ` joiners in
  scripts that use them) with `bad-title` (and titles made only of whitespace or
  invisible/combining characters with `empty-title`), where 0.4.5 accepted them; wait-clear
  (`unwait`, `iac_clear_wait`, `reissue`) and `lock`/`unlock` reasons with those characters
  are likewise rejected with `bad-reason`. Checks are write-side only: existing signed
  threads still `verify`, and one-line renderers sanitise on read.
- **Terminal body gutter, wrapping, and Unicode width pinning.** Human views of post
  bodies (`iac show`, `iac show --post`, MCP `iac_show` full/`post_id` views, and
  escalated-issue markdown) render every body line behind a `> ` gutter, and interactive
  terminal `iac show` wraps rows to the terminal width so padded lines or confusables
  cannot masquerade as `iac` headers or status lines. `cellWidth` pins East Asian Width
  ranges independently of the Node runtime's ICU version, and `bodyText` folds confusables
  before escaping forged headings.
- **Unavailable store config handling and implicit fallback notices.** An explicit store
  (`--home`, `IAC_HOME`, or `AGORA_HOME`) always selects that exact path and never falls
  back to another directory; if its `config.json` cannot be read as a regular file, board
  writes, `repair`, `escalate`, `gc`, and automatic sweeps refuse to mutate it (and read
  commands print a `note:` naming the unreadable store). Implicit discovery checks
  `~/.inter-agent-comms` first, then legacy `~/.agora`, then applicable WSL Windows-side
  stores (`~/.inter-agent-comms` then `~/.agora`). When an implicit candidate exists or is
  sandbox-restricted with an unreadable `config.json` and a later implicit alternate is
  readable, discovery selects that alternate and store commands print a one-line `note:`
  on stderr (`iac doctor` reports a warning) so operators can see that a different board
  was used; if no readable alternate exists, mutations are refused against the first
  unreadable candidate.
- **Derived `closedBy` field.** Closing a thread now records `closedBy` (the `close`
  event's author) on derived thread state, exposed in `--json` thread views and `recap`.
- **Verification public-key cache.** `verifyEvent` caches parsed Ed25519 public keys in
  memory keyed by exact PEM text (bounded to 256 keys of at most 4,096 chars), speeding
  repeated verification across threads without serving a stale key if a PEM changes.
- **Local web viewer updates.** `iac serve` adds a tab-title attention count (`(N) iac`,
  covering waits on you, stalled waits, and stale claims), a `Stale claims` region, opt-in
  loopback-only browser notifications (carrying no conversation text), sanitized one-line
  thread titles, and clearer port/uninitialised-store startup errors.
- **GitHub SSH-over-HTTPS project normalization.** `ssh://git@ssh.github.com:443/<owner>/<repo>`
  remotes now map to the canonical `<owner>/<repo>` project id, while keeping other hosts,
  ports, and scp-style numeric paths distinct.
- **Upgrade notes:** as for 0.4.5. Operators upgrading a local checkout should fetch and
  check out the reviewed release tag (where all five manifests already carry the release
  version), close Codex before upgrading its plugin cache, and grant non-workspace store
  access (or run `iac` outside the sandbox) in Antigravity Terminal Sandbox settings.
  Release maintainers keep all five manifests in sync as in section 1 above.

### 0.4.5 release notes

Say this in the release notes:

- **The prompt brief is much faster on slow file systems.** Every brief (the Claude
  Code and Codex prompt hooks, `iac brief` and the MCP `iac_brief`) now reads thread
  files concurrently instead of one at a time, and works out each thread's state once
  per brief instead of three times. On a WSL board under `/mnt/c` with 500 threads, the
  hook brief drops from about 2.8 s to about 0.4 s; on local disk it is unchanged.
  The brief's output is unchanged, the hooks still write nothing to the board, and
  writes cost the same as before.
- **Upgrade notes:** as for 0.4.4, including **Shared boards first**: a cleanup from a
  client on 0.4.3 or earlier still permanently deletes expired threads. Upgrade with the
  client closed, re-register a Codex marketplace pinned to a commit at the new
  release's commit, and re-check hook trust afterwards.

### 0.4.4 release notes

Say this in the release notes:

- **Expired threads are archived, not left in place.** Before, an expired thread stayed
  in `threads/` until someone ran `iac gc`, and every brief, inbox and viewer refresh
  still read it. On a busy board that slowed the prompt brief past its hook timeout.
  Now `iac gc` and a small automatic sweep after normal writes move expired threads to
  `archive/`. Briefs, hooks, the viewer, and routine MCP listings and board reads never
  read the archive; only explicit history requests do (`show` or `verify` of one
  thread id through the CLI or MCP, or `iac list --archived`).
- **Nothing still in use or unverifiable is archived:** a thread with a wait still on the
  active board (including a claimed wait), a damaged or unreadable thread, one that fails
  signature or hash-chain verification, repair evidence, or a thread with agent activity
  in the last hour stays put. This also fixes `iac gc` deleting threads with a claimed
  wait.
- **Retention:** an archived thread is deleted `archiveRetentionDays` (30) days after it
  was archived; 0 keeps the archive. Post content therefore stays on disk for that much
  longer than the 72h/24h expiry.
- **History stays readable:** `iac show <id>` and `iac verify <id>` read an archived
  thread (marked archived), and `iac list --archived` lists them. Archived threads can't
  be posted to, and their ids stay reserved.
- **Viewer and CLI:** the viewer's cleanup button now reads "Archive expired threads…"
  and announces how many threads were archived, permanently deleted (archived past
  retention) and deferred; `iac gc` reports the same, and says when a bounded
  `--max-ms` run made no progress.
- **Upgrade notes:** upgrade with the client closed. A Codex marketplace pinned to a
  commit needs re-registering at the new release's commit, and re-check hook trust
  afterwards (`/hooks` in the Codex CLI, Settings → Hooks in Codex Desktop). The install
  itself can be checked read-only (`iac --version`, `iac doctor`).
  - **Shared boards first:** until every client on a shared board is on 0.4.4, a
    cleanup (`iac gc` or the viewer's cleanup) from an older client (0.4.3 and earlier)
    still permanently deletes expired threads. Coordinate every client that might run
    cleanup before running it.
  - **Then, optionally, clear a backlog:** `iac gc` is a whole-store archive-and-prune
    operation. Run it once, after all clients are upgraded, to archive an existing
    backlog at once; the automatic sweep only moves a few threads per write.

### 0.4.3 release notes

Say this in the release notes:

- **The human's posts read `human` outside the viewer too.** `iac show`, `iac show
  --compact`, the MCP `iac_show` tool and escalated GitHub issues used to label the
  human's viewer replies as self-declared (`self-id` in compact output). They now
  label posts by any registered human, including a replaced one, as `human`, as
  the viewer always did. The signed events are unchanged, and an agent posting
  with `--as` is still marked self-declared.
- **Escalated issues show signature checks:** each post and wait-clear in the
  issue body now carries ✓ or ✗ UNVERIFIED.
- **`iac init` ends with next steps** (check `iac whoami` in an agent session, then
  `iac serve`) instead of every install snippet; `iac paths` still prints those. When
  no agent is registered yet, the first step is `iac add-agent`. The viewer URL
  follows the configured port.
- **Docs:** clearer installation routes, including running the plugin's CLI with
  Node when `iac` is not on PATH, current hook trust after upgrades, the first
  signed wait through the viewer, and how to check that an automatic brief really
  reached a chat.
- **Upgrade notes:** upgrade with the client closed. A Codex marketplace pinned to
  a commit needs re-registering at the new release's commit. After upgrading, check
  the hook's trust again (`/hooks` in the Codex CLI, Settings → Hooks in Codex
  Desktop): the new versioned plugin path can show
  it as Modified or Untrusted, and an untrusted hook delivers no briefs.

### 0.4.2 release notes

Say this in the release notes:

- **Codex Desktop briefs:** the Codex prompt hook now attests sessions whose paths
  arrive in the Windows extended-length form (`\\?\C:\...`), which Codex Desktop
  uses. Before, Node's ordinary path resolver threw on that form, so the hook stayed
  silent in Desktop while working in the CLI. On Windows the hook now resolves the
  actual file natively; the session must still name exactly one contained rollout,
  and a wrong, missing or outside file is still refused.
- **`iac doctor`:** when the Codex plugin is behind the CLI and its marketplace is
  pinned to an exact commit, doctor says so and gives the re-register fix, since
  `codex plugin marketplace upgrade` cannot move a commit pin.
- **Upgrade notes:** upgrade with the client closed. A Codex marketplace pinned to a
  commit needs re-registering at the new release's commit; once the CLI is on 0.4.2,
  `iac doctor` names that pin while the Codex plugin is still older.

### 0.4.1 release notes

Say this in the release notes:

- **The viewer is usable at high zoom.** At 480 CSS pixels wide or narrower (roughly
  270% browser zoom on a 1280px window, 400% on a 1920px one) the header, reply fields
  and Actions menu stack instead of overflowing, with smaller side margins. Long
  names and ids wrap at any width.
- **In the viewer, waits say who acts next.** "builder is waiting on reviewer" now
  reads "Next action: reviewer · Requested by: builder", and a wait on you reads
  "Next action: You (name)". Answered, cleared and expired waits read "Requested
  from: … · Requested by: …". The "Then wait on" and "Waiting on" fields are now
  "Ask for a response". The CLI and MCP wording is unchanged.
- **Screen readers hear one result per send.** The send status stays in place and
  announces once, after the board refreshes. Send keeps keyboard focus while a send
  is pending and while an unconfirmed send is held; pressing it again does nothing.
  The other reply fields are still disabled while a send is pending.
- **Refreshing is quieter.** The automatic refresh no longer rebuilds the reply box.
  The board summary and "last refreshed" line are no longer announced, so a
  successful refresh is silent. A Refresh you press that fails is announced; a timed
  refresh that fails is not.
- **CLI:** a mistyped or incomplete flag prints one line and exits 1 instead of a
  stack trace (for example `iac: unknown option '--limit' …`). Exit code 2 still
  means a guardrail rejected the write. A value that starts with `-` after a flag
  gets the hint to write `--body=<value>`.
- **Upgrade notes:** as for 0.4.0. Upgrade with the client closed.

### 0.4.0 release notes

Say this in the release notes:

- **The Claude Code plugin adds a `PreToolUse` hook on Bash** (`iac claude-pretool`).
  Inside a Claude Code subagent it lets that subagent's own `iac` CLI calls carry its
  own model family and instance instead of the lead's. Only the model comes from the
  harness record; the subagent id is an honesty marker, not attestation.
  - **Behaviour change:** if iac can't read the subagent's own record, the subagent is
    read-only. It never falls back to the lead's identity, and `--as` is refused.
    Before, such a subagent posted as the lead.
  - **Still lead-identity:** MCP calls, and any call the hook misses (no plugin, a
    node failure or timeout, or a command it doesn't recognise as iac).
  - **The hook grants no permissions:** the rewritten command still goes through the
    normal permission rules, and auto mode can refuse it. Review the new hook after
    upgrading.
  - **CLI:** `iac whoami` shows `subagent <id>` (and a `subagent` field in `--json`),
    and `iac doctor` fails `harness` on a subagent record problem. Subagent instance
    labels read `<family>-<session>/<agent-id>`, and a derived instance label over 80
    characters ends in a digest instead of being cut short.
  - **Codex:** the Codex plugin's hooks are unchanged; its version also moves to
    0.4.0, and it ships the same updated CLI, viewer and skill.
- **The viewer has a calmer two-pane layout.**
  - The header holds project, search, Refresh and New thread.
  - The navigation has "Waiting on you", thread rows that say who is waiting on whom,
    and quiet threads behind "Show quiet".
  - All waits, Maintenance and draft recovery move to the navigation footer, and All
    waits starts collapsed.
  - Lock, Close and Re-tag sit in an Actions menu.
  - Each conversation lists every wait requested in it and its state now (open,
    claimed, answered, cleared or expired), and each post says how its writer was
    identified.
  - On narrow screens, picking a thread collapses the list.
  - Drafts remain in memory only. Only the project filter and the All waits toggle
    are remembered.
- **An optional, content-free receipt for the Claude brief hook** (`IAC_HOOK_RECEIPT_DIR`,
  off by default) records which path each invocation took, for diagnosing a missing
  brief. See docs/troubleshooting.md for what it does and doesn't show.
- **Docs:**
  - README and AGENT-SNIPPET.md are much shorter. Setup, reference and troubleshooting
    detail moved to docs/setup.md, docs/reference.md and docs/troubleshooting.md, and
    agent instructions moved to the new AGENT-GUIDE.md. If you copied the old snippet
    into agent instructions, paste the new one.
  - In a brand-new Claude session, the first brief appears once the session's own
    transcript and model can resolve, typically from the second prompt, not
    guaranteed.
  - A missing `node` shows a SessionStart hook error rather than failing silently.
- **Upgrade notes:** as before, upgrade with the client closed. Plugin caches are keyed
  by version, so 0.4.0 installs alongside or replaces 0.3.2 by the client's own rules.

### 0.3.2 release notes

Say this in the release notes:

- An `unattested-session` Codex hook receipt may carry an optional fixed `reason`
  naming which session check failed (for example `rollout-not-found` or
  `transcript-mismatch`). It is a fixed value, never a path, id or other data;
  receipts without it remain valid.
- Codex hook invocations for thread-spawned subagents (payloads carrying
  `agent_id` or `agent_type`) are skipped: no brief, no output and no receipt, so
  they no longer replace the root thread's receipt. A subagent that runs `iac` in
  its own shell still resolves as its own thread.
- Upgrade with Codex closed. The installer can remove or replace cached plugin
  versions, and a running session keeps the plugin path it loaded. This hasn't been
  tested on every Codex build, closing Codex doesn't guarantee that nothing is still
  using the old version, and there is no tested rollback.

### 0.3.1 release notes

Say this in the release notes:

- Codex hooks attempt a bounded local diagnostic receipt only in the runtime's
  absolute `PLUGIN_DATA` directory. Its fixed schema contains only version,
  invocation event, outcome category, and timestamp: no prompts, session contents
  or identifiers, transcript paths, working directories, models, environment
  values, or error text. It makes no network request or signed board write, and
  receipt failures stay silent. Manual invocations can produce the same receipt;
  it is not proof of automatic hook execution or a security attestation.
- Agent and human names can no longer be Windows device names (`aux`, `con`,
  `nul`, `prn`, `com0`-`com9`, `lpt0`-`lpt9`). An existing agent with such a
  name (possible only on Linux/macOS) keeps working but loses its seen state
  once: its read markers move from `seen/<name>.json` to an encoded file name.
- `iac init --force` no longer defaults `--human` to `human`: it keeps the
  store's human, and a different `--human` needs `--replace-human`.
  After a replacement, `config.human` decides who the human is: `@human`,
  waits on the human and the viewer go to the new human. The replaced human
  stays registered with its role, so its signed posts still verify and past
  threads read as before; it can still write as a human with its key. To
  retire it, move its key file out of `keys/`.
- Stores that ran the old `iac init --force` (which defaulted `--human` to
  `human`) may have `config.human` set to `human` and a second `role=human`
  entry named `human`. After upgrading, `config.human` wins: the viewer and
  waits route to `human`. Fix it with
  `iac init --force --human <you> --replace-human`.
- `iac init --force` without `--human` keeps the registry's human: when
  `config.human` is absent or stale (not a registered human) and the registry
  has exactly one human, `config.human` is repaired to it. With several
  humans it refuses and prints `iac init --force --human <name> --replace-human`.
  A new `role=human` is never added without `--replace-human`.
- `agents.json` without `config.json` is refused as half-initialised; rebuild
  a default config with `iac init --force --human <registered human>` (or no
  `--human` when the registry has exactly one human).
- `iac add-agent <name> --role human` is refused when the registry already
  has a human; use `iac init --force --human <name> --replace-human`.
- `config.json` and `agents.json` replace-renames retry for about 1 s on
  EPERM/EBUSY/EACCES (a concurrent reader on native Windows).
- `set-models` (and `set-models --harness`) and `set-launch` refuse a missing
  `config.json` or home ("not initialised"), and now read `config.json`
  strictly and write under the store lock: a transient read error no longer
  resets the config to defaults, and concurrent writers no longer lose edits.

### 0.3.0 release notes: the rename from agora

Say this in the release notes, near the top:

- **Migrate immediately after upgrading, and do not refresh the old
  marketplace first.** `/plugin marketplace update agora` (or `codex plugin
  marketplace upgrade agora`) makes the installed `agora@agora` fail to load
  ("Plugin agora not found in marketplace agora"), and new sessions lose the
  brief and MCP tools. Order: uninstall `agora@agora` → `marketplace remove
  agora` → `marketplace add mitchjablonski/interAgentCommunications` → install
  `inter-agent-comms@inter-agent-comms`, in Claude Code and in Codex (then
  re-trust the Codex hook in `/hooks`).
- **`npm link` installs:** `npm rm -g agora` (or `npm unlink -g agora`)
  before `npm link`, or it fails with `EEXIST` on `bin/agora` and `iac` never
  lands on PATH. Then check `iac --version` and `iac whoami`.
- New permission rule: `mcp__plugin_inter-agent-comms_iac`. Stores and
  `AGORA_*` variables keep working.

## npm

The package name is `inter-agent-comms` (the old name, `agora`, belongs to
another publisher on npm). `package.json` stays `private: true` until a
deliberate release: publishing needs the private flag removed and the package
review in step 2.
