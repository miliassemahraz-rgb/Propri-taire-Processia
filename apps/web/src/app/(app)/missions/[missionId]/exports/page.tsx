import type { Metadata } from 'next';
import { t } from '@processia/i18n';
import { ExportsPage } from '../../../../../components/exports-page';

export const metadata: Metadata = { title: t('pages.missionExports') };

export default function Page() {
  return <ExportsPage />;
}
