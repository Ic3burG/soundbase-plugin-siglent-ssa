// SoundBase adapter for the Siglent SSA3021X. Knows the contract; the SCPI
// wording lives in driver/.

import { SsaClient, probe, isSupportedModel } from './driver/ssa-client.js';
import { readState } from './driver/ssa-state.js';
import { modelLimits } from './driver/ssa-models.js';

// Must be a deviceTypeId declared in soundbase-plugin.json (a test asserts it).
export const PRODUCT = 'plugin:siglent-ssa/ssa3021x';
export const POINT_COUNT = 751;
export const IDLE_RESTORE_MS = 10_000;

const DEFAULT_PORT = 5025;

/** Devices currently open, by id. Discovery returns these without probing. */
const openDevices = new Map();

const deviceFor = (host, port, model) => ({
  id: `net:${host}:${port}`,
  name: `${model} (${host})`,
  product: PRODUCT,
  transport: { kind: 'network', host, port },
});

/** "192.168.1.50, 192.168.1.51:5026" -> [{host, port}, ...] */
function parseAddresses(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [host, port] = entry.split(':');
      return { host, port: Number(port) || DEFAULT_PORT };
    });
}

/**
 * Analyzers reachable right now. Quiet: an address with nothing on it is a
 * normal result. An address that is already open is not probed, because the
 * analyzer serves one SCPI session at a time.
 */
export async function discoverDevices(pluginConfig = {}) {
  const found = await Promise.all(
    parseAddresses(pluginConfig.addresses).map(async ({ host, port }) => {
      const open = openDevices.get(`net:${host}:${port}`);
      if (open) return open;
      const identity = await probe({ host, port });
      if (!identity || !isSupportedModel(identity)) return null;
      return deviceFor(host, port, identity.model);
    })
  );
  return found.filter(Boolean);
}

export function createSpectrumAnalyzerAdapter(device, pluginConfig, options = {}) {
  return new SsaAdapter(device, pluginConfig, options);
}

// The shell hands back a device it knows only by id (and any host-side config),
// so the address comes from there, never from this machine.
function addressOf(device) {
  const config = device.config ?? {};
  if (config.host) {
    return { host: config.host, port: Number(config.port) || DEFAULT_PORT };
  }
  const match = /^net:([^:]+)(?::(\d+))?$/.exec(device.id ?? '');
  if (match) return { host: match[1], port: Number(match[2]) || DEFAULT_PORT };
  throw new Error(`device ${device.id} has no address`);
}

class SsaAdapter {
  constructor(device, pluginConfig, options) {
    const { host, port } = addressOf(device);
    this.device = device;
    this.host = host;
    this.port = port;
    this.options = {
      idleRestoreMs: IDLE_RESTORE_MS,
      log: (m) => console.error('[siglent-ssa] ' + m),
      opcSlackMs: 5000,
      replyTimeoutMs: undefined,
      ...options,
    };
    this.client = null;
    this.limits = null;
    this.snapshot = null;
    /** assigned by the shell; called when the transport dies unprompted */
    this.onFatal = null;
    this.#loop = null;
    this.#fatalReported = false;
  }

  /** true while a sweep loop is running */
  get sweeping() {
    return this.#loop !== null;
  }

  #loop;
  #fatalReported;

