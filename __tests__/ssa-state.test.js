import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SsaClient } from '../driver/ssa-client.js';
import { startFakeSsa } from '../driver/fake-ssa.js';
import { modelLimits } from '../driver/ssa-models.js';
import {
  readState,
  applyState,
  stateDifferences,
  restoreState,
  isLeftoverSnapshot,
} from '../driver/ssa-state.js';

async function withFake(fn) {
  const fake = await startFakeSsa();
  const client = new SsaClient({ host: '127.0.0.1', port: fake.port });
  try {
    await client.connect();
    await fn(client, fake);
  } finally {
    client.close();
    await fake.close();
  }
}

const { idn, ...initial } = (await (async () => {
  const f = await startFakeSsa();
  const s = { ...f.state };
  await f.close();
  return s;
})());

test('readState on a fresh fake matches its state', () =>
  withFake(async (client) => {
    assert.deepEqual(await readState(client), initial);
  }));

test('applyState writes in the safe order, continuous last', () =>
  withFake(async (client, fake) => {
    const s = await readState(client);
    fake.commands.length = 0;
    await applyState(client, { ...s, rbwAuto: false, attenAuto: false });
    await readState(client); // a query: every write before it has landed
    const at = (p) => fake.commands.findIndex((c) => c.startsWith(p));
    assert.ok(at(':SENS:POW:RF:GAIN:STAT') < at(':SENS:POW:RF:ATT'));
    assert.ok(at(':SENS:POW:RF:ATT') < at(':DISP:WIND:TRAC:Y:RLEV'));
    assert.ok(at(':TRAC1:MODE') < at(':INIT:CONT'));
    const writes = fake.commands.filter((c) => !c.endsWith('?'));
    assert.equal(writes.at(-1).startsWith(':INIT:CONT'), true);
    // never *OPC?: in continuous sweep the SSA3021X hangs on it
    assert.equal(fake.commands.includes('*OPC?'), false);
  }));

test('ref level cap follows attenuation and preamp; preamp off keeps it', () =>
  withFake(async (client) => {
    const s = await readState(client);
    const ref = async () => (await readState(client)).refLevelDbm;
    const manual = (attenDb) => ({ ...s, attenAuto: false, attenDb });
    // manual attenuation: preamp on allows attenuation − 40, off allows − 20
    await applyState(client, { ...manual(0), preamp: true, refLevelDbm: -20 });
    assert.equal(await ref(), -40);
    await applyState(client, { ...manual(0), preamp: false, refLevelDbm: -20 });
    assert.equal(await ref(), -20);
    await applyState(client, { ...manual(20), preamp: true, refLevelDbm: 0 });
    assert.equal(await ref(), -20);
    await applyState(client, { ...manual(10), preamp: false, refLevelDbm: 30 });
    assert.equal(await ref(), -10);
    // auto attenuation: up to +10 dBm with the preamp on, +30 with it off
    await applyState(client, { ...s, attenAuto: true, preamp: true, refLevelDbm: -20 });
    assert.equal(await ref(), -20);
    await applyState(client, { ...s, attenAuto: true, preamp: true, refLevelDbm: 30 });
    assert.equal(await ref(), 10);
    await applyState(client, { ...s, attenAuto: true, preamp: false, refLevelDbm: 30 });
    assert.equal(await ref(), 30);
    // turning the preamp on caps it; turning it off again keeps the capped value
    await applyState(client, { ...manual(0), preamp: false, refLevelDbm: -20 });
    await client.write(':SENS:POW:RF:GAIN:STAT ON');
    assert.equal(await ref(), -40);
    await client.write(':SENS:POW:RF:GAIN:STAT OFF');
    assert.equal(await ref(), -40);
  }));

test('fake clamps and snaps', () =>
  withFake(async (client) => {
    const s = await readState(client);
    await applyState(client, {
      ...s,
      startHz: 1,
      stopHz: 9e9,
      rbwAuto: false,
      rbwHz: 120,
      attenAuto: false,
      attenDb: 99.4,
    });
    const r = await readState(client);
    assert.equal(r.startHz, 9000);
    assert.equal(r.stopHz, 2_100_000_000);
    assert.equal(r.rbwHz, 100);
    assert.equal(r.attenDb, 51);
  }));

test('restoreState retries once after a rejected write', () =>
  withFake(async (client, fake) => {
    const s = await readState(client);
    const want = { ...s, refLevelDbm: -20 };
    fake.rejectOnce('refLevelDbm');
    assert.deepEqual(await restoreState(client, want), []);
    assert.equal((await readState(client)).refLevelDbm, -20);
  }));

test('restoreState reports a value rejected twice', () =>
  withFake(async (client, fake) => {
    const s = await readState(client);
    fake.rejectAlways('refLevelDbm');
    const diffs = await restoreState(client, { ...s, refLevelDbm: -20 });
    assert.equal(diffs.length, 1);
    assert.match(diffs[0], /ref level/);
  }));

test('stateDifferences ignores manual values while auto is on', () => {
  const a = { ...initial, rbwAuto: true, rbwHz: 100 };
  const b = { ...a, rbwHz: 300 };
  assert.deepEqual(stateDifferences(a, b), []);
  assert.deepEqual(
    stateDifferences({ ...a, refLevelDbm: -20 }, { ...a, refLevelDbm: -40 }),
    ['ref level: expected -20 dBm, analyzer has -40 dBm']
  );
});

test('isLeftoverSnapshot', () => {
  assert.equal(isLeftoverSnapshot({ continuous: false }), true);
  assert.equal(isLeftoverSnapshot({ continuous: true }), false);
});

test('modelLimits', () => {
  assert.equal(modelLimits('SSA3021X').maxFrequencyHz, 2_100_000_000);
  assert.throws(() => modelLimits('XYZ'), /unsupported model XYZ/);
  // the same prefix isSupportedModel accepts
  assert.equal(modelLimits('SSA3021X Plus').maxFrequencyHz, 2_100_000_000);
  assert.throws(() => modelLimits('SSA3032X'), /unsupported model/);
});
