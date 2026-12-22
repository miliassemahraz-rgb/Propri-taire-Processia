import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Jeu de données des captures de la documentation (WP-40) : lisible, stable, entièrement fictif. */
const url = new URL('../scripts/documentation-data.mjs', import.meta.url);
const script = (await import(url.href)) as {
  USERS: { role: string; name: string; email: string }[];
  CLIENTS: { name: string; contact: string; email: string; siren: string }[];
  assertLocal(url: string, allowRemote: boolean): void;
};

describe('jeu de données de la documentation', () => {
  it('un compte par rôle du pilote, et des noms lisibles', () => {
    expect(script.USERS.map((u) => u.role).sort()).toEqual([
      'assistant_administratif',
      'chef_de_mission',
      'client',
      'collaborateur_comptable',
      'expert_comptable',
    ]);
    const names = [
      ...script.USERS.map((u) => u.name),
      ...script.CLIENTS.flatMap((c) => [c.name, c.contact]),
    ];
    for (const name of names) expect(name).not.toMatch(/\d/);
    expect(new Set(script.CLIENTS.map((c) => c.siren)).size).toBe(script.CLIENTS.length);
  });

  it('n’emploie que des adresses fictives et aucun tirage au sort pour les données', () => {
    for (const { email } of [...script.USERS, ...script.CLIENTS]) {
      expect(email).toMatch(/@exemple\.test$/);
    }
    expect(readFileSync(url, 'utf8')).not.toMatch(/Math\.random|Date\.now\(\)\.toString/);
  });

  it('refuse par défaut une application qui n’est pas locale', () => {
    expect(() => {
      script.assertLocal('https://application.cabinet.example', false);
    }).toThrow();
    script.assertLocal('http://localhost:53000', false);
    script.assertLocal('https://recette.example', true);
  });
});
