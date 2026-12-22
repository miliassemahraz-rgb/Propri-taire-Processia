/**
 * Documentation de l'application générée (WP-40, ADR 0058) : guides par rôle et documentation
 * technique, à partir du modèle et du code approuvé, puis vérification. L'IA n'est appelée que par
 * `writeProse` (pipeline `docs`) ; aucune de ses sorties ne modifie le modèle.
 */
import type { FileMap } from '@processia/checks';
import {
  appElementsOfKind,
  buildDocsRoleInput,
  type AppModel,
  type DocsProse,
  type DocsRoleInput,
} from '@processia/model';
import { capturePath, renderGuide, type GuideScreen } from './guide.js';
import { code, doc, md } from './markdown.js';
import { buildCapturePlan, captureKey } from './plan.js';
import { readAppSurface } from './surface.js';
import {
  renderApi,
  renderDataModel,
  renderRules,
  renderScreens,
  renderWorkflows,
} from './technical.js';
import { guidePath, verifyDocumentation, verifyProse, type DocumentationIssue } from './verify.js';

export interface DocumentationInput {
  model: AppModel;
  appName: string;
  version: string;
  revision: string;
  /** Code approuvé (chemins relatifs à la racine du projet). */
  files: FileMap;
  writeProse: (input: DocsRoleInput) => Promise<DocsProse>;
  /**
   * Captures PNG par `<clé de rôle>/<code d'écran>` (facultatives : sans application de recette
   * démarrée, il n'y en a pas).
   */
  captures?: ReadonlyMap<string, Buffer>;
}

export interface DocumentationSummary {
  guides: number;
  /** Écrans du modèle réalisés par le code, donc citables. */
  screens: number;
  /** Codes des écrans du modèle qu'aucune page ne réalise : non cités. */
  screensMissing: string[];
  /** Images incluses (un écran capturé pour deux rôles en compte deux). */
  captures: number;
  apiRoutes: number;
}

export interface Documentation {
  /** Chemins relatifs au dossier `docs/` du paquet. */
  files: { path: string; data: Buffer }[];
  summary: DocumentationSummary;
  /** `<rôle>/<écran>` que ces guides peuvent illustrer, image fournie ou non. */
  captureSlots: string[];
}

export class DocumentationError extends Error {
  constructor(readonly issues: DocumentationIssue[]) {
    super(
      `Documentation non conforme : ${issues
        .slice(0, 5)
        .map((i) => `${i.code} ${i.subject}`)
        .join(', ')}`,
    );
    this.name = 'DocumentationError';
  }
}

export async function generateDocumentation(input: DocumentationInput): Promise<Documentation> {
  const { model, version } = input;
  const surface = readAppSurface(input.files, model);
  const allScreens = appElementsOfKind(model, 'app_screen');
  const realised = allScreens.filter((s) => surface.screens.has(s.key));
  const plan = buildCapturePlan(model, surface);
  const captures = new Map(
    plan.flatMap((shot) => {
      const data = input.captures?.get(captureKey(shot.role, shot.code));
      return data === undefined ? [] : [[capturePath(shot.role, shot.code), data] as const];
    }),
  );
  const guideScreens = new Map<string, GuideScreen>(
    realised.map((s) => [s.code, { code: s.code, route: surface.screens.get(s.key) ?? '' }]),
  );
  const pages = new Set(surface.pages);
  const roles = appElementsOfKind(model, 'app_role');
  const out = new Map<string, Buffer>();
  const put = (path: string, content: string): void => {
    out.set(path, Buffer.from(content, 'utf8'));
  };
  const screenIds = new Set(realised.map((s) => s.id));
  const proseIssues: DocumentationIssue[] = [];

  for (const role of roles) {
    const roleInput = buildDocsRoleInput(model, role, input.appName, screenIds);
    const prose = await input.writeProse(roleInput);
    proseIssues.push(...verifyProse(role, prose, model, surface));
    put(
      guidePath(role.key),
      renderGuide({
        role,
        input: roleInput,
        prose,
        screens: guideScreens,
        pages,
        version,
        captured: new Set(
          roleInput.screens
            .map((s) => s.code)
            .filter((c) => captures.has(capturePath(role.key, c))),
        ),
      }),
    );
  }
  put('technique/modele-de-donnees.md', renderDataModel(model));
  put('technique/flux.md', renderWorkflows(model));
  put('technique/regles.md', renderRules(model));
  put('technique/api.md', renderApi(surface));
  put('technique/ecrans.md', renderScreens(model, surface));
  for (const [path, data] of captures) out.set(path, data);

  const summary: DocumentationSummary = {
    guides: roles.length,
    screens: realised.length,
    screensMissing: allScreens.filter((s) => !surface.screens.has(s.key)).map((s) => s.code),
    captures: captures.size,
    apiRoutes: surface.routes.length,
  };
  put(
    'README.md',
    doc(
      `# Documentation : ${md(input.appName)} ${md(version)}`,
      '## Guides par rôle',
      roles.map((r) => `- [${md(r.label)}](${guidePath(r.key)})`).join('\n'),
      '## Documentation technique',
      [
        '- [Modèle de données](technique/modele-de-donnees.md)',
        '- [Circuits de traitement](technique/flux.md)',
        '- [Règles et droits](technique/regles.md)',
        '- [Routes de l’API](technique/api.md)',
        '- [Écrans](technique/ecrans.md)',
      ].join('\n'),
      `Code documenté : révision ${code(input.revision.slice(0, 12))}, modèle version ${String(model.version)}.`,
    ),
  );
  put('documentation.json', `${JSON.stringify({ version, ...summary }, null, 2)}\n`);

  const issues = [...proseIssues, ...verifyDocumentation(out, model, surface)];
  if (issues.length > 0) throw new DocumentationError(issues);
  return {
    files: [...out]
      .map(([path, data]) => ({ path, data }))
      .sort((a, b) => (a.path < b.path ? -1 : 1)),
    summary,
    captureSlots: plan.map((shot) => captureKey(shot.role, shot.code)),
  };
}
