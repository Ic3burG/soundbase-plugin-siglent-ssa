// A line-oriented SCPI client for the Siglent SSA3021X (see protocol.md).
// Everything here is about the wire; nothing knows what SoundBase is.
//
// SCPI differs from a request/response protocol: writes get no reply, only
// queries (commands ending in `?`) do. So writes push no waiter.

import net from 'node:net';

const CONNECT_TIMEOUT_MS = 3_000;
const TRACE_POINTS = 751;
const MAX_BUFFER = 1_048_576; // 1 MiB without a line end

/** Parse a SCPI number; null for empty, non-finite or the 9.9E37 "not a number". */
export function parseScpiNumber(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return null; // Number('') would be 0
  const v = Number(trimmed);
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

// Defense in depth: one command per line, so a stray value cannot smuggle in
// a second command. Rejects only the call; the connection is unaffected.
const isSafeCommand = (cmd) => !/[\n\r;]/.test(cmd);
const unsafeCommand = () =>
  new Error('refusing SCPI command containing a line break or ";"');

export class SsaClient {
  #socket = null;
  #buffered = '';
  #pending = [];
  #lock = Promise.resolve();
  #dead = false;

  constructor({ host, port, replyTimeoutMs = 5_000 }) {
    this.host = host;
    this.port = port;
    this.replyTimeoutMs = replyTimeoutMs;
    /** set by the adapter; called when the transport dies unprompted */
    this.onFatal = null;
  }

  /** true while the socket is up and has not failed or been closed */
  get connected() {
    return this.#socket !== null && !this.#dead;
  }

  async connect() {
    if (this.#socket) throw new Error('already connected');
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
        // a pulled cable shows up as a dead socket even while nothing is sent
        s.setKeepAlive(true, 5_000);
        resolve(s);
      });
      s.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    this.#socket = socket;
    this.#dead = false;
    this.#buffered = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => this.#consume(chunk));
    socket.on('error', (err) => this.#fail(socket, err));
    socket.on('close', () => this.#fail(socket, null));
  }

  // One path for every way the transport can die or lose sync: drop the
  // socket, reject everything in flight, tell the adapter exactly once.
  #fail(socket, err) {
    if (!socket || socket !== this.#socket || this.#dead) return;
    this.#dead = true;
    this.#socket = null;
    socket.destroy();
    const reason =
      err ?? new Error(`connection to ${this.host}:${this.port} closed`);
    for (const w of this.#pending.splice(0)) {
      clearTimeout(w.timer);
      w.reject(reason);
    }
    this.onFatal?.(reason);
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
    if (this.#buffered.length > MAX_BUFFER) {
      this.#fail(
        this.#socket,
        new Error(
          `reply from ${this.host}:${this.port} exceeded 1 MiB without a line end`
        )
      );
    }
  }

  #send(cmd) {
    const socket = this.#socket;
    if (!socket || socket.destroyed || !socket.writable) {
      return Promise.reject(
        new Error(`not connected to ${this.host}:${this.port}`)
      );
    }
    return new Promise((resolve, reject) => {
      socket.write(`${cmd}\n`, (err) => {
        if (err) {
          this.#fail(socket, err);
          reject(err);
        } else resolve();
      });
    });
  }

  /** Send a command that has no reply. */
  write(cmd) {
    if (!isSafeCommand(cmd)) return Promise.reject(unsafeCommand());
    return this.#send(cmd);
  }

  /** Send a query and resolve with its one reply line. */
  query(cmd, { timeoutMs } = {}) {
    if (!isSafeCommand(cmd)) return Promise.reject(unsafeCommand());
    const ms = timeoutMs ?? this.replyTimeoutMs;
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        // A missed reply leaves the stream out of step with our queue, so
        // the connection cannot be trusted any more: fail it outright.
        this.#fail(
          this.#socket,
          new Error(`no reply to "${cmd}" within ${ms}ms`)
        );
      }, ms);
      this.#pending.push(waiter);
      this.#send(cmd).catch((err) => {
        const i = this.#pending.indexOf(waiter);
        if (i >= 0) {
          this.#pending.splice(i, 1);
          clearTimeout(waiter.timer);
          reject(err);
        }
      });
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
    const socket = this.#socket;
    this.#socket = null;
    for (const w of this.#pending.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error('connection closed'));
    }
    socket?.destroy();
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
