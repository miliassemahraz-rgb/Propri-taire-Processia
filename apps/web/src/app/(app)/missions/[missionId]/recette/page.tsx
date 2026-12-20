import type { Metadata } from 'next';
import { t } from '@processia/i18n';
import { RecettePage } from '../../../../../components/recette-page';

export const metadata: Metadata = { title: t('pages.missionRecette') };

export default function Page() {
  return <RecettePage />;
}
