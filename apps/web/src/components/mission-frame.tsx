'use client';

import Link from 'next/link';
import { useParams, usePathname } from 'next/navigation';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { MissionSummary } from '@processia/contracts';
import { t } from '@processia/i18n';
import { Notice, StatusBadge } from '@processia/ui';
import { CollabProvider, useMissionEvents } from '../lib/collab';
import { errorMessage } from '../lib/errors';
import { useSession } from '../lib/session';
import { PresenceBar } from './presence-bar';
import { endpoints } from '../lib/endpoints';
import { shouldRefreshMission } from '../lib/mission-events';

const MissionContext = createContext<MissionSummary | null>(null);

/** Mission courante, disponible sous `MissionFrame`. */
export function useMission(): MissionSummary {
  const mission = useContext(MissionContext);
  if (mission === null) throw new Error('useMission doit être appelé sous MissionFrame.');
  return mission;
}

type Loaded =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; mission: MissionSummary; simulated: boolean };

/**
 * Relit la mission quand une soumission change d'état (validation par le client : la phase avance).
 * Sans cela, le badge de phase et la navigation d'un consultant déjà connecté resteraient figés
 * jusqu'au rechargement (constat WP-21). Une relecture échouée est ignorée : l'ancien état reste.
 */
function MissionRefresher({
  missionId,
  onMission,
}: {
  missionId: string;
  onMission: (mission: MissionSummary) => void;
}) {
  useMissionEvents((message) => {
    if (!shouldRefreshMission(message, missionId)) return;
    endpoints.getMission(missionId).then(onMission, () => undefined);
  });
  return null;
}

/** En-tête de mission, bandeau « IA simulée » et navigation propre à la mission. */
export function MissionFrame({ children }: { children: ReactNode }) {
  const params = useParams<{ missionId: string }>();
  const missionId = params.missionId;
  const pathname = usePathname();
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const { state: session } = useSession();
  const navRef = useRef<HTMLElement>(null);

  // La barre d'onglets défile dans son propre conteneur : l'onglet actif est amené en vue.
  useEffect(() => {
    const active = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (active === null || active === undefined) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    active.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
      behavior: reduce ? 'auto' : 'smooth',
    });
  }, [pathname, loaded.status, session.status]);

  useEffect(() => {
    let cancelled = false;
    setLoaded({ status: 'loading' });
    (async () => {
      try {
        const [mission, ai] = await Promise.all([
          endpoints.getMission(missionId),
          endpoints.aiStatus(missionId),
        ]);
        if (!cancelled) setLoaded({ status: 'ready', mission, simulated: ai.simulated });
      } catch (error) {
        if (!cancelled) setLoaded({ status: 'error', message: errorMessage(error) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [missionId]);

  const refreshMission = (next: MissionSummary): void =>
    setLoaded((current) => (current.status === 'ready' ? { ...current, mission: next } : current));

  if (loaded.status === 'loading') return <p role="status">{t('ui.loading')}</p>;
  if (loaded.status === 'error') {
    return (
      <Notice tone="danger" role="alert">
        {loaded.message}
      </Notice>
    );
  }

  const { mission, simulated } = loaded;
  if (session.status !== 'ready') return <p role="status">{t('ui.loading')}</p>;
  const base = `/missions/${missionId}`;
  // Le validateur n'a que le tableau de bord et le portail de validation (spécification 3.5).
  const links =
    mission.myRole === 'validator'
      ? [
          { href: base, label: t('shell.nav.dashboard') },
          { href: `${base}/validation`, label: t('shell.nav.validation') },
        ]
      : [
          { href: base, label: t('shell.nav.dashboard') },
          { href: `${base}/analyse`, label: t('shell.nav.analysis') },
          { href: `${base}/livrables`, label: t('shell.nav.deliverables') },
          { href: `${base}/cartographie`, label: t('shell.nav.mapping') },
          { href: `${base}/diagnostic`, label: t('shell.nav.diagnostic') },
          { href: `${base}/to-be`, label: t('shell.nav.toBe') },
          { href: `${base}/conception`, label: t('shell.nav.conception') },
          { href: `${base}/maquettes`, label: t('shell.nav.mockups') },
          { href: `${base}/validation`, label: t('shell.nav.validation') },
          { href: `${base}/generation`, label: t('shell.nav.generation') },
          { href: `${base}/recette`, label: t('shell.nav.recette') },
          { href: `${base}/versions`, label: t('shell.nav.versions') },
          { href: `${base}/exports`, label: t('shell.nav.exports') },
          { href: `${base}/equipe`, label: t('shell.nav.team') },
        ];

  return (
    <MissionContext.Provider value={mission}>
      <CollabProvider missionId={mission.id} myRole={mission.myRole} user={session.me.user}>
        <MissionRefresher missionId={mission.id} onMission={refreshMission} />
        {simulated ? (
          <div className="sim-banner" role="note">
            <strong>{t('shell.simulatedAi.banner')}</strong>
            <span>{t('shell.simulatedAi.detail')}</span>
          </div>
        ) : null}
        <header className="mission-header">
          <div>
            <p className="muted small">{mission.clientName}</p>
            <p className="mission-name">{mission.name}</p>
          </div>
          <div className="mission-badges">
            <StatusBadge tone="info">{t(`phases.${mission.phase}`)}</StatusBadge>
            {mission.myRole === null ? <StatusBadge>{t('missions.readOnly')}</StatusBadge> : null}
          </div>
          <PresenceBar />
        </header>
        <nav ref={navRef} aria-label={t('a11y.missionNav')} className="subnav">
          {links.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className="subnav-link"
              aria-current={pathname === link.href ? 'page' : undefined}
            >
              {link.label}
            </Link>
          ))}
        </nav>
        {children}
      </CollabProvider>
    </MissionContext.Provider>
  );
}
