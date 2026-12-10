// Per-model limits. Provisional values for the SSA3021X; see Task 8 for the
// cross-check against the analyzer and the programming guide.

const LIMITS = {
  SSA3021X: {
    minFrequencyHz: 9_000,
    maxFrequencyHz: 2_100_000_000,
    rbwHz: [10, 30, 100, 300, 1000, 3000, 10000, 30000, 100000, 300000, 1000000],
    minRefLevelDbm: -100,
    maxRefLevelDbm: 30,
    preampMaxRefLevelDbm: -40,
    attenMaxDb: 51,
    attenStepDb: 1,
  },
};

export function modelLimits(model) {
  const l = LIMITS[model];
  if (!l) throw new Error(`unsupported model ${model}`);
  return { ...l, rbwHz: [...l.rbwHz] };
}
