#!/usr/bin/env node
/**
 * End-to-end smoke test: starts its own agent server (mock model) and Vite
 * demo page, drives Chromium through two scripted turns, and stops both.
 *
 *   node e2e/smoke.cjs                         # run the check
 *   node e2e/smoke.cjs --screenshot docs/demo.png
 *
 * Ports: AGENT_PORT (default 4101) and DEMO_PORT (default 5180).
 */
const { spawn } = require('node:child_process');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const demoDir = path.join(root, 'apps/demo');
const agentPort = Number(process.env.AGENT_PORT || 4101);
const webPort = Number(process.env.DEMO_PORT || 5180);
const shotIndex = process.argv.indexOf('--screenshot');
const screenshot = shotIndex > 0 ? path.resolve(root, process.argv[shotIndex + 1] || 'docs/demo.png') : null;

const children = [];
function start(name, args, env) {
  const child = spawn(process.execPath, args, {
    cwd: demoDir,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = [];
  const keep = (chunk) => {
    for (const line of String(chunk).split('\n')) if (line.trim()) lines.push(`[${name}] ${line}`);
    if (lines.length > 200) lines.splice(0, lines.length - 200);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  children.push({ name, child, lines });
  return child;
}

async function waitForHttp(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    for (const { name, child } of children) {
      if (child.exitCode !== null) throw new Error(`${name} exited early with code ${child.exitCode}`);
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${url}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

async function stopAll() {
  await Promise.all(
    children.map(
      ({ child }) =>
        new Promise((resolve) => {
          if (child.exitCode !== null) return resolve();
          const force = setTimeout(() => child.kill('SIGKILL'), 4000);
          child.once('exit', () => {
            clearTimeout(force);
            resolve();
          });
          child.kill('SIGTERM');
        }),
    ),
  );
}

function check(condition, message) {
  if (!condition) throw new Error(`check failed: ${message}`);
  console.log(`  ok  ${message}`);
}

async function main() {
  start('agent', ['--conditions=source', '--import', 'tsx', 'server/index.ts'], {
    PORT: String(agentPort),
    LOG_LEVEL: 'warn',
    AGENT_MODEL: 'mock',
    DEMO_ORIGINS: `http://localhost:${webPort},http://127.0.0.1:${webPort}`,
  });
  start('web', [path.join(root, 'node_modules/vite/bin/vite.js'), '--clearScreen', 'false'], {
    DEMO_PORT: String(webPort),
    AGENT_SERVER_URL: `http://127.0.0.1:${agentPort}`,
  });
  await waitForHttp(`http://127.0.0.1:${agentPort}/readyz`);
  await waitForHttp(`http://localhost:${webPort}/`);

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.goto(`http://localhost:${webPort}/#/orders`);
    await page.locator('agent-chat .launcher').click();
    const input = page.locator('agent-chat textarea');
    const assistant = page.locator('agent-chat .bubble.assistant');

    // Turn 1: a server-side tool call, streamed.
    await input.fill('Where is order A1001?');
    await input.press('Enter');
    await assistant.last().filter({ hasText: 'shipped' }).waitFor({ timeout: 15_000 });
    await page.locator('agent-chat .suggestion').first().waitFor();
    check((await assistant.last().textContent()).includes('Parcelline'), 'turn 1 streamed the order status from the lookup tool');
    check((await page.locator('agent-chat .chip').first().textContent()).includes('Looking up your order'), 'tool activity shows a label only');

    // Turn 2: page actions. Navigate, fill and highlight run; the submit waits for the user.
    await input.fill('I want a refund for order A1002, it arrived damaged');
    await input.press('Enter');
    const confirm = page.locator('agent-chat [role="alertdialog"]');
    await confirm.waitFor({ timeout: 15_000 });
    check(new URL(page.url()).hash === '#/refunds', 'the agent navigated to the refund form');
    check((await page.locator('[data-agent-id="refund-order-id"]').inputValue()) === 'A1002', 'order number filled');
    check((await page.locator('[data-agent-id="refund-reason"]').inputValue()) === 'damaged', 'reason selected');
    check((await confirm.textContent()).includes('Submit refund request'), 'submitting asks the user first');
    check((await page.locator('#refund-result').textContent()) === '', 'nothing submitted before the user answers');

    if (screenshot) {
      await page.waitForTimeout(400); // let the highlight ring and scroll settle
      await page.screenshot({ path: screenshot });
      console.log(`  ok  screenshot saved to ${path.relative(root, screenshot)}`);
    }

    await confirm.getByRole('button', { name: 'Allow', exact: true }).click();
    await page.locator('#refund-result', { hasText: 'Refund request' }).waitFor({ timeout: 10_000 });
    check(true, 'the refund was submitted after the user allowed it');
    await page.locator('agent-chat .notice', { hasText: 'Clicked' }).waitFor({ timeout: 10_000 });
    await page.locator('agent-chat .send:not(.stop)').waitFor({ timeout: 10_000 });

    check(pageErrors.length === 0, `no page errors${pageErrors.length ? `: ${pageErrors.join('; ')}` : ''}`);
    await context.close();
  } finally {
    await browser.close();
  }
}

main()
  .then(async () => {
    await stopAll();
    console.log('smoke test passed');
  })
  .catch(async (error) => {
    console.error(error);
    for (const { lines } of children) console.error(lines.slice(-30).join('\n'));
    await stopAll();
    process.exit(1);
  });
