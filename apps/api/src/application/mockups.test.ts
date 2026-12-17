import { mockupPipeline, normalizeMockupContent } from '@processia/ai';
import {
  MockupContentSchema,
  type Activity,
  type AppModel,
  type AppScreen,
  type BusinessModel,
} from '@processia/model';
import { escapeHtml, mockupHtmlProblems, renderMockupHtml } from '@processia/exports';
import { buildPilotAppModel, pilotMockupScenario } from '@processia/test-fixtures';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildPilotToBe } from '../testing/pilot-tobe.js';
import { appDesignScope, designBlocker } from './design-scope.js';
import {
  MOCKUP_UNSAFE_PREFIX,
  mockupTargets,
  renderMockupBatch,
  unsafeCodesOf,
} from './mockup.service.js';

/**
 * Critères de WP-30 sans base : chaque écran du pilote (P03 à P06 et P10) reçoit une maquette
 * rendue par le fournisseur factice, le document est sûr (aucun script, CSP stricte) et son
 * empreinte est stable.
 */

let toBe: BusinessModel;
let app: AppModel;

beforeAll(async () => {
  toBe = await buildPilotToBe();
  app = buildPilotAppModel(toBe);
}, 240_000);

function macroCodeOf(id: string): string | undefined {
  let el = toBe.elements[id];
  while (el?.kind === 'activity' && el.level !== 'macro') {
    el = toBe.elements[(el as Activity).parentId as string];
  }
  return el?.kind === 'activity' ? el.code : undefined;
}

const ctx = {} as never;

/** Contenu factice de tous les écrans, comme le fait le service par lots. */
function fakeContent(targets: ReturnType<typeof mockupTargets>['targets']) {
  const input = { appName: 'Pilote', screens: targets.map((t) => t.input) };
  const request = mockupPipeline.buildRequest(input as never, ctx);
  const raw = pilotMockupScenario({ ...request, kind: 'mockup' } as never);
  return { input, content: MockupContentSchema.parse(raw) };
}