  async open() {
    this.#fatalReported = false;
    const client = new SsaClient({
      host: this.host,
      port: this.port,
      ...(this.options.replyTimeoutMs !== undefined && {
        replyTimeoutMs: this.options.replyTimeoutMs,
      }),
    });
    try {
      await client.connect();
    } catch {
      throw new Error(
        `could not reach ${this.host}:${this.port} — check the analyzer is on and LAN is enabled`
      );
    }
    let identity;
    try {
      identity = await client.identify();
      if (!isSupportedModel(identity)) {
        throw new Error(
          `${this.host}:${this.port} is a ${identity.manufacturer} ${identity.model}, not an SSA3021X`
        );
      }
      this.limits = modelLimits(identity.model);
      this.snapshot = await readState(client);
    } catch (err) {
      client.close();
      throw err;
    }

    this.client = client;
    client.onFatal = (err) => this.#fatal(err);
    openDevices.set(this.device.id, this.device);

    const l = this.limits;
    return {
      capabilities: {
        minFrequencyHz: l.minFrequencyHz,
        maxFrequencyHz: l.maxFrequencyHz,
        rbwHz: l.rbwHz,
        minRefLevelDbm: l.minRefLevelDbm,
        maxRefLevelDbm: l.maxRefLevelDbm,
        controls: [
          {
            id: 'preamp',
            type: 'checkbox',
            label: 'Preamp',
            default: true,
            help: 'Lowers the noise floor from about −101 to −110 dBm. Turn off near strong transmitters.',
          },
          {
            id: 'attenDb',
            type: 'number',
            label: 'Input attenuation',
            unit: 'dB',
            default: null,
            min: 0,
            max: l.attenMaxDb,
            step: l.attenStepDb,
            help: 'Empty = auto. Raise it if strong local transmitters overload the analyzer.',
          },
        ],
      },
      identity: {
        manufacturer: identity.manufacturer,
        model: identity.model,
        serial: identity.serial,
        firmware: identity.firmware,
      },
    };
  }

  async applyConfig(cfg = {}) {
    const prev = this.desired ?? { controls: {} };
    const desired = { ...prev, controls: { ...prev.controls } };
    // Values are untrusted (shared project config) and end up in SCPI text:
    // anything that is not the expected type is treated as absent.
    for (const key of ['startHz', 'stopHz', 'refLevelDbm']) {
      if (Number.isFinite(cfg[key])) desired[key] = cfg[key];
    }
    // The shell sends its full desired state each call, so a missing rbwHz
    // means the user cleared it: back to auto.
    desired.rbwHz = Number.isFinite(cfg.rbwHz) ? cfg.rbwHz : undefined;
    const ctl = cfg.controls && typeof cfg.controls === 'object' ? cfg.controls : {};
    if (typeof ctl.preamp === 'boolean') desired.controls.preamp = ctl.preamp;
    if (ctl.attenDb === null || Number.isFinite(ctl.attenDb)) {
      desired.controls.attenDb =
        ctl.attenDb === null
          ? null
          : Math.min(
              this.limits.attenMaxDb,
              Math.max(
                0,
                Math.round(ctl.attenDb / this.limits.attenStepDb) * this.limits.attenStepDb
              )
            );
    }
    return this.#apply(desired);
  }

