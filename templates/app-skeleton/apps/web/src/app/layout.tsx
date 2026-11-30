import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { branding, cssVariables } from '../branding/branding';
import { t } from '../i18n';
import { SessionProvider } from '../lib/session';
import './globals.css';

// La CSP à nonce de `src/proxy.ts` change à chaque requête : aucune page n'est prérendue.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: { default: branding.name, template: `%s · ${branding.name}` },
  description: t('app.tagline'),
  icons: { icon: branding.logo.src },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="fr" style={cssVariables()}>
      <body>
        <a className="skip-link" href="#contenu">
          {t('a11y.skipToContent')}
        </a>
        <SessionProvider>{children}</SessionProvider>
      </body>
    </html>
  );
}
