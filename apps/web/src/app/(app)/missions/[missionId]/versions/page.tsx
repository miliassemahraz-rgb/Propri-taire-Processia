import type { Metadata } from 'next';
import { t } from '@processia/i18n';
import { VersionsPage } from '../../../../../components/versions-page';

export const metadata: Metadata = { title: t('pages.missionVersions') };

export default function Page() {
  return <VersionsPage />;
}
