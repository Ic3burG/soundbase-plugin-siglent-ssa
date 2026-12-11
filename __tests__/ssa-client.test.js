import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SsaClient,
  parseScpiNumber,
  parseTrace,
  isSupportedModel,
  probe,
} from '../driver/ssa-client.js';
import { startFakeSsa } from '../driver/fake-ssa.js';

async function withFake(fn, opts) {
  const fake = await startFakeSsa(opts);
  const client = new SsaClient({ host: '127.0.0.1', port: fake.port });
  try {
    await client.connect();
    await fn(client, fake);
  } finally {
    client.close();
    await fake.close();
  }
}

test('parseScpiNumber', () => {
  assert.equal(parseScpiNumber('4.700000000E+08'), 470000000);
  assert.equal(parseScpiNumber('9.91E37'), null);
  assert.equal(parseScpiNumber('abc'), null);
  assert.equal(parseScpiNumber(''), null);
  assert.equal(parseScpiNumber('  \t'), null);
  assert.equal(parseScpiNumber('0'), 0);
});

test('parseTrace', () => {
  const vals = Array.from({ length: 751 }, (_, i) => -90 - (i % 5));
  assert.equal(parseTrace(vals.join(',') + ',').length, 751);
  assert.throws(() => parseTrace(vals.slice(1).join(',')), /expected 751/);
  const bad = vals.map(String);
  bad[1] = 'x';
  assert.throws(() => parseTrace(bad.join(',')), /bad field "x"/);
});

test('isSupportedModel', () => {
  assert.equal(
    isSupportedModel({ manufacturer: 'Rigol', model: 'DSA815' }),
    false
  );
  assert.equal(
    isSupportedModel({ manufacturer: 'Siglent Technologies', model: 'SSA3021X' }),
    true
  );
});

test('identify against the fake', () =>
  withFake(async (client) => {
    const id = await client.identify();
    assert.equal(id.model, 'SSA3021X');
    assert.equal(id.serial, 'SSA3XFAKE00001');
    assert.equal(isSupportedModel(id), true);
  }));

test('write then query a setting', () =>
  withFake(async (client) => {
    await client.write(':SENS:FREQ:STAR 470000000');
    assert.equal(await client.number(':SENS:FREQ:STAR?'), 470e6);
  }));

test('sweep, opc, trace', () =>
  withFake(async (client) => {
    await client.write(':INIT:CONT OFF');
    await client.write(':INIT:IMM');
    await client.opc();
    const trace = await client.traceData();
    assert.equal(trace.length, 751);
    assert.equal(trace.indexOf(Math.max(...trace)), 250);
  }));

test('fake: *OPC? in continuous sweep never answers and hangs it, as the SSA3021X does', async () => {
  const fake = await startFakeSsa();
  const client = new SsaClient({ host: '127.0.0.1', port: fake.port, replyTimeoutMs: 150 });
  client.onFatal = () => {};
  try {
    await client.connect();
    assert.equal(fake.state.continuous, true);
    await assert.rejects(client.opc(), /no reply/);
    assert.equal(fake.hung, true);
    // every connection, until power-cycled
    const other = new SsaClient({ host: '127.0.0.1', port: fake.port, replyTimeoutMs: 150 });
    other.onFatal = () => {};
    await other.connect();
    await assert.rejects(other.query('*IDN?'), /no reply/);
    other.close();
  } finally {
    client.close();
    await fake.close();
  }
});

test('probe returns null for nothing listening', async () => {
  assert.equal(await probe({ host: '127.0.0.1', port: 1 }), null);
});

test('probe identifies the fake', async () => {
  const fake = await startFakeSsa();
  try {
    const id = await probe({ host: '127.0.0.1', port: fake.port });
    assert.equal(id.model, 'SSA3021X');
  } finally {
    await fake.close();
  }
});

test('a dropped connection rejects the pending query and fires onFatal once', () =>
  withFake(
    async (client, fake) => {
      let fatal = 0;
      client.onFatal = () => fatal++;
      await client.write(':INIT:IMM');
      const pending = client.query('*OPC?');
      await new Promise((r) => setTimeout(r, 50));
      fake.dropConnections();
      await assert.rejects(pending);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(fatal, 1);
    },
    { sweepTimeS: 10 }
  ));

test('close() is not fatal', async () => {
  const fake = await startFakeSsa();
  const client = new SsaClient({ host: '127.0.0.1', port: fake.port });
  await client.connect();
  let fatal = 0;
  client.onFatal = () => fatal++;
  client.close();
  await new Promise((r) => setTimeout(r, 50));
  await fake.close();
  assert.equal(fatal, 0);
});

