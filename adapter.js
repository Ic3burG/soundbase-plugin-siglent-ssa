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

const notImplemented = () => {
  throw new Error('not implemented');
};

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
      ...options,
    };
    this.client = null;
    this.limits = null;
    this.snapshot = null;
    /** assigned by the shell; called when the transport dies unprompted */
    this.onFatal = null;
  }

  async open() {
    const client = new SsaClient({ host: this.host, port: this.port });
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
    client.onFatal = (err) => {
      this.#unregister();
      this.onFatal?.(err);
    };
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

  applyConfig = notImplemented;
  startSweep = notImplemented;
  stopSweep = notImplemented;

  // Completed in Task 7 (idle restore).
  async close() {
    this.#unregister();
    this.client?.close();
    this.client = null;
  }

  #unregister() {
    if (openDevices.get(this.device.id) === this.device) {
      openDevices.delete(this.device.id);
    }
  }
}
