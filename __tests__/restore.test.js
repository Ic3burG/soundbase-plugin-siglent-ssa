// Giving the analyzer back: the idle restore after stopSweep, and close().
// Driven directly (no shell) with a short idle delay and a capturing log.

import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { startFakeSsa } from '../driver/fake-ssa.js';
import { createSpectrumAnalyzerAdapter } from '../adapter.js';

const SB_SPAN = { startHz: 470e6, stopHz: 616e6 };

async function setup(t, { before, fakeOptions, options } = {}) {
  const fake = await startFakeSsa(fakeOptions);
  before?.(fake);
  const log = [];
  const adapter = createSpectrumAnalyzerAdapter(
    {
      id: `net:127.0.0.1:${fake.port}`,
      transport: { kind: 'network', host: '127.0.0.1', port: fake.port },
    },
    {},
    { idleRestoreMs: 50, log: (m) => log.push(m), ...options }
  );
  let fatal = 0;
  adapter.onFatal = () => fatal++;
  t.after(async () => {
    await adapter.close();
    // the SSA3021X hangs on *OPC? in continuous sweep: no path may send it
    assert.equal(fake.hung, false, 'a *OPC? in continuous sweep hung the analyzer');
    await fake.close();
  });
  await adapter.open();
  return { fake, adapter, log, fatals: () => fatal };
}

const userSpan = (fake) => {
  fake.state.startHz = 88e6;
  fake.state.stopHz = 108e6;
};

// resolves with the next trace delivered after the call
const nextTrace = (box) => new Promise((resolve) => (box.waiter = resolve));
const sweepInto = (box) => (values) => {
  box.count = (box.count ?? 0) + 1;
  const w = box.waiter;
  box.waiter = null;
  w?.(values);
};

const waitFor = async (fn, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (!fn()) {
    assert.ok(Date.now() < deadline, 'timed out waiting');
    await sleep(10);
  }
};

const count = (fake, line) => fake.commands.filter((c) => c === line).length;
// gives-back: :INIT:CONT ON not followed by the takeover's :TRAC1:MODE WRIT
const restores = (fake) =>
  fake.commands.filter(
    (c, i) => c === ':INIT:CONT ON' && fake.commands[i + 1] !== ':TRAC1:MODE WRIT'
  ).length;

test('stop restores after the idle delay', async (t) => {
  const { fake, adapter, log } = await setup(t, { before: userSpan });
  await adapter.applyConfig(SB_SPAN);
  const box = {};
  const got = nextTrace(box);
  await adapter.startSweep(sweepInto(box));
  await got;
  await adapter.stopSweep();
  await sleep(120);
  // under load the restore's ~40 round trips may still be finishing
  await waitFor(
    () => fake.state.continuous === true && fake.commands.at(-1) === ':INIT:CONT?'
  );
  assert.equal(fake.state.startHz, 88e6);
  assert.equal(fake.state.stopHz, 108e6);
  assert.deepEqual(log, []);
});

test('a restart inside the delay restores nothing', async (t) => {
  // a 300 ms delay keeps the restart well inside it on coarse (~15 ms) timers
  const { fake, adapter } = await setup(t, {
    before: userSpan,
    options: { idleRestoreMs: 300 },
  });
  await adapter.applyConfig(SB_SPAN);
  const box = {};
  await adapter.startSweep(sweepInto(box));
  await nextTrace(box);
  await adapter.stopSweep();
  await sleep(100);
  await adapter.startSweep(sweepInto(box));
  // past the delay: a timer the restart failed to cancel would have fired
  await sleep(450);
  assert.equal(fake.state.startHz, 470e6);
  assert.equal(fake.state.stopHz, 616e6);
  assert.equal(fake.state.continuous, false);
  assert.equal(restores(fake), 0);
});

test("start after an idle restore re-applies SoundBase's config", async (t) => {
  const { fake, adapter } = await setup(t, { before: userSpan });
  await adapter.applyConfig(SB_SPAN);
  const box = {};
  await adapter.startSweep(sweepInto(box));
  await nextTrace(box);
  await adapter.stopSweep();
  await waitFor(() => fake.state.continuous === true);
  assert.equal(fake.state.startHz, 88e6);

  const got = nextTrace(box);
  await adapter.startSweep(sweepInto(box));
  await got;
  assert.equal(fake.state.startHz, 470e6);
  assert.equal(fake.state.stopHz, 616e6);
  assert.equal(fake.state.continuous, false);
  // the trace was taken after the re-apply, not left over from before
  const lastStop = fake.commands.lastIndexOf(':SENS:FREQ:STOP 616000000');
  const lastTrace = fake.commands.lastIndexOf(':TRAC:DATA? 1');
  assert.ok(lastStop >= 0 && lastStop < lastTrace);
});

