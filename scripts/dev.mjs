#!/usr/bin/env node
// Start the demo agent server (mock model by default) and the Vite demo page together.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const demo = fileURLToPath(new URL('../apps/demo/', import.meta.url));
const vite = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
const serverPort = process.env.PORT ?? '4100';
const webPort = process.env.DEMO_PORT ?? '5180';
const env = { ...process.env, PORT: serverPort, DEMO_PORT: webPort, AGENT_SERVER_URL: `http://127.0.0.1:${serverPort}` };

// Spawn node directly (not through npm or a shell) so signals reach the real processes.
const children = [
  ['server', ['--conditions=source', '--import', 'tsx', 'server/index.ts']],
  ['web', [vite]],
].map(([name, args]) => {
  const child = spawn(process.execPath, args, { cwd: demo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = (stream, out) =>
    stream.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) if (line.trim()) out.write(`[${name}] ${line}\n`);
    });
  prefix(child.stdout, process.stdout);
  prefix(child.stderr, process.stderr);
  child.on('exit', (code) => {
    if (!stopping) {
      console.error(`[${name}] exited with ${code}; stopping`);
      stop(code ?? 1);
    }
  });
  return child;
});

console.log(`Demo: http://localhost:${webPort}  (agent server on http://127.0.0.1:${serverPort})`);

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
  setTimeout(() => process.exit(code), 1500).unref();
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
