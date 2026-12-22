/** Documentation technique : projection déterministe du modèle et des routes du code (aucune IA). */
import { appElementsOfKind, type AppModel } from '@processia/model';
import { code, doc, md, table } from './markdown.js';
import type { AppSurface } from './surface.js';

const yes = (value: boolean | undefined): string => (value === true ? 'oui' : '');

function lookup(model: AppModel) {
  return {
    label(id: string): string {
      const element = model.elements[id];
      return element === undefined ? '' : md(element.label);
    },
    labels(ids: readonly string[]): string {
      return ids.map((id) => this.label(id)).join(', ');
    },
  };
}

export function renderDataModel(model: AppModel): string {
  const names = lookup(model);
  const documents = appElementsOfKind(model, 'app_document_type');
  const retentions = appElementsOfKind(model, 'app_retention');
  return doc(
    '# Modèle de données',
    ...appElementsOfKind(model, 'app_entity').map((entity) =>
      doc(
        `## ${entity.code} : ${md(entity.label)}`,
        `Nom technique : ${code(entity.key)}.`,
        entity.description === undefined ? null : md(entity.description),
        table(
          ['Champ', 'Libellé', 'Type', 'Obligatoire', 'Unique', 'Donnée personnelle', 'Détail'],
          entity.fields.map((f) => [
            code(f.key),
            md(f.label),
            f.type,
            yes(f.required),
            yes(f.unique),
            yes(f.personalData),
            f.enumValues !== undefined
              ? f.enumValues.map((v) => md(v.label)).join(', ')
              : f.referenceEntityId !== undefined
                ? names.label(f.referenceEntityId)
                : f.documentTypeId !== undefined
                  ? names.label(f.documentTypeId)
                  : '',
          ]),
        ),
        entity.constraints.length === 0
          ? null
          : entity.constraints.map((c) => `- Contrainte : ${md(c.description)}`).join('\n'),
      ).trimEnd(),
    ),
    '## Types de pièces',
    table(
      ['Code', 'Pièce', 'Objet', 'Formats', 'Taille maximale', 'Versions', 'Lecture par l’IA'],
      documents.map((d) => [
        d.code,
        md(d.label),
        d.entityId === undefined ? '' : names.label(d.entityId),
        d.acceptedMimes.map(md).join(', '),
        `${String(d.maxSizeMb)} Mo`,
        yes(d.versioned),
        yes(d.ocr),
      ]),
    ),
    '## Conservation',
    table(
      ['Code', 'Porte sur', 'Durée', 'Base légale', 'À l’échéance'],
      retentions.map((r) => [
        r.code,
        names.label(r.subject.kind === 'entity' ? r.subject.entityId : r.subject.documentTypeId),
        `${String(r.months)} mois`,
        md(r.legalBasis),
        { delete: 'suppression', anonymise: 'anonymisation', archive: 'archivage' }[r.onExpiry],
      ]),
    ),
  );
}

export function renderWorkflows(model: AppModel): string {
  const names = lookup(model);
  const workflows = appElementsOfKind(model, 'app_workflow').map((w) => {
    const state = (key: string): string => md(w.states.find((s) => s.key === key)?.label ?? key);
    return doc(
      `## ${w.code} : ${md(w.label)}`,
      `Objet piloté : ${names.label(w.entityId)}.`,
      '### États',
      table(
        ['État', 'Nature', 'Tâche', 'Affectée à', 'Délai', 'Relances', 'Escalade'],
        w.states.map((s) => [
          `${md(s.label)} (${code(s.key)})`,
          s.initial === true ? 'initial' : s.final === true ? 'final' : '',
          s.task === undefined ? '' : md(s.task.label),
          s.task === undefined ? '' : names.labels(s.task.assigneeRoleIds),
          s.task?.dueDays === undefined ? '' : `${String(s.task.dueDays)} j`,
          (s.task?.reminderAfterDays ?? []).map((d) => `${String(d)} j`).join(', '),
          s.task?.escalation === undefined
            ? ''
            : `${String(s.task.escalation.afterDays)} j vers ${names.label(s.task.escalation.toRoleId)}`,
        ]),
      ),
      '### Transitions',
      table(
        ['Transition', 'De', 'Vers', 'Rôles', 'Condition'],
        w.transitions.map((t) => [
          `${md(t.label)} (${code(t.key)})`,
          state(t.from),
          state(t.to),
          names.labels(t.roleIds),
          t.condition === undefined ? '' : md(t.condition),
        ]),
      ),
    ).trimEnd();
  });
  return doc(
    '# Circuits de traitement',
    ...workflows,
    '## Exceptions',
    table(
      ['Code', 'Exception', 'Circuit', 'Étapes'],
      appElementsOfKind(model, 'app_exception').map((e) => [
        e.code,
        md(e.label),
        names.label(e.workflowId),
        e.circuit.map((s) => `${md(s.label)} (${names.label(s.roleId)})`).join(' puis '),
      ]),
    ),
    '## Notifications',
    table(
      ['Code', 'Notification', 'Canaux', 'Objet du message'],
      appElementsOfKind(model, 'app_notification').map((n) => [
        n.code,
        md(n.label),
        n.channels.map((c) => (c === 'email' ? 'courriel' : 'application')).join(', '),
        md(n.template.subject),
      ]),
    ),
    '## Indicateurs',
    table(
      ['Code', 'Indicateur', 'Circuit', 'Unité', 'Lecteurs'],
      appElementsOfKind(model, 'app_indicator').map((i) => [
        i.code,
        md(i.label),
        names.label(i.workflowId),
        { days: 'jours', percent: '%', count: 'nombre' }[i.unit],
        names.labels(i.roleIds),
      ]),
    ),
  );
}

