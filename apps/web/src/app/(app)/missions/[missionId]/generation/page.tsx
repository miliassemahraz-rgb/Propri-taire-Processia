import type { Metadata } from 'next';
import { t } from '@processia/i18n';
import { GenerationPage } from '../../../../../components/generation-page';

export const metadata: Metadata = { title: t('pages.missionGeneration') };

export default function Page() {
  return <GenerationPage />;
}
