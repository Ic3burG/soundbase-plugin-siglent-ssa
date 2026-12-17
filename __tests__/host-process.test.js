// The plugin as SoundBase Desktop runs it: a child process, spawned, talked to
// and stopped the way its pluginProcess.js does. This is the test that stands
// in for a Windows machine, where paths, pipes and process termination differ.
//
// CI points it at other copies and runtimes:
//   SSA_PLUGIN_DIR   the plugin folder to run (default: this checkout)
//   SSA_PLUGIN_EXEC  the runtime to spawn (default: this Node), e.g. Electron

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startFakeSsa } from '../driver/fake-ssa.js';

const DIR = path.resolve(
  process.env.SSA_PLUGIN_DIR || fileURLToPath(new URL('..', import.meta.url))
);
const EXEC = process.env.SSA_PLUGIN_EXEC || process.execPath;
const TOKEN = 'test-token';
const HANDSHAKE = 'SB_PLUGIN_READY ';
const TEARDOWN_REQUEST_MS = 2_000; // SoundBase's teardownRequestMs
const isWindows = process.platform === 'win32';

const manifest = JSON.parse(
  readFileSync(path.join(DIR, 'soundbase-plugin.json'), 'utf8')
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

// What SoundBase ends up with. Windows: taskkill /f, straight after the
// DELETE. Elsewhere SIGKILL, so these tests prove the DELETE alone is enough.
function killHard(child) {
  if (isWindows) spawnSync('taskkill', ['/pid', String(child.pid), '/f', '/t']);
  else child.kill('SIGKILL');
}

async function startPlugin(t) {
  const child = spawn(EXEC, [path.join(DIR, manifest.runtime.entrypoint)], {
    cwd: DIR,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      SB_PLUGIN_TOKEN: TOKEN,
      SB_PLUGIN_ID: manifest.id,
      SB_PLUGIN_LIFELINE: 'stdin',
    },
    detached: !isWindows,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) killHard(child);
    await exited;
  });

  const line = await waitFor(() => {
    if (child.exitCode !== null) throw new Error(`exited early:\n${output}`);
    return output
      .split(/\r?\n/)
      .slice(0, -1)
      .find((l) => l.startsWith(HANDSHAKE));
  }, 'the handshake');
  const base = `http://127.0.0.1:${JSON.parse(line.slice(HANDSHAKE.length)).port}`;

  const headers = { authorization: `Bearer ${TOKEN}` };
  const request = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const stream = new AbortController();
  const events = await fetch(`${base}/events`, { headers, signal: stream.signal });
  events.body.pipeTo(new WritableStream()).catch(() => {});
  return {
    child,
    exited,
    request,
    closeEvents: () => stream.abort(),
    output: () => output,
  };
}

/** A live scan, on an analyzer found through the settings or added by hand. */
async function startScan(plugin, fake, { byHand = false } = {}) {
  const address = `127.0.0.1:${fake.port}`;
  const values = { addresses: byHand ? '' : address };
  assert.equal((await plugin.request('PUT', '/config', { values })).status, 204);
  if (byHand) {
    const added = await plugin.request('POST', '/devices', {
      id: 'by-hand',
      product: manifest.products[0].deviceTypeId,
      config: { host: '127.0.0.1', port: fake.port },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
  }
  const { body } = await plugin.request('GET', '/devices');
  assert.equal(body.devices.length, 1, JSON.stringify(body));
  const device = `/devices/${encodeURIComponent(body.devices[0].id)}`;
  const applied = await plugin.request('POST', `${device}/configuration`, {
    startHz: 500e6,
    stopHz: 600e6,
    pointCount: 751,
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal((await plugin.request('POST', `${device}/sweep/start`)).status, 200);
  const trace = await waitFor(async () => {
    const res = await plugin.request('GET', `${device}/trace`);
    return res.status === 200 && res.body;
  }, 'a trace');
  assert.equal(trace.amplitudesDbm.length, 751);
  assert.equal(fake.state.startHz, 500e6);
  assert.equal(fake.state.continuous, false);
  return device;
}

/** SoundBase's PluginProcess.stop(), as it goes on Windows. */
async function stopAsSoundBase(plugin) {
  plugin.closeEvents();
  await Promise.race([
    plugin.request('DELETE', '/devices').catch(() => {}),
    sleep(TEARDOWN_REQUEST_MS),
  ]);
  killHard(plugin.child);
  await plugin.exited;
}

async function setUp(t) {
  const fake = await startFakeSsa();
  t.after(() => fake.close());
  const before = { ...fake.state };
  return { fake, before, plugin: await startPlugin(t) };
}

for (const byHand of [false, true]) {
  const how = byHand ? 'added by hand' : 'from the plugin settings';
  test(`stopping the plugin mid-scan gives back an analyzer ${how}`, async (t) => {
    const { fake, before, plugin } = await setUp(t);
    await startScan(plugin, fake, { byHand });
    await stopAsSoundBase(plugin);
    assert.deepEqual(fake.state, before, plugin.output());
  });
}

test('a project switch leaves a scan on a discovered analyzer running', async (t) => {
  const { fake, plugin } = await setUp(t);
  const device = await startScan(plugin, fake);
  assert.equal((await plugin.request('DELETE', '/devices')).status, 204);
  const { body } = await plugin.request('GET', `${device}/trace`);
  const next = await waitFor(async () => {
    const res = await plugin.request('GET', `${device}/trace`);
    return res.status === 200 && res.body.sweepId > body.sweepId;
  }, 'the next sweep');
  assert.ok(next);
  assert.equal(fake.state.startHz, 500e6);
});

test('SoundBase dying mid-scan gives the analyzer back and ends the plugin', async (t) => {
  const { fake, before, plugin } = await setUp(t);
  await startScan(plugin, fake);
  plugin.child.stdin.end(); // the lifeline: the OS closes it with the host
  await plugin.exited;
  assert.deepEqual(fake.state, before, plugin.output());
});