test('a timed-out query is fatal: rejects, fires onFatal once, then not connected', () =>
  withFake(async (client) => {
    let fatal = 0;
    client.onFatal = () => fatal++;
    await assert.rejects(client.query('FOO?', { timeoutMs: 20 }), /no reply/);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fatal, 1);
    await assert.rejects(client.query('*IDN?'), /not connected/);
    await assert.rejects(client.write(':INIT:IMM'), /not connected/);
  }));

test('a timeout rejects every pending query', () =>
  withFake(async (client) => {
    client.onFatal = () => {};
    const a = client.query('FOO?', { timeoutMs: 20 });
    const b = client.query('BAR?', { timeoutMs: 5000 });
    await assert.rejects(a, /no reply/);
    await assert.rejects(b, /no reply/);
  }));

test('write on a dead socket rejects and fires onFatal', () =>
  withFake(async (client, fake) => {
    let fatal = 0;
    client.onFatal = () => fatal++;
    // a reply proves the fake has accepted the socket it is about to drop
    await client.identify();
    fake.dropConnections();
    await new Promise((r) => setTimeout(r, 50));
    await assert.rejects(client.write(':INIT:IMM'));
    assert.equal(fatal, 1);
  }));

test('connect twice throws', () =>
  withFake(async (client) => {
    await assert.rejects(client.connect(), /already connected/);
    assert.equal((await client.identify()).model, 'SSA3021X');
  }));

test('an oversized reply without a line end is fatal', () =>
  withFake(async (client, fake) => {
    const fatal = new Promise((resolve) => (client.onFatal = resolve));
    // a reply proves the fake has accepted the socket it writes to
    await client.identify();
    fake.sendOversizeLine();
    const err = await fatal;
    assert.match(err.message, /exceeded 1 MiB without a line end/);
    assert.match(err.message, /127\.0\.0\.1:/);
  }));

test('exclusive blocks never interleave', () =>
  withFake(async (client, fake) => {
    const block = (tag) =>
      client.exclusive(async () => {
        await client.write(`:SENS:FREQ:STAR ${tag}`);
        await new Promise((r) => setTimeout(r, 20));
        await client.query('*IDN?');
        await client.write(`:SENS:FREQ:STOP ${tag}`);
      });
    await Promise.all([block(1), block(2)]);
    await client.query('*IDN?'); // writes have no reply; this syncs the log
    fake.commands.pop();
    assert.deepEqual(fake.commands, [
      ':SENS:FREQ:STAR 1',
      '*IDN?',
      ':SENS:FREQ:STOP 1',
      ':SENS:FREQ:STAR 2',
      '*IDN?',
      ':SENS:FREQ:STOP 2',
    ]);
  }));

test('close() with a query pending rejects it, is not fatal, and never crashes', async () => {
  const fake = await startFakeSsa({ sweepTimeS: 10 });
  const client = new SsaClient({
    host: '127.0.0.1',
    port: fake.port,
    replyTimeoutMs: 80,
  });
  try {
    await client.connect();
    let fatal = 0;
    client.onFatal = () => fatal++;
    await client.write(':INIT:IMM');
    const pending = client.query('*OPC?');
    // queued behind the pending query, as an adapter's exclusive block would be
    const queued = client.exclusive(() => client.query('*IDN?'));
    await new Promise((r) => setTimeout(r, 20));
    client.close();
    await assert.rejects(pending, /connection closed/);
    await assert.rejects(queued, /connection closed|not connected/);
    // outlive replyTimeoutMs: a stray timer would throw here
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fatal, 0);
  } finally {
    client.close();
    await fake.close();
  }
});

test('a command with a line break or ";" is refused without killing the connection', () =>
  withFake(async (client, fake) => {
    let fatal = 0;
    client.onFatal = () => fatal++;
    const refusal = /refusing SCPI command containing a line break or ";"/;
    await assert.rejects(client.write(':SENS:FREQ:STAR 1\n*RST'), refusal);
    await assert.rejects(client.write(':SENS:FREQ:STAR 1;*RST'), refusal);
    await assert.rejects(client.query('*IDN?\r\n*RST'), refusal);
    assert.equal(fake.commands.some((c) => c.includes('*RST')), false);
    assert.equal((await client.identify()).model, 'SSA3021X');
    assert.equal(fatal, 0);
  }));
