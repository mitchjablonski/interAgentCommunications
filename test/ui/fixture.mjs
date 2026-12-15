import { test as base, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { seedBoard } from './seed.mjs';
import { serve } from '../../src/server.js';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const curated = path.join(root, 'test/ui/curated');
export async function fixture() {
  const { a, env, temp, main, other, idle, tick } = await seedBoard();
  let srv = await serve(a, 0);
  let port = srv.address().port;
  const url = 'http://127.0.0.1:' + port;
  return { a, env, main, other, idle, url, tick,
    async restart() { await new Promise(r => srv.close(r)); srv = await serve(a, port); },
    async manualRead() {
      const run = promisify(execFile);
      const result = await run(process.execPath, [path.join(root, 'bin/iac.js'), 'show', main, '--compact'],
        { cwd: temp, env, timeout: 10000, maxBuffer: 65536 });
      if (result.stdout.includes(temp)) throw new Error('Temporary store path in CLI output');
      return result.stdout;
    },
    async close() {
      await new Promise(resolve => {
        // Stop accepting connections first. Multiple tabs can leave speculative
        // sockets open until Playwright tears down the shared browser context.
        srv.close(resolve);
        srv.closeAllConnections();
      });
      await fs.rm(temp, { recursive: true, force: true });
    }
  };
}
export const test = base.extend({
  board: async ({}, use) => { const b = await fixture(); try { await use(b); } finally { await b.close(); } }
});
test.afterEach(async ({}, info) => {
  await fs.mkdir(curated,{recursive:true});
  const file=path.join(curated,'check-summary.json');
  let checks=[]; try { checks=JSON.parse(await fs.readFile(file,'utf8')).checks; } catch {}
  checks.push({title:info.title,status:info.status,expectedStatus:info.expectedStatus,durationMs:info.duration});
  const fingerprints={};
  for(const name of ['src/viewer.html','test/ui/fixture.mjs','test/ui/viewer.spec.mjs',
    'test/ui/agent-pilot-intervals.mjs','test/ui/seed.mjs','test/ui/preview.mjs','test/ui/package.json',
    'test/ui/demo.spec.mjs','test/ui/playwright.config.mjs','test/ui/package-lock.json',
    '.github/workflows/ci.yml']) {
    fingerprints[name]=createHash('sha256').update(await fs.readFile(path.join(root,name))).digest('hex');
  }
  await fs.writeFile(file,JSON.stringify({sourceSHA:process.env.VIEWER_SOURCE_SHA,
    runId:process.env.GITHUB_RUN_ID,runAttempt:process.env.GITHUB_RUN_ATTEMPT,
    event:process.env.GITHUB_EVENT_NAME,workflowRef:process.env.GITHUB_WORKFLOW_REF,
    workflowSHA:process.env.GITHUB_WORKFLOW_SHA, fingerprints,checks,
    screenshots:(await fs.readdir(curated)).filter(name=>name.endsWith('.png'))},null,2));
});
export { expect };
export async function ready(page, b) {
  await page.goto(b.url);
  await expect(page.locator('#newBtn')).toBeEnabled();
  await expect(page.locator('#conversationStart')).toHaveText('Display name decision');
}
export async function refresh(page) {
  const response = page.waitForResponse(r => r.url().endsWith('/api/state'));
  await page.locator('#refreshBtn').click(); await response;
}
export async function recover(page) {
  const summary = page.getByText('Recover unsent drafts before reloading', { exact: true });
  if (!(await summary.evaluate(el => el.parentElement.open))) await summary.click();
  await page.locator('#exportDrafts').click();
  return page.locator('#draftExport');
}
