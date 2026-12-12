# Siglent SSA3021X: SCPI subset

Transport: TCP, default port 5025. Commands are text lines ending in `\n`.
Writes get no reply. Queries (commands ending in `?`) get exactly one reply
line, in order.

## Commands used

| Command | Kind | Notes |
| --- | --- | --- |
| `*IDN?` | query | `Siglent Technologies,SSA3021X,<serial>,<firmware>` |
| `*OPC?` | query | replies `1` once the pending operation (a sweep) completes |
| `:INIT:IMM` | write | start a sweep |
| `:SENS:FREQ:STAR <Hz>` / `:STOP <Hz>` | write | set span edges |
| `:SENS:FREQ:STAR?` / `:STOP?` | query | `%.9E`, e.g. `4.700000000E+08` |
| `:TRAC:DATA? 1` | query | 751 comma-separated dBm values, trailing comma |

### State commands

Each is written as `<command> <value>` and read back as `<command>?`. Numbers
come back as `%.9E`; on/off settings as `1` / `0` (`ON` / `OFF` is accepted).

| Command | Value | Used for |
| --- | --- | --- |
| `:SENS:FREQ:STAR` / `:SENS:FREQ:STOP` | Hz | span edges |
| `:SENS:BWID:RES` | Hz | RBW, snapped to the nearest step |
| `:SENS:BWID:RES:AUTO` | `ON` / `OFF` | RBW auto |
| `:SENS:BWID:VID` | Hz | VBW, when a fraction of the RBW is chosen |
| `:SENS:BWID:VID:AUTO` | `ON` / `OFF` | VBW auto; on while SoundBase sweeps unless a VBW is chosen |
| `:SENS:SWE:TIME` | s | sweep time; read for the `*OPC?` timeout |
| `:SENS:SWE:TIME:AUTO` | `ON` / `OFF` | sweep time auto; on while SoundBase sweeps |
| `:DISP:WIND:TRAC:Y:RLEV` | dBm | reference level |
| `:SENS:POW:RF:ATT` | dB | input attenuation |
| `:SENS:POW:RF:ATT:AUTO` | `ON` / `OFF` | attenuation auto |
| `:SENS:POW:RF:GAIN:STAT` | `ON` / `OFF` | preamp |
| `:SENS:DET:TRAC1` | e.g. `POS` | trace 1 detector; positive peak while SoundBase sweeps |
| `:TRAC1:MODE` | e.g. `WRIT` | trace 1 mode; clear/write while SoundBase sweeps |
| `:INIT:CONT` | `ON` / `OFF` | continuous sweep; off while SoundBase sweeps |

The plugin reads all of these when it connects and writes them back, in a
safe order and with continuous sweep last, when it gives the analyzer back
(`ssa-state.js`).

## Quirks

- `:TRAC:DATA?` restarts the sweep in progress. The plugin therefore uses
  single sweeps: `:INIT:IMM`, `*OPC?`, then `:TRAC:DATA? 1`.
- The highest reference level depends on attenuation and preamp. With
  manual attenuation it is the attenuation minus 40 dB with the preamp on,
  minus 20 dB with it off (0 dB → -40 / -20 dBm). With auto attenuation the
  instrument raises the attenuation itself, up to +10 dBm (preamp on) or
  +30 dBm (off). Higher requests are clamped. Turning the preamp on lowers
  the ref level to the new ceiling; turning it off keeps the lowered value.
  The plugin writes preamp, then attenuation, then ref level.
- Out-of-range values are clamped, never refused, and `:SYST:ERR?` stays
  empty: start 0 Hz is accepted (stop clamps to 2.1 GHz); RBW snaps to the
  nearest step and 3 MHz becomes 1 MHz (1 Hz is also accepted on firmware
  2.1.1.4; the plugin offers 10 Hz to 1 MHz); attenuation is truncated to
  whole dB and clamped to 0-51; ref level accepts down to -150 dBm (the
  plugin reports the -100 dBm datasheet floor).
- Replies: `:SENS:DET:TRAC1?` gives `POS`, `:TRAC1:MODE?` gives `WRIT`,
  booleans are `0`/`1`, numbers are like `-4.000000000E+01`.
- A sweep can't be interrupted from outside: while `*OPC?` waits on one, the
  instrument accepts a second TCP connection but doesn't answer on it. When
  the plugin takes over it switches continuous sweep on before changing
  settings, so the sweep restarts with them instead of finishing a long one
  left running (assumed, not yet checked on the instrument). RBW
  30 Hz over 157 MHz reports a 1136 s sweep, so the plugin keeps the auto
  sweep time at 5 s or less by widening the RBW.
- With a manual VBW a sweep takes about 1.36e-5 x span / VBW seconds,
  whatever the RBW (measured: 220 MHz at 1 kHz → 2.9 s, at 300 Hz → 8.8 s).
  The plugin widens the VBW to stay at 5 s or less. It puts the VBW on auto
  before choosing the RBW, so a slow VBW doesn't get the RBW widened.
- Values of 9.9E37 or more mean "not a number" and are treated as missing.
- **Never send `*OPC?` in continuous sweep.** The instrument never answers
  it, and its command service then ignores every connection (it still
  accepts TCP) until it is power-cycled; closing the socket does not clear
  it. In single sweep `*OPC?` waits for the sweep in progress, however long.
  The plugin therefore sends `*OPC?` only in its sweep loop, right after
  `:INIT:CONT OFF` and its own `:INIT:IMM`, and confirms every other change
  with a plain query, which is answered in any sweep mode. (In the first
  limits check a `*OPC?` right after `:INIT:CONT ON` answered in ~2 ms; later
  the same sequence never answered and needed a power cycle, so the plugin
  never sends it.) After `:INIT:CONT OFF` mid-sweep `*OPC?` waits out that
  sweep. After `:INIT:IMM` it answers in 1.0-1.5x the reported sweep time
  (2.18 s sweep → 2.21 s; 48 ms → 72 ms), and `:TRAC:DATA? 1` takes ~8 ms.