describe('maquettes du pilote', () => {
  it('chaque écran du modèle a une maquette sûre et complète', () => {
    const { branding, targets } = mockupTargets(app);
    expect(targets.length).toBeGreaterThan(0);
    const { input, content } = fakeContent(targets);
    expect(mockupPipeline.semanticCheck?.(content, input as never, ctx)).toEqual([]);
    for (const target of targets) {
      const screen = normalizeMockupContent(
        content.screens.find((s) => s.code === target.code),
        target.input,
      );
      const html = renderMockupHtml({ branding, screen: target.input, content: screen });
      expect(mockupHtmlProblems(html), target.code).toEqual([]);
      expect(html.toLowerCase()).not.toContain('<script');
      expect(html).toMatch(/default-src (&#39;|')none(&#39;|')/);
    }
  });

  it('les écrans couvrent les processus P03, P04, P05, P06 et P10', () => {
    const { targets } = mockupTargets(app);
    const covered = new Set<string>();
    for (const target of targets) {
      const screen = app.elements[target.id] as AppScreen;
      for (const id of screen.fromIds ?? []) {
        const code = macroCodeOf(id);
        if (code !== undefined) covered.add(code);
      }
    }
    for (const code of ['P03', 'P04', 'P05', 'P06', 'P10']) {
      expect(covered.has(code), code).toBe(true);
    }
  });

  it('l’empreinte est stable et change avec le contenu de l’écran', () => {
    const first = mockupTargets(app).targets;
    const second = mockupTargets(app).targets;
    expect(second.map((t) => t.digest)).toEqual(first.map((t) => t.digest));
    expect(new Set(first.map((t) => t.digest)).size).toBe(first.length);
  });
});

describe('rendu des maquettes', () => {
  it('échappe tout texte venu de l’IA ou du modèle', () => {
    const { branding, targets } = mockupTargets(app);
    const target = targets[0]!;
    const hostile = '<script>alert(1)</script><img src=x onerror=alert(1)>';
    const html = renderMockupHtml({
      branding,
      screen: target.input,
      content: {
        code: target.code,
        intro: hostile,
        emptyMessage: hostile,
        actions: [{ label: hostile, primary: true }],
        rows: [],
      },
    });
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain(escapeHtml(hostile).slice(0, 20));
    expect(mockupHtmlProblems(html)).toEqual([]);
  });

  it('le contrôle de sûreté repère un script, un attribut d’événement et une URL externe', () => {
    expect(
      mockupHtmlProblems('<html><body><script>1</script></body></html>').length,
    ).toBeGreaterThan(0);
    expect(mockupHtmlProblems('<a onclick="x()">a</a>').length).toBeGreaterThan(0);
    expect(mockupHtmlProblems('<img src="https://example.test/a.png">').length).toBeGreaterThan(0);
    expect(mockupHtmlProblems('<a href=\'javascript:x()\'>a</a>').length).toBeGreaterThan(0);
    expect(
      mockupHtmlProblems('<p style="background:url(https://x.test/a)">a</p>').length,
    ).toBeGreaterThan(0);
  });

  it('le contrôle ne signale pas un texte ou une valeur d’attribut qui ressemble à du code', () => {
    const { branding, targets } = mockupTargets(app);
    const base = renderMockupHtml({
      branding,
      screen: targets[0]!.input,
      content: { code: 'X', intro: '', emptyMessage: '', actions: [], rows: [] },
    });
    const withText = base.replace(
      '<main>',
      '<main><input type="text" value="Accès onglet=Profil" readonly><p>onclick=1 @import javascript: &lt;script&gt;</p>',
    );
    expect(mockupHtmlProblems(withText)).toEqual([]);
    const bad = base.replace('<main>', '<main><input value="x" onfocus="y()">');
    expect(mockupHtmlProblems(bad)).toEqual(['gestionnaire d’événement']);
  });

  it('un écran à un seul rôle, ou sans rôle, reste visible (aucune vue masquée sans radio)', () => {
    const { branding, targets } = mockupTargets(app);
    const target = targets.find((t) => t.input.roles.length >= 1)!;
    const { content } = fakeContent([target]);
    const normalized = normalizeMockupContent(content.screens[0], target.input);
    for (const roles of [target.input.roles.slice(0, 1), []]) {
      const input = { ...target.input, roles };
      const html = renderMockupHtml({ branding, screen: input, content: normalized });
      // Les vues sont masquées par défaut : la vue unique doit être rendue visible sans radio.
      expect(html).toContain('<div class="stage single">');
      expect(html).toContain('.stage.single .view{display:block}');
      expect(html).not.toContain('class="rs r0"');
    }
  });

  it('est déterministe', () => {
    const { branding, targets } = mockupTargets(app);
    const { content } = fakeContent(targets);
    const target = targets[0]!;
    const screen = normalizeMockupContent(content.screens[0], target.input);
    const a = renderMockupHtml({ branding, screen: target.input, content: screen });
    const b = renderMockupHtml({ branding, screen: target.input, content: screen });
    expect(a).toBe(b);
  });
});

describe('contrôle de la conception avant soumission', () => {
  it('bloque dans l’ordre : vide, hypothèses, incohérences, maquettes manquantes', () => {
    const base = {
      elementCount: 10,
      screenCount: 4,
      mockupCount: 4,
      hypothesisCount: 0,
      errorCount: 0,
    };
    expect(designBlocker(base)).toBeNull();
    expect(designBlocker({ ...base, elementCount: 0 })).toBe('EMPTY_MODEL');
    expect(designBlocker({ ...base, hypothesisCount: 2, errorCount: 1, mockupCount: 0 })).toBe(
      'HYPOTHESES_PENDING',
    );
    expect(designBlocker({ ...base, errorCount: 1, mockupCount: 0 })).toBe('APP_INCOHERENT');
    expect(designBlocker({ ...base, mockupCount: 3 })).toBe('MOCKUPS_MISSING');
    expect(designBlocker({ ...base, screenCount: 0, mockupCount: 0 })).toBe('MOCKUPS_MISSING');
  });

  it('le modèle confirmé du pilote est soumissible quand toutes les maquettes sont à jour', () => {
    const { targets } = mockupTargets(app);
    const ready = new Set(targets.map((t) => t.id));
    const scope = appDesignScope(app, toBe, ready);
    expect(scope.hypothesisCount).toBe(0);
    expect(scope.errorCount).toBe(0);
    expect(designBlocker(scope)).toBeNull();
    expect(designBlocker(appDesignScope(app, toBe, new Set()))).toBe('MOCKUPS_MISSING');
  });
});

describe('lot de maquettes avec un écran non sûr', () => {
  it('écarte et signale seulement l’écran en cause, sans perdre les autres', () => {
    const { branding, targets } = mockupTargets(app);
    const { content } = fakeContent(targets);
    const produced = new Map(
      targets.map((t) => [
        t.id,
        {
          content: normalizeMockupContent(
            content.screens.find((s) => s.code === t.code),
            t.input,
          ),
          aiCallId: null,
        },
      ]),
    );
    expect(targets.length).toBeGreaterThan(2);
    const bad = targets[1]!;
    // Le rendu réel est sûr : on force le contrôle à refuser un seul écran.
    const { rendered, unsafe } = renderMockupBatch(branding, targets, produced, (html) =>
      html.includes(`<title>${escapeHtml(`${branding.appName} : ${bad.label}`)}</title>`)
        ? ['balise script']
        : [],
    );
    expect(unsafe).toEqual([bad.code]);
    expect(rendered.map((r) => r.target.code)).toEqual(
      targets.filter((t) => t.code !== bad.code).map((t) => t.code),
    );
    expect(unsafeCodesOf(`${MOCKUP_UNSAFE_PREFIX}${unsafe.join(',')}`)).toEqual([bad.code]);
    expect(unsafeCodesOf(null)).toEqual([]);
    expect(unsafeCodesOf('UNKNOWN')).toEqual([]);
  });
});
