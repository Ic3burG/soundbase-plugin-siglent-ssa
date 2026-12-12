// The adapter under the real shell, over HTTP, against the fake analyzer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { runPlugin, SoundBasePlugin } from '@soundbase/plugin-shell';
import { startFakeSsa } from '../driver/fake-ssa.js';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  PRODUCT,
  createSpectrumAnalyzerAdapter,
  discoverDevices,
  parseAddresses,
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

test('address entries without a host or with a bad port are skipped', async () => {
  assert.deepEqual(parseAddresses('10.0.0.5, 10.0.0.6:5026'), [
    { host: '10.0.0.5', port: 5025 },
    { host: '10.0.0.6', port: 5026 },
  ]);
  for (const bad of [':5025', '10.0.0.5:abc', '10.0.0.5:0', '10.0.0.5:70000', '10.0.0.5:']) {
    assert.deepEqual(parseAddresses(bad), [], bad);
  }
  // ":port" would be localhost to Node, and an analyzer is listening there
  const other = await startFakeSsa();
  try {
    assert.deepEqual(await discoverDevices({ addresses: `:${other.port}` }), []);
    assert.deepEqual(other.commands, []);
  } finally {
    await other.close();
  }
});

test('open() reports capabilities and exactly the three controls', async () => {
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
    ['preamp', 'attenDb', 'vbw']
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
  const vbw = caps.controls[2];
  assert.equal(vbw.type, 'dropdown');
  assert.equal(vbw.default, 'auto');
  assert.deepEqual(vbw.choices.map((c) => c.id), ['auto', 'div10', 'div100']);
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

test('discovery does not probe an open hand-added device (host-chosen id)', async () => {
  const other = await startFakeSsa();
  const address = `127.0.0.1:${other.port}`;
  const idns = () => other.commands.filter((c) => c.includes('*IDN?')).length;
  const adapter = createSpectrumAnalyzerAdapter(
    { id: 'dev:1', config: { host: '127.0.0.1', port: other.port } },
    {}
  );
  try {
    await adapter.open();
    const afterOpen = idns();
    const found = await discoverDevices({ addresses: address });
    assert.equal(found.length, 1);
    assert.equal(idns(), afterOpen, 'discovery sent *IDN? to an open device');
  } finally {
    await adapter.close();
    await other.close();
  }
});

test('discovery does not probe a device while it is opening', async () => {
  const other = await startFakeSsa();
  const address = `127.0.0.1:${other.port}`;
  const idns = () => other.commands.filter((c) => c.includes('*IDN?')).length;
  const adapter = directAdapter(other, {});
  try {
    other.holdOnce(':SENS:FREQ:STAR?', 200); // the snapshot is slow
    const opening = adapter.open();
    await sleep(50);
    const found = await discoverDevices({ addresses: address });
    await opening;
    assert.equal(found.length, 1);
    assert.equal(idns(), 1, 'discovery probed a device that was opening');
  } finally {
    await adapter.close();
    await other.close();
  }
});

const configure = (body) => request('POST', `${DEVICE_PATH}/configuration`, body);

test('applyConfig: an RBW never set comes back as resolved.rbwHz', async () => {
  const res = await configure({ startHz: 470_000_000, stopHz: 616_000_000 });
  assert.equal(res.status, 200);
  assert.equal(typeof res.body.resolved.rbwHz, 'number');
  assert.equal(res.body.rbwHz, undefined);
});

test('applyConfig: the point count is always 751', async () => {
  for (const pointCount of [2001, 101]) {
    const res = await configure({ pointCount });
    assert.equal(res.status, 200);
    assert.equal(res.body.pointCount, 751);
  }
});

test('applyConfig: frequencies are clamped to the model limits', async () => {
  const res = await configure({ startHz: 0, stopHz: 9e9 });
  assert.equal(res.status, 200);
  assert.equal(res.body.startHz, 9_000);
  assert.equal(res.body.stopHz, 2_100_000_000);
  const back = await configure({ startHz: 470_000_000, stopHz: 616_000_000 });
  assert.equal(back.body.startHz, 470_000_000);
  assert.equal(back.body.stopHz, 616_000_000);
});

test('applyConfig: RBW snaps to a supported step and is echoed', async () => {
  const res = await configure({ rbwHz: 12_345 });
  assert.equal(res.status, 200);
  assert.equal(res.body.rbwHz, 10_000);
});

test('applyConfig: an RBW too narrow to sweep live steps up until a sweep fits', async () => {
  // Measured: RBW 30 Hz over 157 MHz is a 19-minute sweep, and nothing else
  // reaches the analyzer while it runs. Sweep time here ~ span / RBW².
  const slow = await startFakeSsa({
    autoSweepTimeS: (st) =>
      st.rbwAuto ? 0.05 : ((st.stopHz - st.startHz) / st.rbwHz ** 2) * 0.0065,
  });
  const adapter = createSpectrumAnalyzerAdapter(
    {
      id: `net:127.0.0.1:${slow.port}`,
      transport: { kind: 'network', host: '127.0.0.1', port: slow.port },
    },
    {}
  );
  const reported = [];
  adapter.onWarnings = (w) => reported.push(w);
  try {
    await adapter.open();
    const wide = { startHz: 459_524_000, stopHz: 616_635_000 };
    const effective = await adapter.applyConfig({ ...wide, rbwHz: 30 });
    // 30 Hz → 1136 s, 100 Hz → 102 s, 300 Hz → 11 s, 1 kHz → 1 s: 1 kHz fits
    assert.equal(effective.rbwHz, 1000);
    assert.equal(slow.state.rbwHz, 1000);
    assert.ok(effective.resolved.sweepTimeMs <= 5000);
    const [w] = reported.at(-1);
    assert.equal(w.id, 'rbw-limited');
    assert.equal(w.severity, 'info');
    assert.match(w.message, /30 Hz .*1 kHz/);
    // a narrow span sweeps 30 Hz quickly: kept, and the notice clears
    const narrow = await adapter.applyConfig({
      startHz: 600_000_000,
      stopHz: 600_100_000,
      rbwHz: 30,
    });
    assert.equal(narrow.rbwHz, 30);
    assert.deepEqual(reported.at(-1), []);
  } finally {
    await adapter.close();
    await slow.close();
  }
});

// Measured: with a manual VBW a sweep takes about 1.36e-5 x span / VBW s.
const vbwSweepTimeS = (st) =>
  st.vbwAuto ? 0.02 : (1.36e-5 * (st.stopHz - st.startHz)) / st.vbwHz;

const withVbwAnalyzer = async (options, fn) => {
  const ssa = await startFakeSsa({ autoSweepTimeS: vbwSweepTimeS, ...options });
  const adapter = directAdapter(ssa, {});
  const reported = [];
  adapter.onWarnings = (w) => reported.push(w);
  try {
    await adapter.open();
    await fn({ ssa, adapter, reported });
  } finally {
    await adapter.close();
    await ssa.close();
  }
};
const NARROW = { startHz: 600_000_000, stopHz: 601_000_000 };

test('VBW: RBW ÷ 10 and ÷ 100 set the VBW from the RBW', async () => {
  await withVbwAnalyzer({}, async ({ ssa, adapter, reported }) => {
    for (const [vbw, hz] of [['div10', 1000], ['div100', 100]]) {
      const eff = await adapter.applyConfig({ ...NARROW, rbwHz: 10_000, controls: { vbw } });
      assert.equal(ssa.state.vbwAuto, false);
      assert.equal(ssa.state.vbwHz, hz);
      assert.equal(eff.controls.vbw, vbw);
      assert.equal(eff.resolved.vbwHz, hz);
      assert.deepEqual(reported.at(-1), []);
    }
  });
});

test('VBW: the ratio follows an RBW changed later, and an auto RBW', async () => {
  await withVbwAnalyzer({}, async ({ ssa, adapter }) => {
    await adapter.applyConfig({ ...NARROW, rbwHz: 10_000, controls: { vbw: 'div10' } });
    await adapter.applyConfig({ rbwHz: 30_000 });
    assert.equal(ssa.state.vbwHz, 3000);
    ssa.state.rbwHz = 100_000; // what the analyzer's auto RBW will come out as
    await adapter.applyConfig({});
    assert.equal(ssa.state.rbwAuto, true);
    assert.equal(ssa.state.vbwHz, 10_000);
  });
});

test('VBW: auto, or a cleared choice, returns the analyzer to auto', async () => {
  await withVbwAnalyzer({}, async ({ ssa, adapter }) => {
    for (const off of ['auto', null]) {
      await adapter.applyConfig({ ...NARROW, rbwHz: 10_000, controls: { vbw: 'div10' } });
      assert.equal(ssa.state.vbwAuto, false);
      const eff = await adapter.applyConfig({ rbwHz: 10_000, controls: { vbw: off } });
      assert.equal(ssa.state.vbwAuto, true);
      assert.equal(eff.controls.vbw, 'auto');
    }
  });
});

test('VBW: an unknown choice is ignored and never reaches the analyzer', async () => {
  await withVbwAnalyzer({}, async ({ ssa, adapter }) => {
    await adapter.applyConfig({ ...NARROW, rbwHz: 10_000, controls: { vbw: 'div10' } });
    for (const bad of ['10\n*RST', 'toString', 7, true]) {
      const eff = await adapter.applyConfig({ rbwHz: 10_000, controls: { vbw: bad } });
      assert.equal(eff.controls.vbw, 'div10');
    }
    assert.equal(ssa.commands.some((c) => c.includes('*RST')), false);
  });
});

test('VBW: never goes below 10 Hz', async () => {
  await withVbwAnalyzer({}, async ({ ssa, adapter }) => {
    await adapter.applyConfig({
      startHz: 600_000_000,
      stopHz: 600_010_000,
      rbwHz: 100,
      controls: { vbw: 'div100' },
    });
    assert.equal(ssa.state.vbwHz, 10);
    assert.equal(ssa.commands.includes(':SENS:BWID:VID 1'), false);
  });
});

test('VBW: one too narrow to sweep live widens until a sweep fits, leaving the RBW', async () => {
  await withVbwAnalyzer({}, async ({ ssa, adapter, reported }) => {
    const wide = { startHz: 470e6, stopHz: 690e6, rbwHz: 10_000 };
    // 100 Hz -> 30 s, 300 Hz -> 10 s, 1 kHz -> 3 s
    const eff = await adapter.applyConfig({ ...wide, controls: { vbw: 'div100' } });
    assert.equal(ssa.state.vbwHz, 1000);
    assert.equal(eff.resolved.vbwHz, 1000);
    assert.equal(eff.rbwHz, 10_000);
    assert.ok(eff.resolved.sweepTimeMs <= 5000);
    const [w, ...rest] = reported.at(-1);
    assert.deepEqual(rest, []);
    assert.equal(w.id, 'vbw-limited');
    assert.equal(w.severity, 'info');
    assert.match(w.message, /100 Hz .*1 kHz/);
    // a later change must not take the narrow VBW's slow sweep for the RBW's
    const again = await adapter.applyConfig({ rbwHz: 3000 });
    assert.equal(again.rbwHz, 3000);
    // zoomed in it fits, and the notice clears
    await adapter.applyConfig({ ...NARROW, rbwHz: 10_000 });
    assert.equal(ssa.state.vbwHz, 100);
    assert.deepEqual(reported.at(-1), []);
  });
});

test('VBW: goes back to auto when nothing narrower than the RBW sweeps live', async () => {
  await withVbwAnalyzer({}, async ({ ssa, adapter, reported }) => {
    // 300 Hz -> 10 s; the next step up is the RBW itself
    const eff = await adapter.applyConfig({
      startHz: 470e6,
      stopHz: 690e6,
      rbwHz: 1000,
      controls: { vbw: 'div10' },
    });
    assert.equal(ssa.state.vbwAuto, true);
    assert.equal(eff.rbwHz, 1000);
    assert.match(reported.at(-1)[0].message, /100 Hz .*auto/);
  });
});

test('VBW: the user\'s own VBW comes back when the analyzer is given back', async () => {
  const ssa = await startFakeSsa();
  Object.assign(ssa.state, { vbwAuto: false, vbwHz: 30_000 });
  const adapter = directAdapter(ssa, {});
  try {
    await adapter.open();
    await adapter.applyConfig({ ...NARROW, rbwHz: 10_000, controls: { vbw: 'div100' } });
    assert.equal(ssa.state.vbwHz, 100);
    await adapter.close();
    assert.equal(ssa.state.vbwAuto, false);
    assert.equal(ssa.state.vbwHz, 30_000);
  } finally {
    await adapter.close();
    await ssa.close();
  }
});

test('applyConfig: the ref level is limited by attenuation and preamp', async () => {
  // Measured on the SSA3021X: with manual attenuation the highest ref level is
  // attenuation − 40 dB with the preamp on (− 20 dB with it off). The shell
  // overwrites the echoed refLevelDbm with the requested one (see
  // spectrumAnalyzerSession.js buildEffective), so over HTTP only the analyzer
  // shows the clamp; the adapter's own return is checked directly.
  const res = await configure({ controls: { preamp: true, attenDb: 0 }, refLevelDbm: -20 });
  assert.equal(res.status, 200);
  assert.equal(res.body.controls.preamp, true);
  assert.equal(fake.state.refLevelDbm, -40);
  // ...so the difference reaches the user as a warning
  const warnings = async () =>
    (await listed()).find((d) => d.id === DEVICE_ID).status.warnings ?? [];
  const [warning, ...rest] = await warnings();
  assert.deepEqual(rest, []);
  assert.equal(warning?.id, 'ref-level-limited');
  // carriers between −40 and −20 dBm can clip: the plot is degraded
  assert.equal(warning.severity, 'warning');
  assert.match(warning.message, /−20 dBm .*0 dB attenuation.*preamp on.* −40 dBm/);
  assert.match(warning.message, /attenuation.*auto|auto.*attenuation/i);
  // a ref level the analyzer can take clears it
  await configure({ controls: { preamp: true, attenDb: 0 }, refLevelDbm: -50 });
  assert.deepEqual(await warnings(), []);
  // the default, auto attenuation, raises the attenuation instead of capping −20 dBm
  await configure({ controls: { preamp: true, attenDb: null }, refLevelDbm: -20 });
  assert.equal(fake.state.refLevelDbm, -20);
  assert.deepEqual(await warnings(), []);

  const other = await startFakeSsa();
  const adapter = createSpectrumAnalyzerAdapter(
    {
      id: `net:127.0.0.1:${other.port}`,
      transport: { kind: 'network', host: '127.0.0.1', port: other.port },
    },
    {}
  );
  const reported = [];
  adapter.onWarnings = (w) => reported.push(w);
  try {
    await adapter.open();
    const effective = await adapter.applyConfig({
      controls: { preamp: true, attenDb: 0 },
      refLevelDbm: -20,
    });
    assert.equal(effective.refLevelDbm, -40);
    assert.equal(reported.at(-1)?.[0]?.id, 'ref-level-limited');
    // with the preamp off and 10 dB the cap is −10 dBm; no preamp advice
    await adapter.applyConfig({ controls: { preamp: false, attenDb: 10 }, refLevelDbm: 0 });
    const [off] = reported.at(-1);
    assert.equal(off.severity, 'warning');
    assert.match(off.message, /0 dBm .*10 dB attenuation.* −10 dBm/);
    assert.doesNotMatch(off.message, /preamp/);
    // below the analyzer's floor: informational, the trace is unaffected
    await adapter.applyConfig({ controls: { preamp: false, attenDb: null }, refLevelDbm: -150 });
    const [low] = reported.at(-1);
    assert.equal(low.id, 'ref-level-limited');
    assert.equal(low.severity, 'info');
    assert.doesNotMatch(low.message, /preamp/);
    assert.match(low.message, /−150 dBm .* −100 dBm/);
  } finally {
    await adapter.close();
    await other.close();
  }
});

test('applyConfig: controls left out stay as they were', async () => {
  await configure({ controls: { attenDb: 20 } });
  const res = await configure({ controls: { preamp: false } });
  assert.equal(res.body.controls.attenDb, 20);
  assert.equal(res.body.controls.preamp, false);
});

test('applyConfig: a null attenuation means auto', async () => {
  const res = await configure({ controls: { attenDb: null } });
  assert.equal(fake.state.attenAuto, true);
  assert.equal(res.body.controls.attenDb, null);
});

test('applyConfig: resolved.sweepTimeMs is the analyzer sweep time', async () => {
  const res = await configure({});
  assert.equal(res.body.resolved.sweepTimeMs, 20);
});

test('applyConfig: the one-time setup is applied', async () => {
  assert.equal(fake.state.continuous, false);
  assert.equal(fake.state.traceMode, 'WRIT');
  assert.equal(fake.state.detector, 'POS');
  assert.equal(fake.state.vbwAuto, true);
  assert.equal(fake.state.sweepTimeAuto, true);
  const setups = fake.commands.filter(
    (c, i) => c === ':INIT:CONT ON' && fake.commands[i + 1] === ':TRAC1:MODE WRIT'
  ).length;
  assert.equal(setups, 1, 'setup runs once per open');
});

test('applyConfig: clearing the RBW returns the analyzer to auto', async () => {
  const set = await configure({ rbwHz: 10_000 });
  assert.equal(set.body.rbwHz, 10_000);
  assert.equal(fake.state.rbwAuto, false);
  const res = await configure({ rbwHz: null });
  assert.equal(res.status, 200);
  assert.equal(fake.state.rbwAuto, true);
  assert.equal(res.body.rbwHz, undefined);
  assert.equal(typeof res.body.resolved.rbwHz, 'number');
});

test('applyConfig: control values of the wrong type never reach the analyzer', async () => {
  await configure({ controls: { attenDb: 20, preamp: false } });
  const res = await configure({
    controls: { attenDb: '10\n*RST', preamp: 'yes' },
  });
  assert.equal(res.status, 200);
  assert.equal(fake.commands.some((c) => c.includes('*RST')), false);
  assert.equal(res.body.controls.attenDb, 20);
  assert.equal(res.body.controls.preamp, false);
  const odd = await configure({ controls: { attenDb: 200.4 } });
  assert.equal(odd.body.controls.attenDb, 51);
});

const waitFor = async (fn, ms = 5_000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    assert.ok(Date.now() < deadline, 'timed out waiting');
    await sleep(20);
  }
};
const statusOf = async () =>
  (await listed()).find((d) => d.id === DEVICE_ID)?.status?.status;
const getTrace = () => request('GET', `${DEVICE_PATH}/trace`);

test('sweeping: traces have the 751-point geometry with the carrier near bin 250', async (t) => {
  await configure({ startHz: 470_000_000, stopHz: 616_000_000 });
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  t.after(() => request('POST', `${DEVICE_PATH}/sweep/stop`));
  const { status, body } = await getTrace();
  assert.equal(status, 200);
  assert.equal(body.pointCount, 751);
  assert.equal(body.amplitudesDbm.length, 751);
  assert.ok(body.sweepId >= 1);
  const peak = Math.max(...body.amplitudesDbm.slice(248, 253));
  assert.ok(peak > -50, `carrier only reached ${peak}`);
});

test('sweeping: reconfiguring mid-sweep gives traces of the new span, no failure', async (t) => {
  await configure({ startHz: 470_000_000, stopHz: 616_000_000 });
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  t.after(() => request('POST', `${DEVICE_PATH}/sweep/stop`));
  await getTrace();
  const mark = fake.commands.length;
  for (const stopHz of [520, 540, 560, 580, 600]) {
    const res = await configure({ stopHz: stopHz * 1e6 });
    assert.equal(res.status, 200);
  }
  await waitFor(async () => (await getTrace()).body.stopHz === 600_000_000);
  assert.notEqual(await statusOf(), 'failed');

  // between :INIT:IMM and :TRAC:DATA? only *OPC? may arrive
  const log = fake.commands.slice(mark);
  let inSweep = false;
  for (const line of log) {
    if (line === ':INIT:IMM') inSweep = true;
    else if (line.startsWith(':TRAC:DATA?')) inSweep = false;
    else if (inSweep) assert.equal(line, '*OPC?', `"${line}" interleaved with a sweep`);
  }
});

function directAdapter(other, options) {
  return createSpectrumAnalyzerAdapter(
    {
      id: `net:127.0.0.1:${other.port}`,
      transport: { kind: 'network', host: '127.0.0.1', port: other.port },
    },
    {},
    options
  );
}

test('sweeping: a sweep slower than the reply timeout and its reported time still completes (2x bound)', async () => {
  // reports 0.8 s but takes 1.3 s. Only 2x sweep time + slack (1700 ms)
  // covers it; 1x + slack (900 ms), the slack alone (100 ms) and the reply
  // timeout (1000 ms) all fall short. Margins of 300 ms or more either way,
  // so coarse CI timers cannot blur them.
  const slow = await startFakeSsa({ sweepTimeS: 0.8, sweepOverrunS: 0.5 });
  const adapter = directAdapter(slow, { replyTimeoutMs: 1000, opcSlackMs: 100 });
  let fatal = 0;
  let failNow;
  const failed = new Promise((_, reject) => (failNow = reject));
  adapter.onFatal = (err) => {
    fatal++;
    failNow(err);
  };
  try {
    await adapter.open();
    await adapter.applyConfig({ startHz: 470e6, stopHz: 616e6 });
    const got = new Promise((resolve) => adapter.startSweep(resolve));
    const guard = new AbortController();
    const bound = sleep(5_000, null, { signal: guard.signal }).then(() => {
      throw new Error('no trace in 5s');
    });
    bound.catch(() => {});
    let trace;
    try {
      trace = await Promise.race([got, failed, bound]);
    } finally {
      guard.abort();
    }
    assert.equal(trace.length, 751);
    assert.equal(fatal, 0);
  } finally {
    await adapter.close();
    await slow.close();
  }
});

test('sweeping: starting twice does not start a second loop', async () => {
  const other = await startFakeSsa({ sweepTimeS: 0.05 });
  const adapter = directAdapter(other, {});
  try {
    await adapter.open();
    await adapter.applyConfig({ startHz: 470e6, stopHz: 616e6 });
    let traces = 0;
    await adapter.startSweep(() => traces++);
    await adapter.startSweep(() => traces++);
    await waitFor(() => traces >= 3);
    await adapter.stopSweep();
    await sleep(150);
    const count = (c) => other.commands.filter((l) => l === c).length;
    assert.ok(
      count(':INIT:IMM') <= count('*OPC?'),
      'INIT:IMM must never run ahead of its *OPC?'
    );
    assert.ok(count(':INIT:IMM') <= count(':TRAC:DATA? 1') + 1);
    const settled = traces;
    await sleep(150);
    assert.equal(traces, settled, 'no traces after stopSweep');
  } finally {
    await adapter.close();
    await other.close();
  }
});

// last: it leaves the shared device failed
test('sweeping: pulling the cable mid-sweep marks the device failed', async () => {
  await configure({ startHz: 470_000_000, stopHz: 616_000_000 });
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  await getTrace();
  fake.dropConnections();
  await waitFor(async () => (await statusOf()) === 'failed');
});
