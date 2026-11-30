# 0037. Dettes de l'incrément 1 : reprise des courriels, BPMN de la version figée, CI

- Statut : acceptée
- Date : 2026-11-30
- Références : section 7 (WP-27) de `docs/specs/increment-2.md`, ADR 0024, ADR 0028, ADR 0030, [PO-143], [PO-184], [PO-330] à [PO-335]

## Contexte

Les rapports des lots 16 à 26 laissaient six dettes : une CI jamais exécutée, un badge de phase figé après une validation, des courriels perdus quand le SMTP est indisponible, un scénario factice qui échoue sur une édition du texte, un validateur privé du BPMN complet de ce qu'il valide, et une clôture du TO-BE bloquée annoncée par un message générique. Deux de ces corrections touchent l'architecture (une migration, une route de lecture) et demandent une règle écrite.

## Décision

1. **Reprise des courriels** (migration `0005_notification_email_retry`). `notifications` reçoit `email_attempts` (échecs d'envoi) et `email_next_attempt_at` (prochain essai). `NotificationsService.dispatchPending(now)` ne sélectionne que les courriels en attente dont l'échéance est passée. Un échec incrémente le compteur et reporte l'essai de `30 s × 2^(échecs − 1)` (30 s, 1, 2, 4 min) ; au cinquième échec la ligne est abandonnée (`email_pending = false`, `emailed_at` reste vide) et l'abandon est journalisé en `error`. Un compte désactivé ou un type de notification sans courriel n'est pas un échec : la ligne est close sans reprise. Le journal ne porte que l'identifiant, le type et le nom de l'erreur, jamais l'adresse ni le texte. `now` est injectable : les tests rejouent les délais sans attendre.

2. **BPMN de la version figée** : `GET /missions/:id/submissions/:sid/bpmn/:diagramId` (`@Can('submission.read')`, donc ouverte au validateur et à l'équipe). Elle lit le modèle de la version de la soumission `as_is`, le réduit par `deliveredModel` (sans hypothèse, écart, constat ni optimisation, sans positions enregistrées), puis appelle `toBpmn` : la mise en page est recalculée, déterministe, et rien n'est écrit (contrairement à la route de la tête, qui enregistre les positions nouvelles). Une version figée ne change pas : le XML est gardé en mémoire par mission, version et diagramme (100 entrées). Le portail du validateur ajoute la vue « BPMN complet » (`BpmnView` avec `submissionId`) à la vue simplifiée et à l'alternative textuelle.

3. **Phase sans rechargement** : `MissionFrame` écoute `submission.updated` (serveur de coédition) et relit la mission. Aucun nouvel état serveur.

4. **Clôture bloquée du TO-BE** : l'API renvoie, dans `details`, le code des optimisations en cause (`blockers[].optimisation`, `dependencies`, et `optimisation` pour `COMPOSITION_FAILED`) ; l'interface (`closeGuidance`, `closeGuidanceText`) en tire un message guidé (cause, optimisation, suite à donner) et relit la vue. Aucune notification de l'équipe ([PO-333]).

5. **Scénario factice** : un processus dont le macroprocessus n'est ni dans le morceau ni dans le modèle connu (le contexte du pipeline le liste) fait inférer ce macroprocessus sans citation, avec une justification : une hypothèse, comme le ferait un vrai modèle ([PO-334]).

6. **CI** : le job `check` suit l'ordre du RUNBOOK (lint, typecheck, test, Chromium Playwright, services, test:int, build, E2E, acceptation). Il installe `libxml2-utils` et `fonts-liberation` (XSD des BPMN, rendu PDF et images), n'écrit aucun `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` (Chromium vient de `playwright install`, de la même version que `playwright-core`), laisse aux configurations Playwright le soin de `AUTH_RATE_LIMIT_PER_MINUTE`, et téléverse les rapports en cas d'échec.

## Alternatives écartées

- **File de tâches pg-boss pour les courriels** : un `retryLimit` suffirait, mais la boîte d'envoi transactionnelle garantit déjà qu'aucun courriel ne part avant l'événement ; la doubler d'une file compliquait l'ordre et la purge (ADR 0033). Deux colonnes suffisent.
- **Reprise infinie** : un SMTP durablement en panne ferait relire la boîte à chaque seconde sans fin ; la borne de cinq essais couvre une panne de huit minutes environ.
- **Enregistrer les positions de la version figée** : cela créerait des versions de modèle à la lecture d'un validateur, qui n'a pas le droit d'écrire.
- **Relire la phase par scrutation** : le message `submission.updated` existe déjà ; une scrutation ajouterait une charge continue.

## Conséquences

- La migration 0005 est additive (deux colonnes, valeurs par défaut) ; aucune table cloisonnée nouvelle, `PURGE_ORDER` est inchangé.
- La mise en page du BPMN du validateur peut différer de celle du consultant (positions enregistrées sur la tête) : la lecture est la même, pas le dessin.
- Les abandons de courriels ne sont visibles que dans le journal : l'exploitation (WP-41) devra décider d'une alerte ([PO-330]).
- Le premier passage de la CI sur GitHub reste à vérifier : voir `docs/wp/WP-27.md`.
