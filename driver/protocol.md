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

Further state commands (RBW, VBW, reference level, preamp, and so on) are
added with the settings work and listed here as they are used.

## Quirks

- `:TRAC:DATA?` restarts the sweep in progress. The plugin therefore uses
  single sweeps: `:INIT:IMM`, `*OPC?`, then `:TRAC:DATA? 1`.
- Reference level is limited to -40 dBm or below while the preamp is on.
  When the preamp is turned off the instrument keeps the limited value; it
  does not restore the earlier one.
- Values of 9.9E37 or more mean "not a number" and are treated as missing.
