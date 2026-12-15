// Synthetic board shared by the hosted checks (fixture.mjs) and the human walkthrough
// preview (preview.mjs). No Playwright import, so the preview runs with plain Node.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Agora } from '../../src/api.js';

// `temp` lets a caller that owns cleanup create the directory first (preview.mjs);
// the hosted checks let seedBoard create it.
export async function seedBoard({ temp } = {}) {
  temp ??= await fs.mkdtemp(path.join(os.tmpdir(), 'iac-synthetic-'));
  // Whitelist; never inherit harness, identity, home, receipt, or profile bindings.
  const env = { PATH: process.env.PATH, HOME: temp, USERPROFILE: temp,
    CODEX_HOME: path.join(temp, 'codex'), CLAUDE_CONFIG_DIR: path.join(temp, 'claude'),
    IAC_HOME: path.join(temp, 'board'), AGORA_HOME: path.join(temp, 'board'),
    IAC_PROJECT: 'example/widget-demo', IAC_DOCTOR_WSL_USERS: '',
    IAC_DOCTOR_MANAGED_SETTINGS: '', LANG: 'C.UTF-8' };
  // Store.privateKey intentionally reads process.env, unlike Agora identity's env.
  // Clear only these named bindings in this process, without reading them.
  delete process.env.IAC_KEY; delete process.env.AGORA_KEY;
  let now = Date.now() - 15 * 86400000 - 120000;
  let live = false;
  const a = new Agora(env.IAC_HOME, { env, now: () => (live ? Date.now() : now) });
  a.init({ human: 'alex', agents: ['builder', 'reviewer'] });
  const tick = (ms = 1000) => { now += ms; };
  const open = async (title, waitingOn = [], project = 'example/widget-demo', as = 'alex') => {
    tick();
    return (await a.open({ as, title, kind: 'question',
      body: 'Synthetic fixture question', waitingOn, project })).thread;
  };
  // Old activity created honestly through the clock seam, never edited unsigned.
  const idle = await open('Quiet archive');
  tick(15 * 86400000);
  const other = await open('Other project decision', ['alex'], 'example/other', 'builder');
  tick();
  const main = (await a.open({ as: 'builder', title: 'Display name decision',
    kind: 'question', body: 'Which field should the demo client use for the display name?',
    waitingOn: ['reviewer'], project: 'example/widget-demo' })).thread;
  return { a, env, temp, main, other, idle, tick,
    // Switch the clock to wall time; the hosted checks never call this.
    goLive() { live = true; } };
}
