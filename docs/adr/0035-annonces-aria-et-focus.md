# 0035. Annonces ARIA des progressions et du temps réel, focus visible

- Statut : acceptée
- Date : 2026-11-29
- Références : section 7 (WP-25), RGAA 7.1, 10.7, 12.8, ADR 0010, ADR 0019, [PO-220]

## Contexte

Les jauges de progression (`role="progressbar"`) ne sont pas annoncées par les lecteurs d'écran quand leur valeur change, et l'état de la coédition ou l'arrivée d'une nouvelle version du modèle ne produisaient aucune annonce. Quelques éléments (options de liste, panneau d'onglet) n'avaient pas d'indicateur de focus propre.

## Décision

1. **`ProgressMeter` annonce ses paliers** (`announce`, désactivé par défaut) : une région `role="status"` masquée visuellement reçoit « <libellé> : <valeur> » à chaque palier de 25 % (0, 25, 50, 75, 100). Activé pour les exécutions (analyse, hypothèses, cartographie, diagnostic, optimisations, exports), pas pour les taux de complétude statiques (liste des missions, tableau de bord, questionnement).
2. **Temps réel** : la ligne « Version du modèle » de la page Analyse et le badge d'état de la coédition (`PresenceBar`) sont des régions `status` ; l'arrivée d'un collègue l'était déjà. Les toasts utilisent la région de React Aria.
3. **Focus** : le contour de 3 px existe déjà sur `:focus-visible` et sur les composants React Aria ; les options de liste et le panneau d'onglet reçoivent le leur (`data-focus-visible`), le fond seul ne suffisant pas (RGAA 10.7).
4. **Vérification automatique** : `z-durcissement.spec.ts` parcourt toutes les pages (liste déduite de `apps/web/src/app`), pour l'administrateur, le consultant et le validateur : axe-core sans violation `serious` ou `critical`, aucun `tabindex` positif (ordre de tabulation = ordre du document), aucune violation de CSP ; puis le lien d'évitement en premier de la tabulation, un indicateur de focus sur chaque élément atteint, et l'annonce de la progression.

## Alternatives écartées

- Annoncer chaque pourcentage : sature la synthèse vocale pendant une analyse de plusieurs minutes.
- `aria-live` sur la jauge elle-même : les lecteurs d'écran n'annoncent pas de façon fiable un rôle `progressbar` en direct.

## Conséquences

- Aucun test avec un vrai lecteur d'écran n'a été fait (hors périmètre des agents) : l'audit RGAA manuel reste à faire [PO-220].
- Une page nouvelle est couverte par axe-core sans écrire de test, tant qu'elle est un `page.tsx` de `apps/web/src/app`.
