'use client';

/**
 * Maquette d'un écran dans un cadre isolé (ADR 0048) : `sandbox=""` sans aucune permission (ni
 * script, ni formulaire, ni même origine), document autonome avec sa propre CSP. L'interactivité
 * de la maquette est faite de CSS seul.
 */
export function MockupFrame({ html, title }: { html: string; title: string }) {
  return (
    <iframe
      className="mockup-frame"
      title={title}
      sandbox=""
      srcDoc={html}
      referrerPolicy="no-referrer"
      data-testid="mockup-frame"
    />
  );
}
