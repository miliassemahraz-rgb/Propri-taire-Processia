/**
 * Gabarits des courriels (français). Les textes des courriels vivent ici, côté API : l'interface
 * web a son propre catalogue (`apps/web/src/i18n/fr.json`). Un gabarit ne reçoit que des
 * paramètres simples (références, titres) : jamais de contenu de document.
 */
export type MailTemplate =
  'account_created' | 'case_assigned' | 'document_uploaded' | 'delegation_received';

export interface MailParams {
  appName: string;
  link: string;
  [key: string]: string;
}

interface Rendered {
  subject: string;
  text: string;
}

const TEMPLATES: Record<MailTemplate, (p: MailParams) => Rendered> = {
  account_created: (p) => ({
    subject: `Votre compte ${p.appName}`,
    text: `Bonjour ${p.displayName ?? ''},\n\nUn compte ${p.appName} a été créé pour vous.\nConnectez-vous ici : ${p.link}\n\nVotre mot de passe initial vous a été transmis séparément.`,
  }),
  case_assigned: (p) => ({
    subject: `Dossier ${p.reference} : affectation`,
    text: `Bonjour,\n\nLe dossier ${p.reference} (${p.title}) vous a été affecté.\nOuvrir le dossier : ${p.link}`,
  }),
  document_uploaded: (p) => ({
    subject: `Dossier ${p.reference} : nouveau document`,
    text: `Bonjour,\n\nUn document a été déposé dans le dossier ${p.reference}.\nOuvrir le dossier : ${p.link}`,
  }),
  delegation_received: (p) => ({
    subject: `Délégation reçue`,
    text: `Bonjour,\n\n${p.delegator ?? 'Un collègue'} vous délègue temporairement le rôle « ${p.role ?? ''} » jusqu'au ${p.endsAt ?? ''}.\nOuvrir l'application : ${p.link}`,
  }),
};

export function isMailTemplate(value: string): value is MailTemplate {
  return value in TEMPLATES;
}

export function renderMail(template: MailTemplate, params: MailParams): Rendered {
  return TEMPLATES[template](params);
}
