import type { Metadata } from 'next';
import { t } from '@processia/i18n';
import { OptimisationsPage } from '../../../../../components/optimisations-page';

export const metadata: Metadata = { title: t('pages.missionToBe') };

export default function Page() {
  return <OptimisationsPage />;
}
