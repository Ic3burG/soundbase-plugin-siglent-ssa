// Read, apply and verify the analyzer's settings. Knows nothing about SoundBase.

const onOff = (b) => (b ? 'ON' : 'OFF');

async function read(c) {
  return {
    startHz: await c.number(':SENS:FREQ:STAR?'),
    stopHz: await c.number(':SENS:FREQ:STOP?'),
    rbwHz: await c.number(':SENS:BWID:RES?'),
    rbwAuto: await c.bool(':SENS:BWID:RES:AUTO?'),
    vbwHz: await c.number(':SENS:BWID:VID?'),
    vbwAuto: await c.bool(':SENS:BWID:VID:AUTO?'),
    sweepTimeS: await c.number(':SENS:SWE:TIME?'),
    sweepTimeAuto: await c.bool(':SENS:SWE:TIME:AUTO?'),
    refLevelDbm: await c.number(':DISP:WIND:TRAC:Y:RLEV?'),
    attenDb: await c.number(':SENS:POW:RF:ATT?'),
    attenAuto: await c.bool(':SENS:POW:RF:ATT:AUTO?'),
    preamp: await c.bool(':SENS:POW:RF:GAIN:STAT?'),
    detector: (await c.query(':SENS:DET:TRAC1?')).toUpperCase(),
    traceMode: (await c.query(':TRAC1:MODE?')).toUpperCase(),
    continuous: await c.bool(':INIT:CONT?'),
  };
}

// Order matters: preamp, then attenuation, then ref level (the analyzer caps
// the ref level while the preamp is on and keeps the capped value after);
// continuous sweep last so nothing restarts mid-change. *OPC? may then wait
// out a whole sweep, so callers pass a timeout based on the sweep time.
async function apply(c, s, { opcTimeoutMs } = {}) {
  await c.write(`:SENS:FREQ:STAR ${s.startHz}`);
  await c.write(`:SENS:FREQ:STOP ${s.stopHz}`);
  await c.write(`:SENS:BWID:RES:AUTO ${onOff(s.rbwAuto)}`);
  if (!s.rbwAuto) await c.write(`:SENS:BWID:RES ${s.rbwHz}`);
  await c.write(`:SENS:BWID:VID:AUTO ${onOff(s.vbwAuto)}`);
  if (!s.vbwAuto) await c.write(`:SENS:BWID:VID ${s.vbwHz}`);
  await c.write(`:SENS:SWE:TIME:AUTO ${onOff(s.sweepTimeAuto)}`);
  if (!s.sweepTimeAuto && s.sweepTimeS > 0) {
    await c.write(`:SENS:SWE:TIME ${s.sweepTimeS}`);
  }
  await c.write(`:SENS:POW:RF:GAIN:STAT ${onOff(s.preamp)}`);
  await c.write(`:SENS:POW:RF:ATT:AUTO ${onOff(s.attenAuto)}`);
  if (!s.attenAuto) await c.write(`:SENS:POW:RF:ATT ${s.attenDb}`);
  await c.write(`:DISP:WIND:TRAC:Y:RLEV ${s.refLevelDbm}`);
  await c.write(`:SENS:DET:TRAC1 ${s.detector}`);
  await c.write(`:TRAC1:MODE ${s.traceMode}`);
  await c.write(`:INIT:CONT ${onOff(s.continuous)}`);
  await c.opc({ timeoutMs: opcTimeoutMs });
}

export const readState = (client) => client.exclusive(() => read(client));

export const applyState = (client, s, options) =>
  client.exclusive(() => apply(client, s, options));

const close = (a, b) => Math.abs(a - b) <= 1e-8 * Math.max(Math.abs(a), Math.abs(b), 1);

export function stateDifferences(expected, actual) {
  const out = [];
  const num = (label, e, a, unit) => {
    if (!close(e, a)) out.push(`${label}: expected ${e} ${unit}, analyzer has ${a} ${unit}`);
  };
  const flag = (label, e, a) => {
    if (e !== a) out.push(`${label}: expected ${e ? 'on' : 'off'}, analyzer has ${a ? 'on' : 'off'}`);
  };
  num('start frequency', expected.startHz, actual.startHz, 'Hz');
  num('stop frequency', expected.stopHz, actual.stopHz, 'Hz');
  flag('RBW auto', expected.rbwAuto, actual.rbwAuto);
  if (!expected.rbwAuto) num('RBW', expected.rbwHz, actual.rbwHz, 'Hz');
  flag('VBW auto', expected.vbwAuto, actual.vbwAuto);
  if (!expected.vbwAuto) num('VBW', expected.vbwHz, actual.vbwHz, 'Hz');
  flag('sweep time auto', expected.sweepTimeAuto, actual.sweepTimeAuto);
  if (!expected.sweepTimeAuto) num('sweep time', expected.sweepTimeS, actual.sweepTimeS, 's');
  flag('preamp', expected.preamp, actual.preamp);
  flag('attenuation auto', expected.attenAuto, actual.attenAuto);
  if (!expected.attenAuto) num('attenuation', expected.attenDb, actual.attenDb, 'dB');
  num('ref level', expected.refLevelDbm, actual.refLevelDbm, 'dBm');
  if (expected.detector !== actual.detector) {
    out.push(`detector: expected ${expected.detector}, analyzer has ${actual.detector}`);
  }
  if (expected.traceMode !== actual.traceMode) {
    out.push(`trace mode: expected ${expected.traceMode}, analyzer has ${actual.traceMode}`);
  }
  flag('continuous sweep', expected.continuous, actual.continuous);
  return out;
}

/** Apply, read back and compare; one retry. Returns what still differs. */
export function restoreState(client, s, options) {
  return client.exclusive(async () => {
    await apply(client, s, options);
    let diffs = stateDifferences(s, await read(client));
    if (diffs.length === 0) return diffs;
    await apply(client, s, options);
    diffs = stateDifferences(s, await read(client));
    return diffs;
  });
}

/** A snapshot with continuous sweep off was left by a stopped session. */
export const isLeftoverSnapshot = (s) => s.continuous === false;
