# Synthetic viewer harness

The viewer checks use a synthetic board and the real loopback server. The root package keeps zero runtime dependencies. Run the browser checks separately on Linux with Node 24 from the repository root.

    cd test/ui
    npm ci --ignore-scripts --no-audit --no-fund
    npx --no-install playwright install --with-deps --only-shell chromium
    npm test

The browser and system dependency installation requires a suitable disposable runner. Use the committed lockfile. Keep the standalone package marked `private: true`. Never point these tests at an existing store.

## Continuous integration

The viewer job checks the exact pull request head and runs again on main. It uses one worker, no retries and a 15-minute job timeout. For the synthetic recording, dispatch CI on main and enter the full current commit ID in viewer_demo_sha. The workflow checks the ID and runs `npm run demo` after the browser checks. Captures stay on the runner and expire with it. No artifact upload step runs.

## Fixture and coverage

`seed.mjs` creates a new temporary store with fresh keys, fictional human `alex`, agents `builder` and `reviewer`, and projects `example/widget-demo` and `example/other`. It uses explicit self identities and a whitelist environment. The clock starts fifteen days and two minutes in the past; old activity is honestly signed and idle. Checks advance the fixture clock; preview switches to wall time after seeding.

`Store.privateKey` reads global `process.env`; the harness deletes only named `IAC_KEY` and `AGORA_KEY` bindings without reading their values. Keep them empty in the workflow too. Backend guards remain enabled. No installed clients, profiles, production keys, copied identities, credentials or guard bypass are required. Declared browser transport/state mutations isolate error and eligibility paths; other writes use actual source API and browser nonce routes. The CLI segment is a real read-only subprocess in the isolated environment and rejects output containing its temporary-store path.

Behavior checks cover loading/error/retry; global and human waits across filters; idle; keyboard conversation/results navigation, focus and selection; canonical drafts amid unrelated activity; successful, refused and uncertain post/open/action delivery; stale snapshots and plaintext nonce recovery; closed/expired recovery; cleanup cancellation/confirmation; pending actions and accepted-read failure; persistent statuses; identity, wait and signature disclosures; stale claims; narrow layouts; and bidi isolation.

Notification checks cover separate master/agent opt-in, permission denial/pending/unavailable states, backlog suppression, persistence, deduplication, claims/answers/withdrawal, verification failures, restart, tab leadership/failover, separate boards, editing pauses, background polls, bounded clock skew, inconsistent snapshots, outgoing requests and reissued waits. `viewer.spec.mjs` registers `agent-pilot-intervals.mjs`.

The interval experiment compares disabled and enabled alerts with identical scripted acknowledgements, direct answers and unanswered requests. Browser Notification is mocked. First automatic poll and API call are separate observations even on one tick. An unanswered request at fifteen seconds is an experimental timeout only. `agent-handoff.json` contains scenario labels, aggregate counts and elapsed milliseconds only; it cannot establish OS delivery, human pickup or faster responses. No live board or analytics are involved.

Axe scans retain exact violations and incomplete findings for supported WCAG 2 A/AA, 2.1 AA and 2.2 AA tags across conversation/new/recovery states at widths 320/768/1280. Keyboard/reflow checks also exercise light/dark modes and narrower layouts. No suppression or compliance claim. Manual checks remain: screen readers and announcements/order, every control/dialog and visible focus, contrast/forced colors, actual 200–400% zoom, reading order, browser prompts, long content, captions, all error states and assistive technology compatibility. Map authoritative acceptance requirements to tests before declaring complete coverage.

## Outputs

`test/ui/curated` holds allowlisted report JSON/TXT, PNG, WebM and VTT; scratch results stay in `.scratch/results`. Never export temporary stores/keys, browser profiles, traces, entire working directories or arbitrary attachments. Inspect all outputs for account/path text before any separately approved sharing.

`check-summary.json` records completed outcomes, source/workflow SHA, run/attempt/event, screenshots and SHA-256 fingerprints for the viewer, harness files, tool lock and `.github/workflows/ci.yml`. If a required fingerprint input is missing, the check fails.

The manual demo is an 82-second storyboard with a visible synthetic watermark, captions, transcript and real read-only CLI segment. Chromium measures WebM duration and decodes first/middle/final PNGs from encoded video, separately from live screenshots. Captions use an end-anchored offset including setup and recorder-close tail. Review duration, exported frames, poster, VTT and transcript against the source/capture report before any separately approved publication. Frame-exact alignment and intended sub-0.5-second tolerance remain unverified.

## Human walkthrough preview

From the repository root, with plain Node 20 or newer and no harness dependencies:

    node test/ui/preview.mjs [port]     # default 8411

The preview prints a loopback URL and fictional identity, and binds `127.0.0.1` only. Ctrl+C or startup/listen failure stops it and removes its own temporary board. Its regression check starts a child on port 18411, parses the backend startup line and checks containment in its owned temporary root, verifies the fictional board, sends Ctrl+C and confirms cleanup. Signal behavior still needs verification on the intended runner.
