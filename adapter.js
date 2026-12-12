// SoundBase adapter for the Siglent SSA3021X. Knows the contract; the SCPI
// wording lives in driver/.

import { SsaClient, probe, isSupportedModel } from './driver/ssa-client.js';
import { readState, restoreState, isLeftoverSnapshot } from './driver/ssa-state.js';
import { modelLimits } from './driver/ssa-models.js';

// Must be a deviceTypeId declared in soundbase-plugin.json (a test asserts it).
export const PRODUCT = 'plugin:siglent-ssa/ssa3021x';
export const POINT_COUNT = 751;
export const IDLE_RESTORE_MS = 10_000;

const DEFAULT_PORT = 5025;

/** VBW choices: the RBW divided by this; 'auto' leaves it to the analyzer. */
const VBW_DIVISORS = new Map([['div10', 10], ['div100', 100]]);

const formatHz = (v) =>
  v >= 1e6 ? `${v / 1e6} MHz` : v >= 1e3 ? `${v / 1e3} kHz` : `${v} Hz`;

/**
 * Sessions open or opening, by "host:port" (device ids can be host-chosen,
 * so the address is the key). Each holds a promise of the model once it is
 * known. Discovery reports these without probing.
 */
const openSessions = new Map();
const addressKey = (host, port) => `${host}:${port}`;

const deviceFor = (host, port, model) => ({
  id: `net:${host}:${port}`,
  name: `${model} (${host})`,
  product: PRODUCT,
  transport: { kind: 'network', host, port },
});

/**
 * "192.168.1.50, 192.168.1.51:5026" -> [{host, port}, ...]. An entry with no
 * host (":5025" would mean localhost to Node) or a port that is not 1-65535
 * is skipped rather than guessed at.
 */
export function parseAddresses(raw) {
  if (typeof raw !== 'string') return [];
  const out = [];
  for (const entry of raw.split(',').map((e) => e.trim())) {
    const match = /^([^:\s]+)(?::(\d+))?$/.exec(entry);
    if (!match) continue;
    const port = match[2] === undefined ? DEFAULT_PORT : Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    out.push({ host: match[1], port });
  }
  return out;
}

/**
 * Analyzers reachable right now. Quiet: an address with nothing on it is a
 * normal result. An address that is already open is not probed, because the
 * analyzer serves one SCPI session at a time.
 */
