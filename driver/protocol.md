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
| `:SENS:BWID:VID` | Hz | VBW (restore only) |
| `:SENS:BWID:VID:AUTO` | `ON` / `OFF` | VBW auto; on while SoundBase sweeps |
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
- Reference level is limited to -40 dBm or below while the preamp is on.
  When the preamp is turned off the instrument keeps the limited value; it
  does not restore the earlier one.
- Values of 9.9E37 or more mean "not a number" and are treated as missing.
- `*OPC?` after a change of sweep mode (`:INIT:CONT`) may wait for the sweep
  in progress, so its timeout is based on the sweep time (twice the longest,
  plus slack), never the flat reply timeout.
