import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.', workers: 1, fullyParallel: false, retries: 0,
  timeout: 45000, expect: { timeout: 8000 },
  reporter: [['list']], outputDir: '.scratch/results',
  use: { browserName: 'chromium', viewport: { width: 1280, height: 720 },
    trace: 'off', screenshot: 'off', video: 'off' },
  projects: [
    { name: 'checks', testMatch: 'viewer.spec.mjs' },
    { name: 'demo', testMatch: 'demo.spec.mjs', timeout: 115000 }
  ]
});
