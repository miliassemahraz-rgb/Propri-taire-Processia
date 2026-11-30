/**
 * Charte graphique de l'application (`AppBranding`, spécification 2) : nom, logo et couleurs.
 * Le générateur remplace les valeurs de ce fichier ; `branding.test.ts` vérifie les contrastes
 * (RGAA / WCAG AA) et échoue si une couleur de la charte ne les respecte pas.
 */
export interface Branding {
  /** Nom de l'application, affiché dans l'en-tête et le titre des pages. */
  name: string;
  /** Logo : fichier de `public/` et texte alternatif (vide si le nom est déjà affiché à côté). */
  logo: { src: string; alt: string };
  colors: {
    primary: string;
    onPrimary: string;
    background: string;
    surface: string;
    text: string;
    muted: string;
    border: string;
    danger: string;
    onDanger: string;
    success: string;
    focus: string;
  };
}

export const branding: Branding = {
  name: 'Application',
  logo: { src: '/logo.svg', alt: '' },
  colors: {
    primary: '#1d4ed8',
    onPrimary: '#ffffff',
    background: '#ffffff',
    surface: '#f3f5f9',
    text: '#1a2233',
    muted: '#4a5568',
    border: '#6b7788',
    danger: '#b42318',
    onDanger: '#ffffff',
    success: '#14692b',
    focus: '#1d4ed8',
  },
};

/** Variables CSS de la charte, posées sur `<html>`. */
export function cssVariables(source: Branding = branding): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [name, value] of Object.entries(source.colors)) {
    vars[`--color-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`] = value;
  }
  return vars;
}
