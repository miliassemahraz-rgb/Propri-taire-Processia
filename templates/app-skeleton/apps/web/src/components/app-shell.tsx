'use client';

import Image from 'next/image';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { branding } from '../branding/branding';
import { t, type MessageKey } from '../i18n';
import { api } from '../lib/api';
import { useSession } from '../lib/session';
import { Button, Loading } from './ui';

interface NavItem {
  href: string;
  label: MessageKey;
  /** Action exigée de la matrice des droits ; absente = tout utilisateur connecté. */
  action?: string;
}

const NAV: NavItem[] = [
  { href: '/tableau-de-bord', label: 'nav.dashboard' },
  { href: '/dossiers', label: 'nav.cases', action: 'case.read' },
  { href: '/notifications', label: 'nav.notifications' },
  { href: '/delegations', label: 'nav.delegations', action: 'delegation.manage' },
  { href: '/administration/utilisateurs', label: 'nav.users', action: 'user.read' },
  { href: '/administration/journal', label: 'nav.audit', action: 'audit.read' },
  { href: '/administration/conservation', label: 'nav.retention', action: 'retention.manage' },
  { href: '/mon-compte', label: 'nav.account' },
];

/** Coquille des pages connectées : en-tête, navigation selon les droits, contenu principal. */
export function AppShell({ children }: { children: ReactNode }) {
  const { state, can, logout } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const [unread, setUnread] = useState(0);

  useEffect(() => {
    if (state.status === 'anonymous' || state.status === 'partial') router.replace('/connexion');
  }, [state.status, router]);

  useEffect(() => {
    if (state.status !== 'ready') return;
    let cancelled = false;
    api<{ unread: number }>('/notifications')
      .then((result) => {
        if (!cancelled) setUnread(result.unread);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [state.status, pathname]);

  if (state.status !== 'ready') {
    return (
      <main id="contenu" tabIndex={-1} className="shell-main">
        <Loading />
      </main>
    );
  }

  return (
    <>
      <header className="shell-header">
        <Link href="/tableau-de-bord" className="brand">
          <Image
            src={branding.logo.src}
            alt={branding.logo.alt}
            width={32}
            height={32}
            unoptimized
          />
          <span>{branding.name}</span>
        </Link>
        <nav className="shell-nav" aria-label={t('a11y.mainNav')}>
          <ul>
            {NAV.filter((item) => item.action === undefined || can(item.action)).map((item) => (
              <li key={item.href}>
                <Link
                  href={item.href}
                  aria-current={pathname.startsWith(item.href) ? 'page' : undefined}
                >
                  {t(item.label)}
                  {item.href === '/notifications' && unread > 0 ? ` (${unread})` : ''}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className="shell-user">
          <span>{state.me.displayName}</span>
          <Button
            variant="secondary"
            onClick={() => {
              void logout().then(() => router.replace('/connexion'));
            }}
          >
            {t('nav.logout')}
          </Button>
        </div>
      </header>
      <main id="contenu" tabIndex={-1} className="shell-main">
        {children}
      </main>
    </>
  );
}
