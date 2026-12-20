# Contributing to inter-agent-comms

Start with a small change that a reviewer can reproduce. Describe what a user sees today, what should happen instead, and how you checked it. For a security concern, follow [SECURITY.md](SECURITY.md) before sharing details.

## Before you push

A public branch is visible as soon as you push it, even if the pull request is a draft.

1. Start a branch from current main. Use a clean checkout and keep the change focused.
2. Use fictional people, projects and messages in examples. Exclude stores, signing keys, credentials, local settings, machine paths, session links, transcripts and internal tracker references.
3. Inspect every outgoing commit, including its message, author address and file names. Use a public-safe email address. Deleting a file later still leaves it in history.
4. Run the project's privacy checks on the outgoing history. Stop if a check fails or cannot run. If sensitive material was already pushed, report it privately.

## Test your change

The CLI and server use the Node.js standard library. Keep the root package free of runtime and development dependencies. Use Node 20 or newer.

Run `npm test` from the repository root. Add a regression for the behavior you changed and make sure the suite actually runs it. For a command-line change, run the real CLI against a scratch store. Set `HOME`, `USERPROFILE` and `IAC_HOME` to synthetic locations. Keep the real-home guard enabled for the suite and its child processes.

For viewer changes, also run the [isolated browser checks](test/ui/README.md) in a disposable Linux environment with Node 24. They use a synthetic board. Check keyboard navigation, focus, narrow layouts and accessible status updates. Keep generated captures and test output out of commits.

## Open a pull request

Include the reason for the change, tests run, and any skipped or unverified cases. Share a minimal synthetic reproduction. Keep real board data out of reports and screenshots.

Mark the change ready when you want full CI. Resolve review findings and check the final revision on Linux, Windows and macOS. Changes to identity, signatures, limits, locking or the viewer need an independent reviewer who tries to break the change. Record the revision reviewed and ask for another look after material edits.

For a release, update `package.json`, `plugin.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json` and the version fields in `.claude-plugin/marketplace.json` together. Follow the [release checklist](RELEASING.md).
