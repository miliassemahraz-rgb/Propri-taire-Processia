# 0033. Conservation et purge d'une mission

- Statut : acceptée
- Date : 2026-11-29
- Références : spécification 3.3 et section 7 (WP-25), CDC 5 (conservation), ADR 0003, ADR 0012, [PO-222] à [PO-225]

## Contexte

`missions.retention_until` est renseigné à la création (durée du client, `clients.default_retention_months`) depuis WP-06, mais rien ne l'exploite. Le périmètre demande une purge manuelle par l'administrateur : lignes de la mission, objets S3 et documents Yjs supprimés, une trace minimale conservée dans `audit_log`.

## Décision

1. **Une action de la matrice, `mission.purge`**, réservée à l'administrateur (portée globale). Routes : `GET /admin/retention` (missions et échéances), `PUT /missions/:id/retention` (nouvelle échéance ou aucune), `POST /missions/:id/purge` (corps `{ confirmName }`). Les responsables de mission, consultants et validateurs reçoivent 403.
2. **La purge supprime la mission entière**, ligne de `missions` comprise : les 15 tables cloisonnées (`PURGE_ORDER`, dans l'ordre des clés étrangères, vérifié par test contre `MISSION_SCOPED_TABLES` : une table cloisonnée ajoutée plus tard sans être purgée fait échouer le test), puis `notifications`, `invitations`, `mission_members` et `missions`. Les documents Yjs sont les lignes de `yjs_documents`. Tout se fait dans une transaction `withMission` (la RLS reste active : une purge ne peut toucher qu'une mission), la trace d'audit y est écrite avant la validation.
3. **Objets S3 : suppression par préfixe**, `missions/<id>/` dans les deux buckets (listage paginé, `DeleteObjects` par lots de 1 000), sans passer par les lignes : les objets orphelins partent aussi. Les objets sont supprimés **avant** la base : une panne de la base laisse une mission sans fichiers mais intacte, que la purge relancée termine ; l'ordre inverse laisserait des fichiers sans index.
4. **Garde-fous.** Le nom exact de la mission doit être retapé (400 `VALIDATION_ERROR`, raison `CONFIRMATION_MISMATCH`) ; une exécution `queued` ou `running` bloque (409 `CONFLICT`, raison `RUNS_IN_PROGRESS`). Purger avant l'échéance est permis (l'interface le signale) : l'administrateur est responsable.
5. **Trace minimale** : une ligne `audit_log` (`mission.purged`, acteur, `mission_id`, IP) dont la charge est l'identifiant du client, l'échéance, le nombre d'objets et de lignes par table. Ni le nom, ni un contenu. Les lignes d'audit antérieures de la mission restent (le rôle applicatif n'a ni `UPDATE` ni `DELETE` sur `audit_log`).
6. **Interface** : page d'administration « Conservation » (`/administration/conservation`) : tableau des missions et des échéances, état « Échéance dépassée », bouton « Purger » ouvrant un dialogue qui demande de retaper le nom.

## Alternatives écartées

- Purge automatique à l'échéance : une suppression irréversible sans décision humaine contredit l'esprit du produit ; reste manuelle [PO-222].
- Conserver la ligne `missions` (marquée purgée) : la contrainte demande « aucune ligne » ; le nom de la mission est lui-même une donnée du client.
- Se reposer sur `ON DELETE CASCADE` seul : correct pour la base, mais invisible dans le compte rendu et sans comptage ; l'ordre explicite documente le périmètre.
- Supprimer la base avant S3 : laisserait des objets introuvables.

## Conséquences

- Aucune migration (la colonne existe) ; 0005 reste libre.
- Ne sont pas couverts : les sauvegardes de PostgreSQL et de S3, les charges utiles des tâches pg-boss (identifiants seulement), les documents encore chargés en mémoire par le serveur de coédition (leur écriture suivante échoue sur la clé étrangère et est consignée). Voir [PO-225] et le rapport de WP-25.
