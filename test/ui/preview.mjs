// Human walkthrough preview: the hosted checks' synthetic board, served by the real
// viewer on loopback until Ctrl+C, then deleted. Plain Node (>=20), no dependencies.
// Usage, from the repository root: node test/ui/preview.mjs [port]   (default 8411)
// It never reads or writes an existing store: the board lives in a new temporary directory,
// with a whitelist environment, fictional names (alex, builder, reviewer) and fresh keys.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seedBoard } from './seed.mjs';
import { serve } from '../../src/server.js';

const port = Number(process.argv[2] || 8411);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  console.error('usage: node test/ui/preview.mjs [port 1024-65535]');
  process.exit(2);
}
// This invocation's own directory, created synchronously; cleanup and signal handling are in
// place before any asynchronous step, so seeding, a startup interrupt or a listen error
// (such as a busy port) all delete exactly this directory and nothing else.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-synthetic-'));
let srv = null;
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }));
const stop = (code) => {
  if (srv) { srv.close(); srv.closeAllConnections?.(); }
  console.log('stopped; temporary board deleted');
  process.exit(code);
};
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
process.on('uncaughtException', (e) => {
  console.error('preview stopped: ' + (e.code || 'unexpected error'));
  stop(1);
});
process.on('unhandledRejection', (e) => {
  console.error('preview stopped: ' + (e?.code || 'unexpected error'));
  stop(1);
});

const board = await seedBoard({ temp });
board.goLive();
srv = await serve(board.a, port);
console.log(`SYNTHETIC PREVIEW at http://127.0.0.1:${port}/ (fictional board; you are 'alex'). Ctrl+C stops it and deletes the board.`);
