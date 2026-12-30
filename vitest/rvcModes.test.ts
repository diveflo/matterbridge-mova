import { describe, expect, it } from 'vitest';

import {
  configuredSuctionLevel,
  configuredVacuumAndMopMode,
  defaultRvcCleanMode,
  movaToRvcCleanMode,
  operationalStateName,
  runModeName,
  rvcToMovaCleanMode,
  rvcToMovaFanSpeed,
} from '../src/rvcModes.js';
import { MovaCleaningMode, MovaFanSpeed } from '../src/types.js';

describe('Matter RVC mode conversions', () => {
  it('applies safe configuration defaults', () => {
    expect(configuredSuctionLevel('quiet')).toBe(MovaFanSpeed.Quiet);
    expect(configuredSuctionLevel('unsupported')).toBe(MovaFanSpeed.Standard);
    expect(configuredSuctionLevel('constructor')).toBe(MovaFanSpeed.Standard);
    expect(configuredVacuumAndMopMode('vac-then-mop')).toBe('vac-then-mop');
    expect(configuredVacuumAndMopMode('unsupported')).toBe('vac-mop');
  });

  // Check literal S70 property 4.23 values independently of our enum names.
  it.each([
    [0, 'vac-mop', 2, MovaCleaningMode.VacuumOnly],
    [4, 'vac-mop', 0, MovaCleaningMode.VacuumAndMop],
    [4, 'vac-then-mop', 3, MovaCleaningMode.VacuumThenMop],
    [8, 'vac-mop', 1, MovaCleaningMode.MopOnly],
  ] as const)('maps Matter mode %i (%s) to MOVA 4.23=%i and back', (mode, preference, raw, named) => {
    expect(named).toBe(raw);
    expect(rvcToMovaCleanMode(mode, preference)).toBe(raw);
    expect(movaToRvcCleanMode(raw, MovaFanSpeed.Quiet)).toBe(mode);
  });

  it('preserves suction variants and safe fallbacks', () => {
    expect(defaultRvcCleanMode(MovaFanSpeed.Max)).toBe(3);
    expect(movaToRvcCleanMode(MovaCleaningMode.VacuumOnly, MovaFanSpeed.Intense)).toBe(2);
    expect(movaToRvcCleanMode(MovaCleaningMode.MopOnly, MovaFanSpeed.Max)).toBe(8);
    expect(rvcToMovaCleanMode(99, 'vac-mop')).toBeUndefined();
    expect(rvcToMovaFanSpeed(99, MovaFanSpeed.Intense)).toBe(MovaFanSpeed.Intense);
  });

  it('labels unknown values safely', () => {
    expect(operationalStateName(999)).toBe('Unknown(999)');
    expect(runModeName(999)).toBe('Unknown(999)');
  });
});
