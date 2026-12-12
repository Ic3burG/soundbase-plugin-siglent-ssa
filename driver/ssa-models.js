// Per-model limits. SSA3021X values checked against the analyzer on 2026-12-10
// (firmware 2.1.1.4); see driver/protocol.md for what it accepts beyond these.

const LIMITS = {
  SSA3021X: {
    minFrequencyHz: 9_000,
    maxFrequencyHz: 2_100_000_000,
    rbwHz: [10, 30, 100, 300, 1000, 3000, 10000, 30000, 100000, 300000, 1000000],
    // Steps the plugin uses; it never needs a VBW above the widest RBW.
    vbwHz: [10, 30, 100, 300, 1000, 3000, 10000, 30000, 100000, 300000, 1000000],
    minRefLevelDbm: -100,
    maxRefLevelDbm: 30,
    // Highest ref level: with manual attenuation, the attenuation minus this
    // headroom; with auto attenuation the analyzer raises the attenuation
    // itself, up to the auto maximum.
    refHeadroomDb: { preampOff: 20, preampOn: 40 },
    autoAttenMaxRefLevelDbm: { preampOff: 30, preampOn: 10 },
    attenMaxDb: 51,
    attenStepDb: 1,
  },
};

// Prefix match, as isSupportedModel accepts it: "SSA3021X Plus" and other
// variants of a model take that model's limits.
export function modelLimits(model) {
  const name = String(model ?? '');
  const key = Object.keys(LIMITS).find((k) => name.startsWith(k));
  const l = key && LIMITS[key];
  if (!l) throw new Error(`unsupported model ${model}`);
  return {
    ...l,
    rbwHz: [...l.rbwHz],
    vbwHz: [...l.vbwHz],
    refHeadroomDb: { ...l.refHeadroomDb },
    autoAttenMaxRefLevelDbm: { ...l.autoAttenMaxRefLevelDbm },
  };
}

/** The highest ref level the analyzer accepts in this preamp/attenuation state. */
export function maxRefLevelDbm(limits, { preamp, attenAuto, attenDb }) {
  const key = preamp ? 'preampOn' : 'preampOff';
  const max = attenAuto
    ? limits.autoAttenMaxRefLevelDbm[key]
    : attenDb - limits.refHeadroomDb[key];
  return Math.min(limits.maxRefLevelDbm, max);
}