test('front-panel changes made while idle are kept', async (t) => {
  const { fake, adapter } = await setup(t, { before: userSpan });
  await adapter.applyConfig({ ...SB_SPAN, refLevelDbm: -10 });
  const box = {};
  await adapter.startSweep(sweepInto(box));
  await nextTrace(box);
  await adapter.stopSweep();
  // the restore ends by reading the settings back; touching the front panel
  // before that read would look like a setting that didn't come back
  await waitFor(
    () => fake.state.continuous === true && fake.commands.at(-1) === ':INIT:CONT?'
  );
  assert.equal(fake.state.refLevelDbm, 0);

  fake.state.refLevelDbm = -30; // the user, at the front panel
  const got = nextTrace(box);
  await adapter.startSweep(sweepInto(box));
  await got;
  assert.equal(fake.state.refLevelDbm, -10);
  await adapter.close();
  assert.equal(fake.state.refLevelDbm, -30);
  assert.equal(fake.state.startHz, 88e6);
  assert.equal(fake.state.continuous, true);
});

test('applyConfig while restored applies for real and re-arms the idle timer', async (t) => {
  const { fake, adapter } = await setup(t, { before: userSpan });
  await adapter.applyConfig(SB_SPAN);
  await adapter.stopSweep();
  await waitFor(() => fake.state.continuous === true);

  const eff = await adapter.applyConfig({ startHz: 500e6, stopHz: 600e6 });
  assert.equal(eff.startHz, 500e6);
  assert.equal(eff.stopHz, 600e6);
  assert.equal(fake.state.continuous, false);
  assert.equal(fake.state.startHz, 500e6);
  // not sweeping, so the analyzer is given back again
  await waitFor(() => fake.state.continuous === true);
  assert.equal(fake.state.startHz, 88e6);
});

test('close before the idle timer restores once and the timer is cancelled', async (t) => {
  const { fake, adapter, log } = await setup(t, { before: userSpan });
  await adapter.applyConfig(SB_SPAN);
  const box = {};
  await adapter.startSweep(sweepInto(box));
  await nextTrace(box);
  await adapter.stopSweep();
  await adapter.close();
  assert.equal(fake.state.startHz, 88e6);
  const after = fake.commands.length;
  await sleep(120);
  assert.equal(restores(fake), 1);
  assert.equal(fake.commands.length, after, 'nothing written after close');
  assert.deepEqual(log, []);
});

test('close twice restores once', async (t) => {
  const { fake, adapter } = await setup(t, { before: userSpan });
  await adapter.applyConfig(SB_SPAN);
  await Promise.all([adapter.close(), adapter.close()]);
  await adapter.close();
  assert.equal(restores(fake), 1);
  assert.equal(fake.state.startHz, 88e6);
});

test('leftover snapshot only resumes sweeping', async (t) => {
  const { fake, adapter } = await setup(t, {
    before: (f) => {
      f.state.continuous = false;
      f.state.startHz = 470e6;
      f.state.stopHz = 616e6;
    },
  });
  await adapter.applyConfig({ startHz: 500e6, stopHz: 600e6 });
  await adapter.close();
  assert.equal(fake.state.continuous, true);
  assert.equal(fake.state.startHz, 500e6);
  assert.equal(fake.state.stopHz, 600e6);
});

test('restore mismatch is logged and close still completes', async (t) => {
  const { fake, adapter, log } = await setup(t);
  await adapter.applyConfig({ ...SB_SPAN, refLevelDbm: -20 });
  fake.rejectAlways('refLevelDbm');
  await adapter.close();
  const lines = log.filter((l) => /restore incomplete: ref level/.test(l));
  assert.equal(lines.length, 1, `log: ${JSON.stringify(log)}`);
  assert.equal(fake.state.continuous, true);
  assert.equal(adapter.client, null, 'socket closed');
});

test('pulled cable: close() resolves without writing', async (t) => {
  const { fake, adapter, fatals } = await setup(t);
  await adapter.applyConfig(SB_SPAN);
  const box = {};
  await adapter.startSweep(sweepInto(box));
  await nextTrace(box);
  fake.dropConnections();
  await waitFor(() => fatals() === 1);
  const before = fake.commands.length;
  await adapter.close();
  await sleep(120);
  assert.equal(fake.commands.length, before);
  assert.equal(fatals(), 1);
});

test('a reclaim that fails part-way still gives the analyzer back on close', async (t) => {
  const { fake, adapter } = await setup(t, { before: userSpan });
  await adapter.applyConfig(SB_SPAN);
  await adapter.stopSweep();
  await waitFor(
    () => fake.state.continuous === true && fake.commands.at(-1) === ':INIT:CONT?'
  );
  // the reclaim's snapshot reads :INIT:CONT? fine; its apply's check of
  // single sweep (after the analyzer was switched) answers garbage
  fake.garbleOnce(':INIT:CONT?', 1);
  await assert.rejects(adapter.startSweep(() => {}));
  assert.equal(fake.state.continuous, false);
  await adapter.close();
  assert.equal(fake.state.continuous, true);
  assert.equal(fake.state.startHz, 88e6);
  assert.equal(fake.state.stopHz, 108e6);
});

