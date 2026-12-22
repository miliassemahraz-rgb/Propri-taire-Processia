/** Écriture de Markdown : tout texte venu du modèle ou de l'IA est neutralisé. */

/** Texte sur une ligne, sans balisage actif (ni HTML, ni lien, ni image, ni colonne de table). */
export function md(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`*_[\]<>()|#!{}]/g, '\\$&');
}

/** Identifiant technique entre accents graves. */
export const code = (text: string): string => `\`${text.replace(/[`|\r\n]/g, '')}\``;

export function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return 'Aucun élément.';
  const line = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;
  return [line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n');
}

export const doc = (...blocks: (string | null)[]): string =>
  `${blocks.filter((block): block is string => block !== null && block !== '').join('\n\n')}\n`;
