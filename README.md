# Siglent SSA

A SoundBase plugin that serves live traces from a Siglent SSA3021X spectrum
analyzer. The analyzer shows up as a live-scan device in SoundBase Desktop, and
its sweeps draw on the plot, feed the waterfall and steer coordination.

- **Requires** a Siglent SSA3021X on the LAN with SCPI on TCP 5025.
- **Turn off the SSA Scanner Mac app's monitor, and don't run scans, while
  SoundBase is using the analyzer.** Both programs change the analyzer's
  settings, and neither can tell the other is there.

Network only, no USB. Runs in SoundBase Desktop on macOS and Windows (64-bit).

The Windows version is tested automatically: every change runs the release zip
on Windows, the way SoundBase starts and stops it, against a simulated analyzer.
It has not yet been used on a Windows machine with a real SSA3021X, so please
[report](https://github.com/Ic3burG/soundbase-plugin-siglent-ssa/issues) how it
goes.

## Setting it up in SoundBase

Use either of these:

- **Plugin settings → Analyzer addresses.** Enter the analyzer's IP, e.g.
  `192.168.1.50`. Several analyzers are comma-separated, and a port other than
  5025 is written `host:port`. SoundBase then lists the analyzer as
  `SSA3021X (192.168.1.50)` in the live-scan device picker.
- **Add a device by hand** with the analyzer's IP address (and port, 5025 by
  default).

The address lives in SoundBase, not in the plugin, so the same project works on
another machine. An address with nothing on it is simply not listed.

On the analyzer, LAN must be enabled and the IP must be reachable from the
computer running SoundBase.

## What you get

- **One trace per analyzer sweep, always 751 points.** That is the SSA3021X's
  fixed sweep size, so asking SoundBase for more points still gives 751. For
  finer detail, zoom in: a narrower span puts the same 751 points closer
  together.
- Traces arrive as fast as the analyzer sweeps. A narrow RBW makes the sweep,
  and so the update rate, slower.
- Each trace is a complete single sweep, so the right-hand part of the trace
  never freezes. SoundBase does max hold and averaging; the analyzer runs
  clear/write with the positive-peak detector.
- Three controls beside RBW:
  - **Preamp**, on by default. Lowers the noise floor from about −101 to
    −110 dBm. Turn it off near strong transmitters.
  - **Input attenuation**, empty for auto. Raise it if strong local
    transmitters overload the analyzer. It also sets how high the ref level
    can go: with attenuation set by hand, at most the attenuation − 40 dB
    with the preamp on (− 20 dB with it off), e.g. −40 dBm at 0 dB. On auto,
    the analyzer raises the attenuation for you, up to +10 dBm (preamp on) or
    +30 dBm (off).
  - **VBW**, auto by default, or RBW ÷ 10 or ÷ 100. A narrower VBW smooths the
    noise so weak steady carriers stand out. It also makes sweeps slower (about
    3 s for 220 MHz at 1 kHz) and can show short bursts weaker than they are,
    so use it zoomed in and leave it on auto otherwise. Like the RBW, it is
    widened until a sweep takes 5 s or less, with a device notice.
- RBW is kept to one the analyzer can sweep in 5 s or less. A narrow RBW
  on a wide span can take many minutes per sweep (30 Hz over 157 MHz is about
  19 minutes), and the trace and every change would wait for it. The plugin
  steps the RBW up until a sweep fits and says so in a device notice; narrow
  the span for a finer RBW.
- Values the analyzer can't take are snapped to what it accepts. SoundBase
  shows the RBW, span and controls the analyzer really settled on. The ref
  level is the exception: SoundBase may keep showing the value you asked for
  even when the analyzer capped it, so when the analyzer is at a lower ref
  level the plugin says so in a device warning, with what to change.

## Giving the analyzer back

While SoundBase sweeps, the analyzer is in single-sweep mode with SoundBase's
span and settings. SoundBase gives it back to you on its own:

- **10 s after the live scan stops,** the analyzer goes back to the settings it
  had when SoundBase connected: your span, RBW, VBW, sweep time, ref level,
  attenuation, preamp and continuous sweep. The front panel is yours again.
  Starting the scan inside those 10 s (a restart, a zoom) carries on with
  nothing restored.
- **Starting the scan again after that** first reads the analyzer's settings
  afresh, so whatever you changed on the front panel meanwhile is what gets
  restored next time. Then SoundBase's settings go back on, which takes about a
  second.
- **Disconnecting in SoundBase, or quitting it,** restores straight away. On
  Windows, SoundBase gives plugins about 2 s to finish when it quits. With slow
  sweeps (narrow RBW or VBW), stop the live scan and wait 10 s before quitting.
- If a setting doesn't come back (the analyzer refused it twice), the plugin
  log says which one, e.g. `restore incomplete: ref level: …`. Continuous sweep
  is turned back on regardless.

### When it can't give the analyzer back

The restore needs a working connection and a running plugin:

- **Pulled cable or analyzer powered off.** SoundBase shows the device as
  failed. There is no connection to restore over, so the analyzer stays as
  SoundBase left it.
- **The plugin process itself killed** or crashed. Nothing runs to restore. (If
  SoundBase crashes or is force-quit, the plugin notices and does restore.)

Either way, the analyzer is left in single-sweep mode. The next time SoundBase
connects, the plugin sees single-sweep mode, knows those settings are
SoundBase's own, and on giving the analyzer back only turns continuous sweep on
again. Your span and other settings from before are not recovered then; set
them on the front panel. Nothing is saved to disk.

## Development

```sh
npm install
npm run doctor      # is everything wired up?
npm test            # contract tests through the real shell, against a fake SSA3021X
npm run smoke       # boots the plugin as a child process, as SoundBase does
```

To run this checkout in SoundBase Desktop, start the app with `SB_PLUGIN_DIRS`
set to the folder that *contains* it:

```sh
SB_PLUGIN_DIRS="$HOME/Projects" open -a "SoundBase Desktop"
```

[docs/running-in-soundbase.md](docs/running-in-soundbase.md) covers the plugin
manager and the logs.

```
soundbase-plugin.json   identity, the SSA3021X product, config fields
plugin.js               entrypoint: main.js, plus giving the analyzer back on Windows
main.js                 shell bootstrap, unchanged from the template
adapter.js              the SoundBase side: discovery, open, config, sweep, restore
driver/ssa-client.js    SCPI over TCP: line I/O, timeouts, *OPC?, trace parsing
driver/ssa-state.js     read, apply and compare the analyzer's settings
driver/ssa-models.js    the SSA3021X's limits (it has no SCPI query for them)
driver/fake-ssa.js      a fake SSA3021X SCPI server for the tests
driver/protocol.md      the SCPI subset used, and its quirks
```

`driver/` knows nothing about SoundBase; `adapter.js` knows nothing about SCPI
wording.

## Releasing

1. Merge to `main`.
2. Run Actions → Release with `bump: patch`.
3. Submit the repository and tag in SoundBase Desktop → Lab.

## License

MIT; see `LICENSE`. `@soundbase/plugin-shell` and `@soundbase/plugin-contract`
are under their own licenses.