export async function discoverDevices(pluginConfig = {}) {
  const found = await Promise.all(
    parseAddresses(pluginConfig.addresses).map(async ({ host, port }) => {
      const session = openSessions.get(addressKey(host, port));
      if (session) {
        const model = await session.model;
        return model ? deviceFor(host, port, model) : null;
      }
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
      // Longest sweep a live trace allows: nothing else reaches the analyzer
      // while a sweep runs, so a narrow RBW on a wide span (minutes per sweep)
      // would freeze the trace and every later change.
      maxSweepTimeMs: 5000,
      replyTimeoutMs: undefined,
      ...options,
    };
    this.client = null;
    this.limits = null;
    this.snapshot = null;
    /** assigned by the shell; called when the transport dies unprompted */
    this.onFatal = null;
    /** assigned by a core 1.1+ shell; takes the complete set of warnings */
    this.onWarnings = null;
    /** true once the analyzer has been given back to the user's own view */
    this.restored = false;
    this.#loop = null;
    this.#fatalReported = false;
    this.#session = null;
  }

  /** true while a sweep loop is running */
  get sweeping() {
    return this.#loop !== null;
  }

  #loop;
  #fatalReported;
  #session;
  #idleTimer = null;
  #closing = null;
  // Applying, re-taking and restoring each span several lock blocks, so they
  // run one after another through this chain (never from inside a lock block).
  #serialChain = Promise.resolve();

  #serial(fn) {
    const run = this.#serialChain.then(fn);
    this.#serialChain = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  async open() {
    this.#fatalReported = false;
    this.#closing = null;
    this.restored = false;
    this.setupDone = false;
    this.effective = null;
    const client = new SsaClient({
      host: this.host,
      port: this.port,
      ...(this.options.replyTimeoutMs !== undefined && {
        replyTimeoutMs: this.options.replyTimeoutMs,
      }),
    });
    // registered before the first byte, so discovery never probes an
    // analyzer this session is opening (it serves one session at a time)
    let identified;
    const session = { model: new Promise((resolve) => (identified = resolve)) };
    openSessions.set(addressKey(this.host, this.port), session);
    this.#session = session;
    const fail = (err) => {
      client.close();
      this.#unregister();
      identified(null);
      return err;
    };
    try {
      await client.connect();
    } catch {
      throw fail(
        new Error(
          `could not reach ${this.host}:${this.port} — check the analyzer is on and LAN is enabled`
        )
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
      identified(identity.model);
      this.limits = modelLimits(identity.model);
      this.snapshot = await readState(client);
    } catch (err) {
      throw fail(err);
    }

    this.client = client;
    client.onFatal = (err) => this.#fatal(err);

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
          {
            // A control rather than the contract's vbwHz: the shell can't set
            // that back to auto, and echoes the requested value, not the real one.
            id: 'vbw',
            type: 'dropdown',
            label: 'VBW',
            default: 'auto',
            choices: [
              { id: 'auto', label: 'Auto' },
              { id: 'div10', label: 'RBW ÷ 10' },
              { id: 'div100', label: 'RBW ÷ 100' },
            ],
            help: 'Narrower smooths the noise so weak steady carriers stand out, but sweeps slower and can show short bursts too low.',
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
    if (ctl.vbw === null || ctl.vbw === 'auto') desired.controls.vbw = 'auto';
    else if (VBW_DIVISORS.has(ctl.vbw)) desired.controls.vbw = ctl.vbw;
    return this.#serial(async () => {
      try {
        // Given back to the user: apply for real (only the analyzer can say
        // what the values come back as), taking a fresh snapshot first.
        return this.restored
          ? await this.#reclaim(desired)
          : await this.#apply(desired);
      } finally {
        // armed even when the apply failed part-way: it may already have
        // switched the analyzer to single sweep
        if (!this.sweeping) this.#armIdleTimer();
      }
    });
  }

  /**
   * One sweep per cycle, in a loop rather than a timer: a slow analyzer must
   * not pile up overlapping sweeps on its single session. The lock is held
   * only for the three SCPI steps, so applyConfig slots in between cycles and
   * the analyzer never sees a setting change between INIT and the trace read.
   */
  async startSweep(onTrace) {
    if (this.#loop) return;
    this.#clearIdleTimer();
    const loop = {};
    this.#loop = loop;
    // After an idle restore the analyzer is the user's again: take it back
    // with SoundBase's last config. The shell will not send it again.
    try {
      await this.#serial(async () => {
        if (this.restored && this.#loop === loop) {
          await this.#reclaim(this.desired ?? { controls: {} });
        }
      });
    } catch (err) {
      if (this.#loop === loop) {
        this.#loop = null;
        // a reclaim that failed part-way may have left single sweep on
        this.#armIdleTimer();
      }
      throw err;
    }
    if (this.#loop !== loop) return;
    const c = this.client;
    (async () => {
      while (this.#loop === loop) {
        let values;
        try {
          values = await c.exclusive(async () => {
            const sweepTimeMs = this.effective?.resolved?.sweepTimeMs ?? 0;
            // Right after a takeover the sweep it restarted may still be
            // running, and ours starts after it: allow for both.
            const sweeps = this.sweepInProgress ? 4 : 2;
            this.sweepInProgress = false;
            // *OPC? only ever in single sweep: in continuous sweep the
            // SSA3021X never answers it and hangs until power-cycled. Assert
            // it every time, in case continuous was pressed on the front panel.
            await c.write(':INIT:CONT OFF');
            await c.write(':INIT:IMM');
            await c.opc({ timeoutMs: sweepTimeMs * sweeps + this.options.opcSlackMs });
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
    this.#armIdleTimer();
  }

  /**
   * Idempotent. Gives the analyzer back (unless it already is, or the socket
   * is dead) and closes the socket. Never throws for a failed restore.
   */
  close() {
    if (this.#closing) return this.#closing;
    this.#clearIdleTimer();
    this.#loop = null;
    this.#closing = (async () => {
      const c = this.client;
      // queued behind any apply or restore in flight; a sweep cycle still
      // holding the lock finishes first
      await this.#serial(async () => {
        if (c && c.connected && !this.restored) {
          this.restored = true;
          await this.#restoreUserView();
        }
      });
      c?.close();
      this.client = null;
      // last: discovery may probe the address again once the socket is gone
      this.#unregister();
    })();
    return this.#closing;
  }

  #armIdleTimer() {
    this.#clearIdleTimer();
    if (this.#closing || !this.client) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      this.#idleRestore();
    }, this.options.idleRestoreMs);
    this.#idleTimer.unref?.();
  }

  #clearIdleTimer() {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
  }

  /** The idle timer fired: give the analyzer back; the socket stays open. */
  #idleRestore() {
    return this.#serial(async () => {
      const c = this.client;
      if (this.#closing || this.sweeping || this.restored) return;
      if (!c?.connected) return; // a dead socket was already reported
      this.restored = true;
      await this.#restoreUserView();
    });
  }

  /**
   * Put back the user's view. A snapshot taken in single-sweep mode was left
   * by a session that never restored (killed, crashed, cable pulled): it holds
   * SoundBase's settings, so only continuous sweep is turned back on.
   * Errors are logged, never thrown.
   */
  async #restoreUserView() {
    const c = this.client;
    const log = this.options.log;
    this.setupDone = false;
    // No *OPC? after continuous sweep is on: the SSA3021X never answers it and
    // its command service hangs until power-cycled.
    // A plain query (answered in any sweep mode) confirms it landed.
    const resume = () =>
      c.exclusive(async () => {
        await c.write(':INIT:CONT ON');
        if (!(await c.bool(':INIT:CONT?'))) log('continuous sweep did not resume');
      });
    try {
      if (isLeftoverSnapshot(this.snapshot)) {
        await resume();
        return;
      }
      const diffs = await restoreState(c, this.snapshot);
      if (diffs.length > 0) {
        log(`restore incomplete: ${diffs.join('; ')}`);
        await resume();
      }
    } catch (err) {
      log(`restore failed: ${err?.message ?? err}`);
      // never leave the analyzer in single sweep while the socket is up
      if (c.connected) {
        try {
          await resume();
        } catch (resumeErr) {
          log(`resuming continuous sweep failed: ${resumeErr?.message ?? resumeErr}`);
        }
      }
    }
  }

  /** Take the analyzer back after an idle restore: fresh snapshot, full apply. */
  async #reclaim(desired) {
    // a front-panel change made while idle is what gets restored next time
    this.snapshot = await readState(this.client);
    // From the apply's first write on, the analyzer is SoundBase's again and
    // needs restoring, even if the apply fails part-way.
    this.restored = false;
    this.setupDone = false;
    this.effective = null; // the analyzer holds the snapshot's settings now
    return this.#apply(desired);
  }

  /**
   * Write the merged desired config, read everything back, and return the
   * effective configuration. Also the path #reclaim uses to re-apply after an
   * idle restore. One exclusive block: the client lock is not reentrant.
   */
  #apply(desired) {
    const c = this.client;
    const l = this.limits;
    const clamp = (v) => Math.min(l.maxFrequencyHz, Math.max(l.minFrequencyHz, v));
    return c.exclusive(async () => {
      if (!this.setupDone) {
        // Continuous while the settings change, so the analyzer restarts its
        // sweep with ours instead of finishing one already running (the
        // user's, or a long one left by a session that never restored).
        await c.write(':INIT:CONT ON');
        await c.write(':TRAC1:MODE WRIT');
        await c.write(':SENS:DET:TRAC1 POS');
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

      // Auto while the RBW is chosen, so a narrow VBW from before doesn't slow
      // the sweep and get the RBW widened for it.
      await c.write(':SENS:BWID:VID:AUTO ON');
      const rbwSet = Number.isFinite(desired.rbwHz);
      let rbwSweepLimited = false;
      if (rbwSet) {
        await c.write(':SENS:BWID:RES:AUTO OFF');
        await c.write(`:SENS:BWID:RES ${Math.round(desired.rbwHz)}`);
        // Clamp to an RBW that sweeps live: step up until a sweep fits.
        const took = await c.number(':SENS:BWID:RES?');
        for (const wider of l.rbwHz.filter((hz) => hz > took)) {
          const sweepMs = (await c.number(':SENS:SWE:TIME?')) * 1000;
          if (sweepMs <= this.options.maxSweepTimeMs) break;
          await c.write(`:SENS:BWID:RES ${wider}`);
          rbwSweepLimited = true;
        }
      } else {
        await c.write(':SENS:BWID:RES:AUTO ON');
      }
      const vbwLimited = await this.#applyVbw(desired.controls.vbw);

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
        vbw: desired.controls.vbw ?? 'auto',
      };
      resolved.vbwHz = await c.number(':SENS:BWID:VID?');
      resolved.sweepTimeMs = Math.round((await c.number(':SENS:SWE:TIME?')) * 1000);
      effective.resolved = resolved;
      // Single sweep from here; the sweep in progress (ours, at most
      // maxSweepTimeMs) finishes, and the loop's first *OPC? allows for it.
      // No *OPC? here: nothing to wait for. A plain query (answered in any
      // sweep mode) confirms the switch, and every write before it, landed.
      await c.write(':INIT:CONT OFF');
      if (!this.setupDone) this.sweepInProgress = true;
      if (await c.bool(':INIT:CONT?')) {
        throw new Error('the analyzer stayed in continuous sweep');
      }

      this.setupDone = true;
      this.desired = desired;
      this.effective = effective;
      this.rbwSweepLimited = rbwSweepLimited;
      this.vbwLimited = vbwLimited;
      this.#reportWarnings();
      return effective;
    });
  }

  /**
   * Set the VBW to the chosen fraction of the RBW in force, widened until a
   * sweep fits maxSweepTimeMs, or left on auto when nothing narrower than the
   * RBW fits. Expects the VBW on auto and the client lock held. Returns null,
   * or what was asked for and used when it had to be widened.
   */
  async #applyVbw(choice) {
    const divisor = VBW_DIVISORS.get(choice);
    if (!divisor) return null;
    const c = this.client;
    const steps = this.limits.vbwHz;
    const rbwHz = await c.number(':SENS:BWID:RES?');
    const askedHz = Math.max(steps[0], Math.round(rbwHz / divisor));
    const narrower = steps.filter((hz) => hz >= askedHz && hz < rbwHz);
    if (narrower.length === 0) return null; // already as narrow as it goes
    await c.write(':SENS:BWID:VID:AUTO OFF');
    for (const hz of narrower) {
      await c.write(`:SENS:BWID:VID ${hz}`);
      const sweepMs = (await c.number(':SENS:SWE:TIME?')) * 1000;
      if (sweepMs <= this.options.maxSweepTimeMs) {
        return hz === askedHz ? null : { askedHz, usedHz: hz };
      }
    }
    await c.write(':SENS:BWID:VID:AUTO ON');
    return { askedHz, usedHz: null };
  }

  /**
   * The shell echoes the requested ref level, not the one the analyzer took
   * (spectrumAnalyzerSession buildEffective), so a clamped ref level would go
   * unseen: say so as a warning. The complete set each time; [] clears it.
   */
  #reportWarnings() {
    const asked = this.desired?.refLevelDbm;
    const got = this.effective?.refLevelDbm;
    const warnings = [];
    if (Number.isFinite(asked) && Number.isFinite(got) && Math.abs(asked - got) > 0.01) {
      const dbm = (v) => `${v < 0 ? '−' : ''}${Math.abs(v)} dBm`;
      const { preamp, attenDb } = this.effective.controls ?? {};
      if (got < asked) {
        // Capped: carriers between the analyzer's ref level and the requested
        // one can clip, so the plot can't be fully trusted there.
        const setting = [
          attenDb === null ? 'auto attenuation' : `${attenDb} dB attenuation`,
          preamp ? 'the preamp on' : null,
        ]
          .filter(Boolean)
          .join(' and ');
        const fixes = [
          attenDb === null ? null : 'raise the attenuation or set it to auto',
          preamp ? 'turn the preamp off' : null,
        ].filter(Boolean);
        const advice = fixes.length ? ` For a higher ref level, ${fixes.join(' or ')}.` : '';
        warnings.push({
          id: 'ref-level-limited',
          severity: 'warning',
          message: `Ref level ${dbm(asked)} is not available with ${setting}; the analyzer is at ${dbm(got)}, so carriers above it may clip.${advice}`,
        });
      } else {
        warnings.push({
          id: 'ref-level-limited',
          severity: 'info',
          message: `Ref level ${dbm(asked)} is outside the analyzer's range; the analyzer is at ${dbm(got)}.`,
        });
      }
    }
    const askedRbw = this.desired?.rbwHz;
    const gotRbw = this.effective?.rbwHz;
    if (this.rbwSweepLimited && Number.isFinite(askedRbw) && Number.isFinite(gotRbw)) {
      warnings.push({
        id: 'rbw-limited',
        severity: 'info',
        message: `RBW ${formatHz(askedRbw)} would take too long to sweep this span live; the analyzer is at ${formatHz(gotRbw)}. Narrow the span for a finer RBW.`,
      });
    }
    if (this.vbwLimited) {
      const { askedHz, usedHz } = this.vbwLimited;
      warnings.push({
        id: 'vbw-limited',
        severity: 'info',
        message: `VBW ${formatHz(askedHz)} would take too long to sweep this span live; the analyzer is at ${usedHz === null ? 'auto' : formatHz(usedHz)}. Narrow the span for a finer VBW.`,
      });
    }
    try {
      this.onWarnings?.(warnings);
    } catch (err) {
      this.options.log(`onWarnings threw: ${err?.message ?? err}`);
    }
  }


  /** Report a dead transport to the shell once per open. */
  #fatal(cause) {
    // stays registered: the shell closes a failed adapter, and close()
    // unregisters it once the socket is gone
    // a socket dying while we close it is not news to the shell
    if (this.#fatalReported || this.#closing) return;
    this.#fatalReported = true;
    this.#loop = null;
    const message = cause?.message ?? String(cause);
    try {
      this.onFatal?.(
        new Error(
          `lost connection to SSA3021X at ${this.host}:${this.port}: ${message}`
        )
      );
    } catch (err) {
      this.options.log(`onFatal threw: ${err?.message ?? err}`);
    }
  }

  #unregister() {
    const key = addressKey(this.host, this.port);
    if (this.#session && openSessions.get(key) === this.#session) {
      openSessions.delete(key);
    }
    this.#session = null;
  }
}