test('a first apply that fails part-way is still given back by the idle timer', async (t) => {
  const { fake, adapter } = await setup(t, { before: userSpan });
  // the apply's final check of single sweep answers garbage
  fake.garbleOnce(':INIT:CONT?');
  await assert.rejects(adapter.applyConfig(SB_SPAN));
  assert.equal(fake.state.continuous, false);
  await waitFor(
    () => fake.state.continuous === true && fake.commands.at(-1) === ':INIT:CONT?'
  );
  assert.equal(fake.state.startHz, 88e6);
  assert.equal(fake.state.stopHz, 108e6);
});

test('a reclaim that fails part-way is given back by the idle timer', async (t) => {
  const { fake, adapter } = await setup(t, { before: userSpan });
  await adapter.applyConfig(SB_SPAN);
  await adapter.stopSweep();
  await waitFor(
    () => fake.state.continuous === true && fake.commands.at(-1) === ':INIT:CONT?'
  );
  fake.garbleOnce(':INIT:CONT?', 1);
  await assert.rejects(adapter.startSweep(() => {}));
  await waitFor(
    () => fake.state.continuous === true && fake.commands.at(-1) === ':INIT:CONT?'
  );
  assert.equal(fake.state.startHz, 88e6);
  assert.equal(fake.state.stopHz, 108e6);
});

test('apply and restore never wait on a user sweep longer than the reply timeout', async (t) => {
  // a 0.4 s user sweep and replies that time out after 150 ms: taking over
  // and giving back must not wait on the sweep at all
  const { fake, adapter, log, fatals } = await setup(t, {
    before: userSpan,
    fakeOptions: { sweepTimeS: 0.4 },
    options: { replyTimeoutMs: 150, opcSlackMs: 200 },
  });
  await adapter.applyConfig(SB_SPAN);
  assert.equal(fake.state.continuous, false);
  await waitFor(
    () => fake.state.continuous === true && fake.commands.at(-1) === ':INIT:CONT?'
  );
  assert.equal(fake.state.startHz, 88e6);
  assert.equal(fake.state.stopHz, 108e6);
  assert.equal(fatals(), 0);
  assert.deepEqual(log, []);
});

test('a restore that throws still turns continuous sweep back on', async (t) => {
  // a snapshot value the client refuses to send makes restoreState throw
  // before it reaches :INIT:CONT ON
  const { fake, adapter, log } = await setup(t, {
    before: (f) => {
      userSpan(f);
      f.state.detector = 'POS;X';
    },
  });
  await adapter.applyConfig(SB_SPAN);
  assert.equal(fake.state.continuous, false);
  await adapter.close();
  assert.equal(fake.state.continuous, true);
  assert.ok(log.some((l) => /restore failed/.test(l)), JSON.stringify(log));
});

test('a throwing onFatal is logged, not thrown', async (t) => {
  const { fake, adapter, log } = await setup(t);
  await adapter.applyConfig(SB_SPAN);
  adapter.onFatal = () => {
    throw new Error('shell bug');
  };
  fake.dropConnections();
  await waitFor(() => log.some((l) => /onFatal threw: shell bug/.test(l)));
});

test('taking over a long sweep left running does not wait for it', async (t) => {
  // 30 Hz over 146 MHz: ~49 s per sweep here (19 minutes on the analyzer),
  // left running in single sweep by a session that never gave it back
  const { fake, adapter, fatals } = await setup(t, {
    fakeOptions: {
      autoSweepTimeS: (st) =>
        st.rbwAuto ? 0.02 : ((st.stopHz - st.startHz) / st.rbwHz ** 2) * 0.0003,
    },
    options: { maxSweepTimeMs: 200, opcSlackMs: 200 },
    before: (f) => {
      f.state.continuous = false;
      f.state.startHz = 470e6;
      f.state.stopHz = 616e6;
      f.state.rbwAuto = false;
      f.state.rbwHz = 30;
      f.startSweep();
    },
  });
  const t0 = Date.now();
  const effective = await adapter.applyConfig({ ...SB_SPAN, rbwHz: 30 });
  assert.equal(effective.rbwHz, 1000);
  const box = {};
  await adapter.startSweep(sweepInto(box));
  await nextTrace(box);
  assert.ok(Date.now() - t0 < 2000, `first trace after ${Date.now() - t0} ms`);
  assert.equal(fatals(), 0);
});
