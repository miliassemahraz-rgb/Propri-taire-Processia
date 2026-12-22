/** Guide utilisateur d'un rôle : structure écrite par le code, prose fournie par le pipeline `docs`. */
import type { AppAction, AppRole, AppScreenType, DocsProse, DocsRoleInput } from '@processia/model';
import { code, doc, md } from './markdown.js';

const ACTION_LABELS: Record<AppAction, string> = {
  create: 'créer',
  read: 'consulter',
  update: 'modifier',
  delete: 'supprimer',
  export: 'exporter',
  import: 'importer',
};

export const SCREEN_TYPE_LABELS: Record<AppScreenType, string> = {
  list: 'liste',
  detail: 'fiche',
  form: 'formulaire',
  dashboard: 'tableau de bord',
  tasks: 'tâches',
};

/** Pages du squelette, communes à tous les rôles ; citées seulement si le code les porte. */
export const COMMON_PAGES: readonly { route: string; label: string; text: string }[] = [
  { route: '/connexion', label: 'Connexion', text: 'Ouvrir une session.' },
  {
    route: '/notifications',
    label: 'Notifications',
    text: 'Lire les messages qui vous sont adressés.',
  },
  { route: '/mon-compte', label: 'Mon compte', text: 'Consulter votre compte et vos rôles.' },
];

export interface GuideScreen {
  code: string;
  route: string;
}

/** Image d'un écran vu par un rôle, sous `docs/`. */
export const capturePath = (roleKey: string, screenCode: string): string =>
  `captures/${roleKey}/${screenCode}.png`;

export function renderGuide(options: {
  role: AppRole;
  input: DocsRoleInput;
  prose: DocsProse;
  screens: ReadonlyMap<string, GuideScreen>;
  pages: ReadonlySet<string>;
  /** Codes des écrans capturés avec un compte de ce rôle. */
  captured: ReadonlySet<string>;
  version: string;
}): string {
  const { role, input, prose } = options;
  const usage = new Map(prose.screens.map((s) => [s.code, s.usage]));
  const login =
    role.authentication === 'password_totp'
      ? 'Vous vous connectez avec votre courriel, votre mot de passe et un code à six chiffres donné par une application d’authentification (à associer lors de la première connexion).'
      : 'Vous vous connectez avec votre courriel et votre mot de passe.';

  const screens = input.screens.map((screen) => {
    const found = options.screens.get(screen.code);
    if (found === undefined) return null;
    const actions = screen.actions.map((a) => ACTION_LABELS[a]).join(', ');
    return doc(
      `### ${screen.code} : ${md(screen.label)}`,
      `Adresse : ${code(found.route)}`,
      options.captured.has(screen.code)
        ? `![Écran ${screen.code}](../${capturePath(role.key, screen.code)})`
        : null,
      md(usage.get(screen.code) ?? ''),
      actions === '' ? null : `Vos droits sur cet objet : ${actions}.`,
      screen.hiddenFields.length === 0
        ? null
        : `Champs que vous ne voyez pas : ${screen.hiddenFields.map(md).join(', ')}.`,
      screen.readonlyFields.length === 0
        ? null
        : `Champs en lecture seule : ${screen.readonlyFields.map(md).join(', ')}.`,
    ).trimEnd();
  });

  const tasks = input.tasks.map(
    (t) =>
      `- ${md(t.label)} (${md(t.workflow)}, état « ${md(t.state)} »${t.dueDays === undefined ? '' : `, délai ${String(t.dueDays)} jour(s)`})`,
  );
  const decisions = input.transitions.map(
    (t) =>
      `- ${md(t.label)} : de « ${md(t.from)} » à « ${md(t.to)} » (${md(t.workflow)})${t.condition === undefined ? '' : `, si ${md(t.condition)}`}`,
  );
  const common = COMMON_PAGES.filter((page) => options.pages.has(page.route)).map(
    (page) => `- ${page.label} (${code(page.route)}) : ${page.text}`,
  );
  const section = (title: string, lines: readonly string[]): string | null =>
    lines.length === 0 ? null : `## ${title}\n\n${lines.join('\n')}`;

  return doc(
    `# Guide : ${md(role.label)}`,
    `Application ${md(input.appName)}, version ${md(options.version)}.`,
    md(prose.introduction),
    `## Se connecter\n\n${login}`,
    '## Vos écrans',
    screens.some((s) => s !== null)
      ? screens.filter((s): s is string => s !== null).join('\n\n')
      : 'Aucun écran métier n’est prévu pour ce rôle.',
    section('Vos tâches', tasks),
    section('Vos décisions', decisions),
    section(
      'Vos notifications',
      input.notifications.map((n) => `- ${md(n)}`),
    ),
    section('Écrans communs', common),
  );
}
