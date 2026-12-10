// A fake SSA3021X for tests and for developing without the instrument.
// Speaks the SCPI subset in protocol.md over TCP. Replies are produced in
// order per connection, so a slow `*OPC?` holds back later replies, as the
// real instrument does.

import net from 'node:net';

const POINTS = 751;
const CARRIER_BIN = Math.round(750 / 3);

// 470000000 -> 4.700000000E+08 (C's %.9E)
const sci = (v) =>
  Number(v)
    .toExponential(9)
    .replace(/e([+-])(\d)$/, 'E$10$2')
    .replace(/e/, 'E');

export async function startFakeSsa({ port = 0, sweepTimeS = 0.02 } = {}) {
  const state = {
    idn: 'Siglent Technologies,SSA3021X,SSA3XFAKE00001,3.2.2.5.1R1',
    startHz: 470e6,
    stopHz: 616e6,
  };
  const commands = [];
  const sockets = new Set();
  const timers = new Set();
  let sweepStartedAt = 0;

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
    const [head, arg] = line.split(/\s+/, 2);
    const key = head.toUpperCase();
    switch (key) {
      case '*IDN?':
        return state.idn;
      case ':SENS:FREQ:STAR':
        state.startHz = Number(arg);
        return;
      case ':SENS:FREQ:STOP':
        state.stopHz = Number(arg);
        return;
      case ':SENS:FREQ:STAR?':
        return sci(state.startHz);
      case ':SENS:FREQ:STOP?':
        return sci(state.stopHz);
      case ':INIT:IMM':
        sweepStartedAt = Date.now();
        return;
      case '*OPC?': {
        const wait = sweepStartedAt + sweepTimeS * 1000 - Date.now();
        if (wait > 0) await sleep(wait);
        return '1';
      }
      case ':TRAC:DATA?':
        return trace();
      default:
        return;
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
          const reply = await handle(line);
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
    /** write 1 MiB + 1 byte with no line end, to test the client's cap */
    sendOversizeLine() {
      for (const s of sockets) s.write('x'.repeat(1_048_577));
    },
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
