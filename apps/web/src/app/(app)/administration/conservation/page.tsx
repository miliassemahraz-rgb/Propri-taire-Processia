import type { Metadata } from 'next';
import { t } from '@processia/i18n';
import { AdminRetentionPage } from '../../../../components/admin-retention';

export const metadata: Metadata = { title: t('pages.adminRetention') };

export default function Page() {
  return <AdminRetentionPage />;
}
