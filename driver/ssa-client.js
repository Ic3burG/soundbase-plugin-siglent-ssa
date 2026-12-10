// A line-oriented SCPI client for the Siglent SSA3021X (see protocol.md).
// Everything here is about the wire; nothing knows what SoundBase is.
//
// SCPI differs from a request/response protocol: writes get no reply, only
// queries (commands ending in `?`) do. So writes push no waiter.

import net from 'node:net';

const CONNECT_TIMEOUT_MS = 3_000;
const TRACE_POINTS = 751;

/** Parse a SCPI number; null for non-finite or the 9.9E37 "not a number". */
export function parseScpiNumber(text) {
  const v = Number(String(text).trim());
  if (!Number.isFinite(v) || Math.abs(v) >= 9.9e37) return null;
  return v;
}

/** `-90.1,-91.2,` -> [-90.1, -91.2]; throws unless `expected` points. */
export function parseTrace(reply, expected = TRACE_POINTS) {
  const fields = reply
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f !== '');
  const values = [];
  for (const field of fields) {
    const v = Number(field);
    if (!Number.isFinite(v)) {
      throw new Error(`trace: bad field "${field.slice(0, 32)}"`);
    }
    values.push(v);
  }
  if (values.length !== expected) {
    throw new Error(
      `trace: expected ${expected} points, got ${values.length}`
    );
  }
  return values;
}

export function isSupportedModel(identity) {
  return (
    /siglent/i.test(identity?.manufacturer ?? '') &&
    String(identity?.model ?? '').startsWith('SSA3021X')
  );
}

export class SsaClient {
  #socket = null;
  #buffered = '';
  #pending = [];
  #lock = Promise.resolve();

  constructor({ host, port, replyTimeoutMs = 5_000 }) {
    this.host = host;
    this.port = port;
    this.replyTimeoutMs = replyTimeoutMs;
    /** set by the adapter; called when the transport dies unprompted */
    this.onFatal = null;
  }

  async connect() {
    const socket = await new Promise((resolve, reject) => {
      const s = net.createConnection({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        s.destroy();
        reject(
          new Error(`${this.host}:${this.port} did not accept a connection in 3s`)
        );
      }, CONNECT_TIMEOUT_MS);
      s.once('connect', () => {
        clearTimeout(timer);
        s.setNoDelay(true);
        resolve(s);
      });
      s.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    this.#socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => this.#consume(chunk));

    let dead = false;
    const die = (err) => {
      if (dead) return;
      dead = true;
      const reason =
        err ?? new Error(`connection to ${this.host}:${this.port} closed`);
      for (const w of this.#pending.splice(0)) {
        clearTimeout(w.timer);
        w.reject(reason);
      }
      this.onFatal?.(reason);
    };
    socket.on('error', die);
    socket.on('close', () => die(null));
  }

  #consume(chunk) {
    this.#buffered += chunk;
    let index;
    while ((index = this.#buffered.indexOf('\n')) >= 0) {
      const line = this.#buffered.slice(0, index).trim();
      this.#buffered = this.#buffered.slice(index + 1);
      const waiter = this.#pending.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(line);
      }
    }
  }

  #send(cmd) {
    if (!this.#socket || this.#socket.destroyed) {
      throw new Error(`not connected to ${this.host}:${this.port}`);
    }
    this.#socket.write(`${cmd}\n`);
  }

  /** Send a command that has no reply. */
  async write(cmd) {
    this.#send(cmd);
  }

  /** Send a query and resolve with its one reply line. */
  query(cmd, { timeoutMs } = {}) {
    const ms = timeoutMs ?? this.replyTimeoutMs;
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        // drop the waiter so a late reply is not matched to the next query
        const i = this.#pending.indexOf(waiter);
        if (i >= 0) this.#pending.splice(i, 1);
        reject(new Error(`no reply to "${cmd}" within ${ms}ms`));
      }, ms);
      this.#pending.push(waiter);
      try {
        this.#send(cmd);
      } catch (err) {
        clearTimeout(waiter.timer);
        this.#pending.splice(this.#pending.indexOf(waiter), 1);
        reject(err);
      }
    });
  }

  async number(cmd) {
    const reply = await this.query(cmd);
    const v = parseScpiNumber(reply);
    if (v === null) throw new Error(`${cmd} -> not a number: "${reply}"`);
    return v;
  }

  async bool(cmd) {
    const reply = (await this.query(cmd)).toUpperCase();
    if (reply === '1' || reply === 'ON') return true;
    if (reply === '0' || reply === 'OFF') return false;
    throw new Error(`${cmd} -> not a boolean: "${reply}"`);
  }

  async opc({ timeoutMs } = {}) {
    const reply = await this.query('*OPC?', { timeoutMs });
    if (reply !== '1') throw new Error(`*OPC? -> "${reply}"`);
  }

  async identify() {
    const [manufacturer, model, serial, firmware] = (
      await this.query('*IDN?')
    )
      .split(',')
      .map((s) => s.trim());
    return { manufacturer, model, serial, firmware };
  }

  async traceData() {
    return parseTrace(await this.query(':TRAC:DATA? 1'));
  }

  /** FIFO async lock: blocks run one at a time, in call order. */
  exclusive(fn) {
    const run = this.#lock.then(fn);
    this.#lock = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  close() {
    this.onFatal = null; // a close we asked for is not a fatal error
    this.#socket?.destroy();
    this.#socket = null;
  }
}

/** Is there an SSA at this address? Never throws; always closes its socket. */
export async function probe({ host, port }) {
  const client = new SsaClient({ host, port, replyTimeoutMs: 2_000 });
  try {
    await client.connect();
    const identity = await client.identify();
    return identity.model ? identity : null;
  } catch {
    return null;
  } finally {
    client.close();
  }
}
