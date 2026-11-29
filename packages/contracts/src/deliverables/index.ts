import { z } from 'zod';

/** Contrats des livrables de l'étape 1 et des exports du dossier d'analyse (WP-15). */

export const EXPORT_FORMATS = ['docx', 'pdf', 'xlsx'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** Finalité (`artifacts.purpose`) des exports du dossier d'analyse ; `kind` est le format. */
export const DOSSIER_PURPOSE = 'analysis_dossier';
/** Finalité des exports joints à une soumission de validation : version figée (WP-16). */
export const SUBMISSION_PURPOSE = 'submission';
/** Type d'exécution (`analysis_runs.kind`) d'un export. */
export const EXPORT_RUN_KIND = 'export';

/** Finalité (`artifacts.purpose`) des exports du rapport de mission (WP-24). */
export const REPORT_PURPOSE = 'mission_report';

/** Ce que produit un export : le dossier d'analyse (WP-15) ou le rapport de mission (WP-24). */
export const EXPORT_KINDS = ['dossier', 'report'] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

export const startExportSchema = z.object({ format: z.enum(EXPORT_FORMATS) });
export type StartExportRequest = z.infer<typeof startExportSchema>;

/** `GET exports?kind=` : le dossier d'analyse par défaut, ou les rapports de mission. */
export const listExportsQuerySchema = z.object({ kind: z.enum(EXPORT_KINDS).default('dossier') });
export type ListExportsQuery = z.infer<typeof listExportsQuerySchema>;

/** Version projetée par un export BPMN : l'AS-IS validé, ou le TO-BE recomposé à la clôture. */
export const BPMN_ZIP_SCOPES = ['as_is', 'to_be'] as const;
export type BpmnZipScope = (typeof BPMN_ZIP_SCOPES)[number];
export const bpmnZipQuerySchema = z.object({ scope: z.enum(BPMN_ZIP_SCOPES) });
export type BpmnZipQuery = z.infer<typeof bpmnZipQuerySchema>;

/** Ce que le rapport de mission et l'export BPMN peuvent projeter aujourd'hui (page « Exports »). */
export interface ExportsOverviewDto {
  /** Version de l'AS-IS validé par le client ; `null` tant qu'il ne l'est pas. */
  asIsVersion: number | null;
  /** Version de tête du modèle (le rapport s'appuie sur elle quand le TO-BE n'est pas clos). */
  headVersion: number;
  /** Version du TO-BE recomposé à la clôture de sa validation ; `null` tant qu'il n'est pas clos. */
  toBeVersion: number | null;
  /** Nombre d'optimisations soumises (confirmées) dans la version qui alimente le rapport. */
  optimisationCount: number;
  /** Nombre de constats confirmés dans la version qui alimente le rapport. */
  findingCount: number;
}

export interface StartExportResult {
  runId: string;
  /** Version du modèle figée pour cet export. */
  modelVersion: number;
}

/** Artefact d'export : lié à une version du modèle, avec son empreinte sha256. */
export interface ExportArtifactDto {
  id: string;
  format: ExportFormat;
  modelVersion: number;
  sha256: string;
  filename: string;
  createdAt: string;
  createdBy: string | null;
}

/**
 * Tableau d'un livrable. Les adaptateurs (aperçu web, Word, PDF, Excel) le restituent tel quel :
 * les textes sont déjà issus du catalogue i18n. `rowHeader` : la première colonne porte l'en-tête
 * de chaque ligne (matrice RACI accessible : `<th scope="row">`).
 */
export interface DocTable {
  id: string;
  caption: string;
  columns: string[];
  rows: string[][];
  rowHeader: boolean;
  /** Nom de la feuille Excel (31 caractères au plus, unique dans le dossier). */
  sheet: string;
  /** Texte affiché à la place du tableau quand il n'a aucune ligne. */
  empty: string;
  /** Colonnes (indices) dont les cellules sont des nombres : Excel les écrit comme tels (WP-24). */
  numericColumns?: number[];
}

export type DocBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'note'; text: string }
  | { type: 'heading'; text: string }
  /**
   * Diagramme du rapport de mission (WP-24) : l'image est fournie à part, par le rendu, sous cet
   * identifiant ; `caption` en est le titre (signet), `alt` l'alternative textuelle.
   */
  | { type: 'figure'; id: string; diagram: string; caption: string; alt: string }
  | { type: 'table'; table: DocTable };

export interface DocSection {
  id: string;
  title: string;
  blocks: DocBlock[];
}

export interface DocCoverEntry {
  label: string;
  value: string;
}

/** Contenu du dossier d'analyse : 4 livrables et annexe, sans hypothèse (CDC 3.4). */
export interface DossierDocument {
  title: string;
  subtitle: string;
  language: 'fr';
  cover: DocCoverEntry[];
  /** Mentions placées après la page de garde (statuts, absence d'hypothèse). */
  notices: string[];
  deliverables: DocSection[];
  annex: DocSection;
  /** Version du modèle projetée. */
  modelVersion: number;
}

/** Aperçu HTML des livrables (page « Livrables ») : le document de la version demandée. */
export interface DeliverablesPreviewDto {
  version: number;
  document: DossierDocument;
}