  /**
   * One sweep per cycle, in a loop rather than a timer: a slow analyzer must
   * not pile up overlapping sweeps on its single session. The lock is held
   * only for the three SCPI steps, so applyConfig slots in between cycles and
   * the analyzer never sees a setting change between INIT and the trace read.
   */
  async startSweep(onTrace) {
    if (this.#loop) return;
    // Task 7: cancel the idle-restore timer here.
    const loop = {};
    this.#loop = loop;
    const c = this.client;
    (async () => {
      while (this.#loop === loop) {
        let values;
        try {
          values = await c.exclusive(async () => {
            const sweepTimeMs = this.effective?.resolved?.sweepTimeMs ?? 0;
            await c.write(':INIT:IMM');
            await c.opc({ timeoutMs: sweepTimeMs * 2 + this.options.opcSlackMs });
            return c.traceData();
          });
        } catch (err) {
          // a close or stop we asked for rejects pending queries; not a fault
          if (this.#loop !== loop) return;
          this.#loop = null;
          this.#fatal(err);
          return;
        }
        if (this.#loop !== loop) return;
        try {
          onTrace(values);
        } catch (err) {
          this.options.log(`onTrace threw: ${err?.message ?? err}`);
        }
      }
    })();
  }

  async stopSweep() {
    this.#loop = null;
    // Task 7: start the idle-restore timer here.
  }

  // Completed in Task 7 (idle restore).
  async close() {
    this.#loop = null;
    this.#unregister();
    this.client?.close();
    this.client = null;
  }

  /**
   * Write the merged desired config, read everything back, and return the
   * effective configuration. Also the path Task 7 uses to re-apply after an
   * idle restore. One exclusive block: the client lock is not reentrant.
   */
  #apply(desired) {
    const c = this.client;
    const l = this.limits;
    const clamp = (v) => Math.min(l.maxFrequencyHz, Math.max(l.minFrequencyHz, v));
    return c.exclusive(async () => {
      if (!this.setupDone) {
        await c.write(':INIT:CONT OFF');
        await c.write(':TRAC1:MODE WRIT');
        await c.write(':SENS:DET:TRAC1 POS');
        await c.write(':SENS:BWID:VID:AUTO ON');
        await c.write(':SENS:SWE:TIME:AUTO ON');
      }

      const startHz = clamp(
        Math.round(desired.startHz ?? this.effective?.startHz ?? this.snapshot.startHz)
      );
      const stopHz = clamp(
        Math.round(desired.stopHz ?? this.effective?.stopHz ?? this.snapshot.stopHz)
      );
      const currentStop = this.effective?.stopHz ?? this.snapshot.stopHz;
      const order =
        startHz > currentStop
          ? [[':SENS:FREQ:STOP', stopHz], [':SENS:FREQ:STAR', startHz]]
          : [[':SENS:FREQ:STAR', startHz], [':SENS:FREQ:STOP', stopHz]];
      for (const [cmd, v] of order) await c.write(`${cmd} ${v}`);

      const rbwSet = Number.isFinite(desired.rbwHz);
      if (rbwSet) {
        await c.write(':SENS:BWID:RES:AUTO OFF');
        await c.write(`:SENS:BWID:RES ${Math.round(desired.rbwHz)}`);
      } else {
        await c.write(':SENS:BWID:RES:AUTO ON');
      }

      const { preamp, attenDb } = desired.controls;
      if (preamp !== undefined) {
        await c.write(`:SENS:POW:RF:GAIN:STAT ${preamp ? 'ON' : 'OFF'}`);
      }
      if (attenDb === null) {
        await c.write(':SENS:POW:RF:ATT:AUTO ON');
      } else if (attenDb !== undefined) {
        await c.write(':SENS:POW:RF:ATT:AUTO OFF');
        await c.write(`:SENS:POW:RF:ATT ${attenDb}`);
      }
      const refSet = Number.isFinite(desired.refLevelDbm);
      if (refSet) await c.write(`:DISP:WIND:TRAC:Y:RLEV ${desired.refLevelDbm}`);

      const effective = {
        startHz: await c.number(':SENS:FREQ:STAR?'),
        stopHz: await c.number(':SENS:FREQ:STOP?'),
        pointCount: POINT_COUNT,
      };
      const rbwHz = await c.number(':SENS:BWID:RES?');
      const resolved = {};
      if (rbwSet) effective.rbwHz = rbwHz;
      else resolved.rbwHz = rbwHz;
      if (refSet || this.effective?.refLevelDbm !== undefined) {
        effective.refLevelDbm = await c.number(':DISP:WIND:TRAC:Y:RLEV?');
      }
      effective.controls = {
        preamp: await c.bool(':SENS:POW:RF:GAIN:STAT?'),
        attenDb: (await c.bool(':SENS:POW:RF:ATT:AUTO?'))
          ? null
          : await c.number(':SENS:POW:RF:ATT?'),
      };
      resolved.sweepTimeMs = Math.round((await c.number(':SENS:SWE:TIME?')) * 1000);
      effective.resolved = resolved;
      await c.opc();

      this.setupDone = true;
      this.desired = desired;
      this.effective = effective;
      return effective;
    });
  }

  /** Report a dead transport to the shell once per open. */
  #fatal(cause) {
    this.#unregister();
    if (this.#fatalReported) return;
    this.#fatalReported = true;
    this.#loop = null;
    const message = cause?.message ?? String(cause);
    this.onFatal?.(
      new Error(
        `lost connection to SSA3021X at ${this.host}:${this.port}: ${message}`
      )
    );
  }

  #unregister() {
    if (openDevices.get(this.device.id) === this.device) {
      openDevices.delete(this.device.id);
    }
  }
}
