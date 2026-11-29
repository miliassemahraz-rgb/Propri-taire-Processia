import { describe, expect, it } from 'vitest';
import {
  applyGainPatch,
  buildEffort,
  computeGain,
  effortScore,
  GainError,
  gainScore,
  parseAssumptions,
  type GainParameters,
} from './gains.js';
import { DEFAULT_HOURLY_COST_EUR, getRatio, RATIOS } from './ratios.js';

const params = (over: Partial<GainParameters> = {}): GainParameters => ({
  volume: { low: 240, high: 480, origin: 'standard_ratio', ref: 'default_volume_per_year' },
  duration: { low: 8, high: 15, origin: 'standard_ratio', ref: 'manual_minutes_reminder' },
  share: {
    low: 0.5,
    high: 0.8,
    origin: 'standard_ratio',
    ref: 'avoided_share_rules_notifications',
  },
  hourlyCost: { low: 45, high: 45, origin: 'standard_ratio', ref: 'hourly_cost_eur' },
  ...over,
});

describe('catalogue de ratios', () => {
  it('chaque ratio a une source, une unité et des bornes cohérentes', () => {
    expect(RATIOS.length).toBeGreaterThan(8);
    for (const r of RATIOS) {
      expect(r.source.length, r.id).toBeGreaterThan(5);
      expect(r.unit, r.id).not.toBe('');
      expect(r.high, r.id).toBeGreaterThanOrEqual(r.low);
    }
    expect(new Set(RATIOS.map((r) => r.id)).size).toBe(RATIOS.length);
  });

  it('le coût horaire par défaut est de 45 €/h', () => {
    expect(DEFAULT_HOURLY_COST_EUR).toBe(45);
    expect(getRatio('hourly_cost_eur')?.unit).toBe('€/h');
  });
});

describe('computeGain', () => {
  it('donne des fourchettes déterministes, la formule et les hypothèses', () => {
    const gain = computeGain(params());
    // bas : 240 × 8 × 0,5 ÷ 60 = 16 h ; haut : 480 × 15 × 0,8 ÷ 60 = 96 h
    expect(gain.timeHoursPerYear).toEqual({ low: 16, high: 96, unit: 'h/an' });
    expect(gain.costEurPerYear).toEqual({ low: 720, high: 4320, unit: '€/an' });
    expect(gain.errorsAvoidedPerYear).toBeUndefined();
    expect(gain.formula).toContain('volume annuel × durée manuelle');
    expect(gain.assumptions.map((a) => a.label)).toEqual([
      'Volume annuel (bas)',
      'Volume annuel (haut)',
      'Durée manuelle par occurrence (bas)',
      'Durée manuelle par occurrence (haut)',
      'Part du temps évitée (bas)',
      'Part du temps évitée (haut)',
      'Coût horaire chargé',
    ]);
    expect(gain.assumptions.every((a) => a.origin === 'standard_ratio' && a.ref)).toBe(true);
    // Même entrée, même sortie.
    expect(computeGain(params())).toEqual(gain);
  });

  it('compte les erreurs évitées quand un taux d’erreur est donné', () => {
    const gain = computeGain(
      params({
        errorRate: { low: 0.01, high: 0.04, origin: 'standard_ratio', ref: 'rekey_error_rate' },
      }),
    );
    // bas : 240 × 0,5 × 0,01 = 1,2 ; haut : 480 × 0,8 × 0,04 = 15,4
    expect(gain.errorsAvoidedPerYear).toEqual({ low: 1.2, high: 15.4, unit: 'erreurs/an' });
  });

  it('la note de gain suit les seuils du coût annuel médian', () => {
    expect(gainScore(0)).toBe(1);
    expect(gainScore(499)).toBe(1);
    expect(gainScore(500)).toBe(2);
    expect(gainScore(1_999)).toBe(2);
    expect(gainScore(2_000)).toBe(3);
    expect(gainScore(5_000)).toBe(4);
    expect(gainScore(14_999)).toBe(4);
    expect(gainScore(15_000)).toBe(5);
    expect(computeGain(params()).score).toBe(3); // médiane (720 + 4320) ÷ 2 = 2 520 €
  });

  it('refuse des paramètres incohérents', () => {
    expect(() => computeGain(params({ share: { low: 0.5, high: 1.2, origin: 'ai' } }))).toThrow(
      GainError,
    );
    expect(() => computeGain(params({ volume: { low: 10, high: 5, origin: 'ai' } }))).toThrow(
      GainError,
    );
    expect(() =>
      computeGain(params({ duration: { low: Number.NaN, high: 5, origin: 'ai' } })),
    ).toThrow(GainError);
  });

  it('relit les hypothèses d’une estimation', () => {
    const p = params();
    const parsed = parseAssumptions(computeGain(p).assumptions);
    expect(parsed).toEqual(p);
    expect(parseAssumptions([])).toBeNull();
  });
});

describe('applyGainPatch', () => {
  it('une hypothèse corrigée devient une hypothèse du consultant et le gain est recalculé', () => {
    const before = computeGain(params());
    const after = applyGainPatch(before, { parameter: 'volume', low: 1000, high: 1000 });
    const volume = after.assumptions.find((a) => a.label === 'Volume annuel');
    expect(volume).toMatchObject({ value: 1000, origin: 'consultant' });
    expect(volume?.ref).toBeUndefined();
    expect(after.timeHoursPerYear?.low).toBeGreaterThan(before.timeHoursPerYear?.low ?? 0);
    expect(after.score).toBeGreaterThanOrEqual(before.score);
  });

  it('refuse un recalcul sans hypothèses exploitables', () => {
    expect(() =>
      applyGainPatch({ assumptions: [], formula: 'f', score: 1 }, { parameter: 'volume', low: 1 }),
    ).toThrow(GainError);
  });
});

describe('effort', () => {
  it('suit l’ordre configuration < intégration < nouvelle extension', () => {
    expect(effortScore(['engine_configuration'])).toBe(1);
    expect(effortScore(['integration'])).toBe(3);
    expect(effortScore(['new_extension'])).toBe(4);
    expect(effortScore(['engine_configuration', 'integration', 'new_extension'])).toBe(5);
  });

  it('prend en compte l’effort indicatif des capacités du moteur', () => {
    expect(effortScore(['engine_configuration'], ['connector:bank'])).toBeGreaterThanOrEqual(3);
    expect(effortScore(['engine_configuration'], ['reminder'])).toBe(1);
  });

  it('construit une estimation avec facteurs dédoublonnés et justification', () => {
    const effort = buildEffort(
      ['integration', 'integration'],
      ['connector:accounting'],
      'Connecteur',
    );
    expect(effort.drivers).toEqual(['integration']);
    expect(effort.justification).toBe('Connecteur');
    expect(effort.score).toBeGreaterThanOrEqual(3);
  });
});
