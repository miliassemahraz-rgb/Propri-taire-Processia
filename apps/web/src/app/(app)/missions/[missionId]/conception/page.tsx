import type { Metadata } from 'next';
import { t } from '@processia/i18n';
import { ApplicationDesignPage } from '../../../../../components/application-design-page';

export const metadata: Metadata = { title: t('pages.missionConception') };

export default function Page() {
  return <ApplicationDesignPage />;
}
