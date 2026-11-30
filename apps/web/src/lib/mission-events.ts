import type { CollabStatelessMessage } from '@processia/contracts';

/**
 * Un message du serveur de coédition change-t-il ce que `MissionFrame` affiche (phase de la
 * mission) ? Seule une soumission validée fait avancer la phase (WP-16, WP-21) ; les autres états
 * sont relus aussi : la lecture est légère et évite de dupliquer la règle des phases côté web.
 */
export function shouldRefreshMission(message: CollabStatelessMessage, missionId: string): boolean {
  return message.type === 'submission.updated' && message.missionId === missionId;
}
