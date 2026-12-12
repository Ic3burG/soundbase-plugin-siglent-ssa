// A fake SSA3021X for tests and for developing without the instrument.
// Speaks the SCPI subset in protocol.md over TCP. Replies are produced in
// order per connection, so a slow `*OPC?` holds back later replies, as the
// real instrument does.

import net from 'node:net';
import { maxRefLevelDbm, modelLimits } from './ssa-models.js';

const POINTS = 751;
const CARRIER_BIN = Math.round(750 / 3);

// 470000000 -> 4.700000000E+08 (C's %.9E)
const sci = (v) =>
  Number(v)
    .toExponential(9)
    .replace(/e([+-])(\d)$/, 'E$10$2')
    .replace(/e/, 'E');

export async function startFakeSsa({
  port = 0,
  sweepTimeS = 0.02,
  sweepOverrunS = 0,
  // (state) => seconds: the sweep time the analyzer reports in auto sweep time
  autoSweepTimeS = null,
} = {}) {
  const state = {
    idn: 'Siglent Technologies,SSA3021X,SSA3XFAKE00001,3.2.2.5.1R1',
    startHz: 470e6,
    stopHz: 616e6,
    rbwHz: 100000,
    rbwAuto: true,
    vbwHz: 100000,
    vbwAuto: true,
    sweepTimeS,
    sweepTimeAuto: true,
    refLevelDbm: 0,
    attenDb: 10,
    attenAuto: true,
    preamp: false,
    detector: 'POS',
    traceMode: 'WRIT',
    continuous: true,
  };
  const limits = modelLimits('SSA3021X');
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const flag = (a) => /^(1|ON)$/i.test(a);
  const nearest = (v, list) =>
    list.reduce((b, x) => (Math.abs(x - v) < Math.abs(b - v) ? x : b));
  const refMax = () => maxRefLevelDbm(limits, state);
  // a lower ref ceiling pulls the ref level down; a higher one leaves it
  const capRef = () => (state.refLevelDbm = Math.min(state.refLevelDbm, refMax()));
  const freq = (v) => clamp(v, limits.minFrequencyHz, limits.maxFrequencyHz);
  // command -> [field, parse], applied by write(); setters may clamp
  const settings = {
    ':SENS:FREQ:STAR': ['startHz', (a) => freq(Number(a))],
    ':SENS:FREQ:STOP': ['stopHz', (a) => freq(Number(a))],
    ':SENS:BWID:RES': ['rbwHz', (a) => nearest(Number(a), limits.rbwHz)],
    ':SENS:BWID:RES:AUTO': ['rbwAuto', flag],
    ':SENS:BWID:VID': ['vbwHz', (a) => nearest(Number(a), limits.vbwHz)],
    ':SENS:BWID:VID:AUTO': ['vbwAuto', flag],
    ':SENS:SWE:TIME': ['sweepTimeS', Number],
    ':SENS:SWE:TIME:AUTO': ['sweepTimeAuto', flag],
    ':DISP:WIND:TRAC:Y:RLEV': [
      'refLevelDbm',
      (a) => clamp(Number(a), limits.minRefLevelDbm, refMax()),
    ],
    ':SENS:POW:RF:ATT': [
      'attenDb',
      (a) => {
        state.attenDb = clamp(Math.trunc(Number(a)), 0, limits.attenMaxDb);
        capRef();
        return state.attenDb;
      },
    ],
    ':SENS:POW:RF:ATT:AUTO': [
      'attenAuto',
      (a) => {
        state.attenAuto = flag(a);
        capRef();
        return state.attenAuto;
      },
    ],
    ':SENS:POW:RF:GAIN:STAT': [
      'preamp',
      (a) => {
        const on = flag(a);
        state.preamp = on;
        // turning the preamp on caps the ref level; turning it off keeps it
        capRef();
        return on;
      },
    ],
    ':SENS:DET:TRAC1': ['detector', (a) => a.toUpperCase()],
    ':TRAC1:MODE': ['traceMode', (a) => a.toUpperCase()],
    ':INIT:CONT': ['continuous', flag],
  };
  const rejected = new Set();
  const stuck = new Set();
  const garbled = new Map(); // query -> good replies still to send first
  const held = new Map();
  const commands = [];
  const sockets = new Set();
  const timers = new Set();
  // When the sweep in progress ends. Seen on the SSA3021X: :INIT:CONT OFF
  // lets the sweep in progress finish and *OPC? waits for it; in continuous
  // sweep *OPC? never answers and the command service stays hung (for every
  // connection) until the instrument is power-cycled. Assumed, not yet
  // checked on the instrument: a settings change restarts a continuous sweep
  // with the new settings, and :INIT:IMM during a sweep starts the next one
  // only after it (the pessimistic choice).
  let sweepEndsAt = 0;
  let hung = false;
  const sweepMs = () =>
    ((autoSweepTimeS && state.sweepTimeAuto ? autoSweepTimeS(state) : sweepTimeS) +
      sweepOverrunS) *
    1000;
  // a (re)started sweep replaces the one in progress
  const startSweep = () => {
    sweepEndsAt = Date.now() + sweepMs();
  };
  // :INIT:IMM queues behind a sweep in progress
  const queueSweep = () => {
    sweepEndsAt = Math.max(Date.now(), sweepEndsAt) + sweepMs();
  };

  const sleep = (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(() => {
        timers.delete(t);
        resolve();
      }, ms);
      timers.add(t);
    });

  const trace = () => {
    const out = [];
    for (let i = 0; i < POINTS; i++) {
      out.push(i === CARRIER_BIN ? -40 : -100 + ((i * 7) % 5) * 0.5);
    }
    return out.map((v) => v.toFixed(2)).join(',') + ',';
  };

  // returns a reply line, or undefined for commands that get none
  async function handle(line) {
    if (hung) return;
    const [head, arg] = line.split(/\s+/, 2);
    const key = head.toUpperCase();
    switch (key) {
      case '*IDN?':
        return state.idn;
      case ':INIT:IMM':
        queueSweep();
        return;
      case ':INIT:CONT': {
        const [field, parse] = settings[key];
        if (stuck.has(field) || rejected.delete(field)) return;
        const on = parse(arg ?? '');
        if (on && !state.continuous) startSweep();
        state[field] = on;
        return;
      }
      case '*OPC?': {
        if (state.continuous) {
          hung = true;
          return;
        }
        const wait = sweepEndsAt - Date.now();
        if (wait > 0) await sleep(wait);
        return '1';
      }
      case ':TRAC:DATA?':
        return trace();
      default: {
        if (settings[key]) {
          const [field, parse] = settings[key];
          if (stuck.has(field) || rejected.delete(field)) return;
          state[field] = parse(arg ?? '');
          if (state.continuous) startSweep();
          return;
        }
        if (key === ':SENS:SWE:TIME?' && autoSweepTimeS && state.sweepTimeAuto) {
          return sci(autoSweepTimeS(state));
        }
        if (key.endsWith('?') && settings[key.slice(0, -1)]) {
          const [field] = settings[key.slice(0, -1)];
          const v = state[field];
          if (typeof v === 'boolean') return v ? '1' : '0';
          return typeof v === 'number' ? sci(v) : String(v);
        }
        return;
      }
    }
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffered = '';
    let chain = Promise.resolve();
    socket.on('data', (chunk) => {
      buffered += chunk;
      let i;
      while ((i = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, i).trim();
        buffered = buffered.slice(i + 1);
        if (!line) continue;
        commands.push(line);
        chain = chain.then(async () => {
          let reply = await handle(line);
          const holdMs = held.get(line.toUpperCase());
          if (holdMs !== undefined) {
            held.delete(line.toUpperCase());
            await sleep(holdMs);
          }
          const q = line.toUpperCase();
          if (reply !== undefined && garbled.has(q)) {
            const skip = garbled.get(q);
            if (skip > 0) garbled.set(q, skip - 1);
            else {
              garbled.delete(q);
              reply = 'garbage';
            }
          }
          if (reply !== undefined && !socket.destroyed) {
            socket.write(`${reply}\n`);
          }
        });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    port: server.address().port,
    state,
    commands,
    /** the next write to this state field does nothing */
    rejectOnce(field) {
      rejected.add(field);
    },
    /** every write to this state field does nothing */
    rejectAlways(field) {
      stuck.add(field);
    },
    /** the next reply to this query (after `skip` good ones) is the line "garbage" */
    garbleOnce(query, skip = 0) {
      garbled.set(query.toUpperCase(), skip);
    },
    /** the next reply to this query comes `ms` late (and holds back later ones) */
    holdOnce(query, ms) {
      held.set(query.toUpperCase(), ms);
    },
    /** write 1 MiB + 1 byte with no line end, to test the client's cap */
    sendOversizeLine() {
      for (const s of sockets) s.write('x'.repeat(1_048_577));
    },
    /** true once a *OPC? in continuous sweep hung the command service */
    get hung() {
      return hung;
    },
    /** a single sweep with the current settings starts now (e.g. one left running) */
    startSweep,
    dropConnections() {
      for (const s of sockets) s.destroy();
    },
    async close() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
