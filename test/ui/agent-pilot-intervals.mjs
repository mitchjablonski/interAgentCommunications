import fs from 'node:fs/promises';
import path from 'node:path';

// Standalone synthetic harness only. Import and register from viewer.spec.mjs.
// Notification is mocked; every request, claim and answer is a real signed
// fixture-board event. No live board, analytics, or human pickup measurement.
export function registerAgentPilotIntervals({
  test, expect, curated, ready, refreshSignals, notificationSettings,
}) {
  test('synthetic agent pilot intervals versus disabled baseline', async ({ page, board }) => {
    // One clock: board.tick mirrors the frozen Playwright clock, including the
    // initial pause. All measured intervals use this clock, never runner time.
    const start = Date.parse(board.a.ts());
    await page.clock.install({ time: start });
    await page.clock.pauseAt(start + 60_000);
    board.tick(60_000);
    await page.addInitScript(() => {
      window.agentIntervalProbe = { permissionRequests: 0, calls: [] };
      class SyntheticNotification {
        static permission = 'granted';
        static async requestPermission() {
          window.agentIntervalProbe.permissionRequests++;
          return this.permission;
        }
        constructor(_title, options) {
          window.agentIntervalProbe.calls.push({
            at: Date.now(), agent: options?.tag === 'iac-agent-request',
          });
        }
      }
      Object.defineProperty(window, 'Notification', {
        value: SyntheticNotification, configurable: true,
      });
      localStorage.setItem('iac.notifications.enabled', '1');
      localStorage.removeItem('iac.notifications.agents');
    });
    await ready(page, board);
    await notificationSettings(page);
    await expect(page.locator('#notifyEnabled')).toBeChecked();
    await expect(page.locator('#notifyAgents')).not.toBeChecked();

    const now = () => page.evaluate(() => Date.now());
    const calls = () => page.evaluate(() => window.agentIntervalProbe.calls);
    const advance = async ms => {
      board.tick(ms);
      await page.clock.fastForward(ms);
      expect(Date.parse(board.a.ts())).toBe(await now());
    };
    // Called only when advancing across exactly one four-second timer tick.
    // There is no Refresh click on the measured path.
    const automaticPoll = async ms => {
      const pending = page.waitForResponse(r =>
        r.url() === board.url + '/api/state' && r.request().method() === 'GET');
      await advance(ms);
      const response = await pending;
      expect(response.ok()).toBe(true);
      const state = await response.json();
      await expect(page.locator('#freshness')).toContainText('(0s ago).');
      await expect(page.locator('#freshness')).not.toContainText('Refreshing');
      const at = await now();
      expect(Date.parse(state.now)).toBe(at);
      return { state, at };
    };
    const observedWait = (state, request) => {
      const thread = state.threads.find(t => t.id === request.thread);
      expect(thread?.verified).toBe(true);
      const source = thread.posts.find(p => p.id === request.post);
      expect(source?.verified).toBe(true);
      expect(source.author).toBe('builder');
      expect(source.waitingOn).toEqual(['reviewer']);
      const wait = thread.waits.find(w => w.post === request.post && w.on === 'reviewer');
      expect(wait).toBeTruthy();
      expect(wait.since).toBe(source.ts);
      expect(Date.parse(wait.since)).toBe(request.at);
      for (const key of ['claimPost', 'answerPost']) {
        if (wait[key]) {
          const post = thread.posts.find(p => p.id === wait[key]);
          expect(post?.verified).toBe(true);
          expect(post.author).toBe('reviewer');
          expect(post.instance).toBe('pilot-reviewer');
        }
      }
      return wait;
    };
    const rows = [];
    for (const mode of ['disabled-baseline', 'pilot']) {
      if (mode === 'pilot') {
        await page.locator('#notifyAgents').check();
        await expect(page.locator('#agentNotifyStatus')).toHaveAttribute('data-state', 'baseline');
        const before = (await calls()).length;
        await refreshSignals(page); // Unmeasured opt-in baseline consumes older work.
        await expect(page.locator('#agentNotifyStatus')).toHaveAttribute('data-state', 'listening');
        expect((await calls()).length).toBe(before);
      }
      await page.locator('#refreshBtn').focus();
      for (const scenario of ['ack-then-answer', 'direct-answer', 'no-claim-timeout']) {
        const beforeCalls = (await calls()).length;
        // Start one second after a timer boundary: first eligible poll is at +3s.
        await advance(1000);
        const request = {
          ...await board.a.open({
            as: 'builder', instance: 'pilot-builder-' + mode + '-' + scenario, project: 'example/other',
            kind: 'question', title: 'Synthetic interval request',
            body: 'Synthetic interval question', waitingOn: ['reviewer'],
          }),
          at: await now(),
        };
        expect(request.ok).toBe(true);
        let poll = await automaticPoll(3000);
        const firstPollAt = poll.at;
        let wait = observedWait(poll.state, request);
        expect(wait.state).toBe('open');
        expect(wait.claimPost).toBeNull();
        expect(wait.answerPost).toBeNull();
        expect(poll.state.waiting.filter(w => w.thread === request.thread &&
          w.post === request.post && w.on === 'reviewer' && !w.claimedBy && !w.acked)).toHaveLength(1);
        const expectedCalls = beforeCalls + (mode === 'pilot' ? 1 : 0);
        await expect.poll(async () => (await calls()).length).toBe(expectedCalls);
        const signal = (await calls()).slice(beforeCalls);
        expect(signal.every(c => c.agent)).toBe(true);
        if (mode === 'pilot') expect(signal[0].at).toBe(firstPollAt);

        // Both modes receive the same scripted agent actions, independent of
        // notifications. These are simulated response times, not alert benefits.
        await advance(2000);
        let claim, answer;
        if (scenario !== 'no-claim-timeout') {
          const kind = scenario === 'ack-then-answer' ? 'ack' : 'answer';
          claim = await board.a.post({ as: 'reviewer', instance: 'pilot-reviewer',
            thread: request.thread, kind, body: 'Synthetic interval response' });
          expect(claim.ok).toBe(true);
          if (kind === 'answer') answer = claim;
        }
        poll = await automaticPoll(2000);
        wait = observedWait(poll.state, request);
        expect(wait.state).toBe(scenario === 'ack-then-answer' ? 'claimed' :
          scenario === 'direct-answer' ? 'answered' : 'open');
        expect(wait.claimPost).toBe(claim?.post ?? null);
        expect(wait.answerPost).toBe(answer?.post ?? null);
        if (claim) expect(Date.parse(wait.claimedAt) - request.at).toBe(5000);
        if (scenario === 'direct-answer') {
          expect(wait.claimPost).toBe(wait.answerPost);
          expect(wait.claimedAt).toBe(wait.answeredAt);
        }

        await advance(2000);
        if (scenario === 'ack-then-answer') {
          answer = await board.a.post({ as: 'reviewer', instance: 'pilot-reviewer',
            thread: request.thread, kind: 'answer', body: 'Synthetic interval answer' });
          expect(answer.ok).toBe(true);
        }
        poll = await automaticPoll(2000);
        wait = observedWait(poll.state, request);
        expect(wait.state).toBe(answer ? 'answered' : 'open');
        expect(wait.claimPost).toBe(claim?.post ?? null);
        expect(wait.answerPost).toBe(answer?.post ?? null);
        // Repeated *automatic* reads must not emit again, even for open work.
        poll = await automaticPoll(4000);
        wait = observedWait(poll.state, request);
        expect(wait.state).toBe(answer ? 'answered' : 'open');
        expect(wait.claimPost).toBe(claim?.post ?? null);
        expect(wait.answerPost).toBe(answer?.post ?? null);
        const outstanding = poll.state.waiting.filter(w =>
          w.thread === request.thread && w.post === request.post && w.on === 'reviewer');
        expect(outstanding).toHaveLength(answer ? 0 : 1);
        expect((await calls()).length).toBe(expectedCalls);
        if (!claim) {
          expect(wait.claimedBy).toBeNull();
          expect(wait.claimedAt).toBeNull();
          expect(wait.answeredAt).toBeNull();
        }
        rows.push({
          scenario: mode + ':' + scenario,
          counts: {
            requests: 1, successfulAutomaticPolls: 4,
            browserApiCalls: (await calls()).length - beforeCalls,
            claims: Number(wait.claimPost !== null),
            answers: Number(wait.answerPost !== null),
            noClaimTimeouts: Number(wait.state === 'open' && wait.claimPost === null),
          },
          elapsedMs: {
            requestToFirstEligiblePoll: firstPollAt - request.at,
            pollToBrowserApiCall: signal.length ? signal[0].at - firstPollAt : null,
            requestToFirstClaim: wait.claimedAt === null ? null : Date.parse(wait.claimedAt) - request.at,
            requestToFirstAnswer: wait.answeredAt === null ? null : Date.parse(wait.answeredAt) - request.at,
            noClaimTimeout: wait.claimPost === null ? poll.at - request.at : null,
          },
        });
      }
    }
    expect(await page.evaluate(() => window.agentIntervalProbe.permissionRequests)).toBe(0);
    expect(rows.filter(r => r.scenario.startsWith('pilot:')).map(r => r.counts.browserApiCalls))
      .toEqual([1, 1, 1]);
    expect(rows.filter(r => r.scenario.startsWith('disabled-baseline:')).map(r => r.counts.browserApiCalls))
      .toEqual([0, 0, 0]);
    expect(rows.map(r => r.elapsedMs.requestToFirstAnswer)).toEqual([9000, 5000, null, 9000, 5000, null]);
    expect(rows.filter(r => r.counts.noClaimTimeouts).map(r => r.elapsedMs.noClaimTimeout)).toEqual([15000, 15000]);
    // Curated output is an explicit allowlist: scenario, aggregate counts and
    // elapsed durations only. No board content, identities, paths or wall times.
    await fs.mkdir(curated, { recursive: true });
    await fs.writeFile(path.join(curated, 'agent-handoff.json'), JSON.stringify({
      scenario: 'simulated-open-viewer-mocked-browser-api-scripted-agents-no-human-pickup-measurement',
      counts: {
        requests: rows.reduce((n, r) => n + r.counts.requests, 0),
        browserApiCalls: rows.reduce((n, r) => n + r.counts.browserApiCalls, 0),
        claims: rows.reduce((n, r) => n + r.counts.claims, 0),
        answers: rows.reduce((n, r) => n + r.counts.answers, 0),
        noClaimTimeouts: rows.reduce((n, r) => n + r.counts.noClaimTimeouts, 0),
      },
      scenarios: rows,
    }, null, 2) + '\n');
  });
}