export function renderRules(model: AppModel): string {
  const names = lookup(model);
  const rules = appElementsOfKind(model, 'app_rule').map((rule) =>
    doc(
      `## ${rule.code} : ${md(rule.label)}`,
      rule.description === undefined ? null : md(rule.description),
      rule.hitPolicy === 'first'
        ? 'La première ligne qui correspond s’applique.'
        : 'Une seule ligne doit correspondre.',
      table(
        [
          ...rule.inputs.map((c) => `Si : ${md(c.label)}`),
          ...rule.outputs.map((c) => `Alors : ${md(c.label)}`),
        ],
        rule.rows.map((row) => [
          ...rule.inputs.map((c) => md(String(row.when[c.key] ?? 'toute valeur'))),
          ...rule.outputs.map((c) => md(String(row.then[c.key] ?? ''))),
        ]),
      ),
      rule.legalReference === undefined ? null : `Référence : ${md(rule.legalReference)}.`,
    ).trimEnd(),
  );
  const permissions = appElementsOfKind(model, 'app_permission');
  return doc(
    '# Règles et droits',
    ...(rules.length === 0 ? ['Aucune table de décision.'] : rules),
    '## Droits par rôle',
    table(
      ['Code', 'Rôle', 'Objet', 'Actions', 'Portée', 'Champs restreints', 'Délégation'],
      permissions.map((p) => [
        p.code,
        names.label(p.roleId),
        names.label(p.entityId),
        p.actions.join(', '),
        { all: 'tous', assigned: 'affectés', owned: 'les siens' }[p.scope],
        p.fieldRestrictions
          .map((r) => `${code(r.fieldKey)} ${r.access === 'hidden' ? 'masqué' : 'lecture seule'}`)
          .join(', '),
        p.delegations
          .map((d) => `${names.label(d.toRoleId)}, ${String(d.maxDays)} j au plus`)
          .join(' ; '),
      ]),
    ),
  );
}

export function renderApi(surface: AppSurface): string {
  return doc(
    '# Routes de l’API',
    'Liste lue dans les contrôleurs du code livré. Le navigateur les appelle sous le préfixe `/api` ; toute route non publique exige une session et, pour une modification, le jeton anti-rejeu (`x-csrf-token`).',
    table(
      ['Route', 'Contrôleur', 'Accès'],
      surface.routes.map((r) => [
        code(r.id),
        r.controller,
        r.policy === 'Can'
          ? `droit ${code(r.action ?? '')}`
          : r.policy === 'Public'
            ? 'publique'
            : r.policy === null
              ? 'non déclaré'
              : 'utilisateur connecté',
      ]),
    ),
  );
}

export function renderScreens(model: AppModel, surface: AppSurface): string {
  const names = lookup(model);
  return doc(
    '# Écrans',
    table(
      ['Code', 'Écran', 'Adresse', 'Rôles'],
      appElementsOfKind(model, 'app_screen').flatMap((screen) => {
        const route = surface.screens.get(screen.key);
        if (route === undefined) return [];
        return [[screen.code, md(screen.label), code(route), names.labels(screen.roleIds)]];
      }),
    ),
  );
}
