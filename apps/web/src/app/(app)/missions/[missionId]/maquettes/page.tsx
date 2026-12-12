import type { Metadata } from 'next';
import { t } from '@processia/i18n';
import { MockupsPage } from '../../../../../components/mockups/mockups-page';

export const metadata: Metadata = { title: t('pages.missionMockups') };

export default function Page() {
  return <MockupsPage />;
}
