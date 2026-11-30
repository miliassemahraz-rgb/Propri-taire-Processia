import { describe, expect, it } from 'vitest';
import { branding, cssVariables } from './branding';
import { contrastRatio } from './contrast';

const c = branding.colors;

describe('contrastes de la charte (RGAA, WCAG AA)', () => {
  it('calcule les rapports de référence', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 0);
    expect(contrastRatio('#777777', '#ffffff')).toBeLessThan(4.5);
  });

  // Texte : 4,5 : 1 au moins.
  it.each([
    ['texte sur fond', c.text, c.background],
    ['texte sur surface', c.text, c.surface],
    ['texte atténué sur fond', c.muted, c.background],
    ['texte atténué sur surface', c.muted, c.surface],
    ['texte sur bouton principal', c.onPrimary, c.primary],
    ['texte sur bouton de danger', c.onDanger, c.danger],
    ['lien (couleur principale) sur fond', c.primary, c.background],
    ['lien (couleur principale) sur surface', c.primary, c.surface],
    ['erreur sur fond', c.danger, c.background],
    ['succès sur fond', c.success, c.background],
  ])('%s : au moins 4,5 : 1', (_name, foreground, background) => {
    expect(contrastRatio(foreground, background)).toBeGreaterThanOrEqual(4.5);
  });

  // Composants d'interface (bordures de champs, focus) : 3 : 1 au moins.
  it.each([
    ['bordure sur fond', c.border, c.background],
    ['bordure sur surface', c.border, c.surface],
    ['contour de focus sur fond', c.focus, c.background],
  ])('%s : au moins 3 : 1', (_name, foreground, background) => {
    expect(contrastRatio(foreground, background)).toBeGreaterThanOrEqual(3);
  });

  it('expose la charte en variables CSS', () => {
    const vars = cssVariables();
    expect(vars['--color-primary']).toBe(c.primary);
    expect(vars['--color-on-primary']).toBe(c.onPrimary);
  });

  it('le nom de la charte est renseigné', () => {
    expect(branding.name.length).toBeGreaterThan(0);
  });
});
