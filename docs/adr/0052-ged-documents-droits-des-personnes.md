# 0052. GED, OCR, documents générés, indicateurs et droits des personnes dans l'application générée

- Statut : acceptée
- Date : 2026-12-20
- Références : `docs/specs/increment-2.md` sections 3.2, 4.2, 7 (WP-36) ; ADR 0002, 0033, 0046, 0051 ; [PO-432], [PO-440] à [PO-446]

## Contexte

WP-35 génère les fonctions de P03 et P04. WP-36 ajoute ce que le modèle décrit pour P05, P06 et P10 : pièces et GED (versions, recherche, OCR), écritures, anomalies, contrôles qualité, documents générés, indicateurs, conservation et droits des personnes, aide et assistant. Le runner n'autorise qu'une liste fermée de dépendances (contrôle de sécurité que Processia ne modifie pas).

## Décision

- **Aucune dépendance nouvelle** : PDF écrit à la main, recherche par `to_tsvector('french')`, adaptateur d'IA `http` sur `fetch`.
- **Port d'IA unique** (`AiPort`) pour l'OCR, l'aide et l'assistant : fournisseur factice par défaut ; le fournisseur réel est choisi par la configuration (`AI_PROVIDER`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`). Aucun identifiant de modèle dans le code ; ni texte reconnu ni donnée personnelle dans les journaux.
- **Une source par famille**, chacune marquée `@model` : types de document (`app_document_type`, formats acceptés), indicateurs (`app_indicator`, états observés), règles de conservation (`app_retention`, action à l'échéance). La conformité (`packages/checks`) les inventorie et exige leurs détails cités (codes `DOCUMENT_MIME_MISSING`, `INDICATOR_STATE_MISSING`, `RETENTION_ACTION_MISSING`). Les contrôles de sécurité ne changent pas.
- **Familles de WP-36 exigées selon le plan** : en portée complète (sans plan), `app_document_type`, `app_indicator` et `app_retention` ne sont exigés que si le code porte déjà au moins un marqueur de la famille ; avec un plan, seuls les éléments couverts le sont. Un projet de WP-35 n'échoue donc pas sur des familles qu'on ne lui a jamais demandées (même logique que le palier antérieur à WP-35, ADR 0051). Les détails cités entre guillemets (formats MIME) sont comparés avec leurs métacaractères échappés.
- **Pièces manquantes comptées dans la GED** (`REQUIRED_PIECE_TYPES`) et non saisies : solde de [PO-432].
- **Droits des personnes** : export et effacement par courriel, fiche de registre tirée des règles de conservation ; l'effacement conserve pièces et audit ; le job de conservation applique archive, anonymisation ou suppression.
- **Anomalies et écritures** : la règle de contrôle ne se relance que si le montant ou le statut de rapprochement change ; une anomalie résolue ou classée sans suite n'est jamais rouverte ni dupliquée ; une anomalie ouverte dont l'écart franchit le seuil passe en « majeure » et ouvre EXC-02.
- **Indicateurs rejoués** : `asOf` borne toutes les requêtes d'historique (`at <= asOf`) et l'état d'un dossier ou d'une relance à cette date est reconstitué depuis `workflow_history` ([PO-446]).
- **Enregistrements reproductibles** : `packages/test-fixtures/scripts/recording.mjs` (`build`, `check`, `replay`, `copyback`) ; `replay` refuse un dossier non vide sans marqueur et la racine du dépôt, `copyback` échoue en listant les fichiers modifiés sans fixture dans le profil produit `recording.json` depuis `spec.json` et les fichiers `.fixture` ; le profil `pilot-documents` étend `pilot-functions` (tâches T13 à T23) et le fournisseur factice les enchaîne (23 tâches) ou ne rejoue que T13 à T23 quand le modèle antérieur contient déjà les éléments de WP-36.
- **Consignes** : fragments `code.feature.{documents,indicators,rgpd,help}.fr.md`.

## Conséquences

Le code de l'application générée reste entièrement déduit du modèle. L'adaptateur d'IA réel n'est éprouvé que par un `fetch` injecté (aucun appel réel). Les seuils et formules par défaut sont ouverts au PO ([PO-443], [PO-446]).
