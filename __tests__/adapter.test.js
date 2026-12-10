// The adapter under the real shell, over HTTP, against the fake analyzer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { runPlugin, SoundBasePlugin } from '@soundbase/plugin-shell';
import { startFakeSsa } from '../driver/fake-ssa.js';
import {
  PRODUCT,
  createSpectrumAnalyzerAdapter,
  discoverDevices,
} from '../adapter.js';

const fake = await startFakeSsa();
const ADDRESS = `127.0.0.1:${fake.port}`;
const DEVICE_ID = `net:${ADDRESS}`;
const DEVICE_PATH = `/devices/${encodeURIComponent(DEVICE_ID)}`;

// exactly what main.js does
class Plugin extends SoundBasePlugin {
  async discoverDevices() {
    return discoverDevices(this.config);
  }
  createSpectrumAnalyzerAdapter(device) {
    return createSpectrumAnalyzerAdapter(device, this.config);
  }
}

const handle = await runPlugin(Plugin, {
  manifestPath: new URL('../soundbase-plugin.json', import.meta.url),
  handleSignals: false,
});

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

await request('PUT', '/config', { values: { addresses: ADDRESS } });

test.after(async () => {
  // release the device before its analyzer goes away, or the shell reports a
  // fatal transport error at teardown
  await request('DELETE', DEVICE_PATH);
  await handle.close();
  await fake.close();
});

const listed = async () => (await request('GET', '/devices')).body.devices;

test('the configured analyzer is discovered with a stable id and name', async () => {
  const device = (await listed()).find((d) => d.id === DEVICE_ID);
  assert.ok(device, `no ${DEVICE_ID} in discovery`);
  assert.equal(device.product, PRODUCT);
  assert.equal(device.name, 'SSA3021X (127.0.0.1)');
  assert.deepEqual(device.transport, {
    kind: 'network',
    host: '127.0.0.1',
    port: fake.port,
  });
});

test('an address with nothing on it is an empty result', async () => {
  assert.deepEqual(await discoverDevices({ addresses: '127.0.0.1:1' }), []);
});

test('empty and spaced address entries are tolerated', async () => {
  const found = await discoverDevices({ addresses: ` , 127.0.0.1:1 ,, ` });
  assert.deepEqual(found, []);
  assert.deepEqual(await discoverDevices({}), []);
});

test('open() reports capabilities and exactly the two controls', async () => {
  // The shell opens the device before applyConfig runs; the capabilities below
  // prove open() happened, so the stub's response status is not asserted.
  await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 470_000_000,
    stopHz: 616_000_000,
  });
  const caps = (await listed()).find((d) => d.id === DEVICE_ID).capabilities;
  assert.ok(caps, 'capabilities appear once the device is opened');
  assert.deepEqual(
    caps.controls.map((c) => c.id),
    ['preamp', 'attenDb']
  );
  assert.equal(caps.maxFrequencyHz, 2_100_000_000);
  assert.equal(caps.minFrequencyHz, 9_000);
  const preamp = caps.controls[0];
  assert.equal(preamp.type, 'checkbox');
  assert.equal(preamp.default, true);
  const atten = caps.controls[1];
  assert.equal(atten.default, null);
  assert.equal(atten.max, 51);
  assert.equal(atten.step, 1);
  assert.equal(atten.unit, 'dB');
});

test('discovery does not probe an address that is already open', async () => {
  const idns = () => fake.commands.filter((c) => c.includes('*IDN?')).length;
  const before = idns();
  for (let i = 0; i < 3; i++) {
    const found = await discoverDevices({ addresses: ADDRESS });
    assert.equal(found.length, 1);
    assert.equal(found[0].id, DEVICE_ID);
  }
  assert.equal(idns(), before, 'discovery sent *IDN? to an open device');
});

test('open() against a closed port says the analyzer could not be reached', async () => {
  const adapter = createSpectrumAnalyzerAdapter(
    {
      id: 'net:127.0.0.1:1',
      transport: { kind: 'network', host: '127.0.0.1', port: 1 },
    },
    {}
  );
  await assert.rejects(adapter.open(), /could not reach 127\.0\.0\.1:1/);
});

test('open() refuses an analyzer that is not an SSA3021X, and does not register it', async () => {
  const other = await startFakeSsa();
  other.state.idn = 'Rigol,DSA815,x,1';
  try {
    const device = {
      id: `net:127.0.0.1:${other.port}`,
      transport: { kind: 'network', host: '127.0.0.1', port: other.port },
    };
    assert.deepEqual(
      await discoverDevices({ addresses: `127.0.0.1:${other.port}` }),
      []
    );
    const adapter = createSpectrumAnalyzerAdapter(device, {});
    await assert.rejects(adapter.open(), /is a Rigol DSA815, not an SSA3021X/);
    const before = other.commands.length;
    await discoverDevices({ addresses: `127.0.0.1:${other.port}` });
    assert.ok(other.commands.length > before, 'refused device must be re-probed');
  } finally {
    await other.close();
  }
});

test('close() unregisters the device, closes the socket, and is idempotent', async () => {
  const other = await startFakeSsa();
  const address = `127.0.0.1:${other.port}`;
  const device = {
    id: `net:${address}`,
    transport: { kind: 'network', host: '127.0.0.1', port: other.port },
  };
  const idns = () => other.commands.filter((c) => c.includes('*IDN?')).length;
  try {
    const adapter = createSpectrumAnalyzerAdapter(device, {});
    await adapter.open();
    const afterOpen = idns();
    assert.equal((await discoverDevices({ addresses: address })).length, 1);
    assert.equal(idns(), afterOpen, 'open device must not be probed');

    await adapter.close();
    await adapter.close();
    assert.equal((await discoverDevices({ addresses: address })).length, 1);
    assert.ok(idns() > afterOpen, 'a closed device is probed again');
  } finally {
    await other.close();
  }
});
