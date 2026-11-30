'use client';

import { DataTable, Loading, Message, PageHeading } from '../../../components/ui';
import { t } from '../../../i18n';
import { errorText } from '../../../lib/api';
import { useSession } from '../../../lib/session';
import { useApiData } from '../../../lib/use-api-data';

interface CaseSummary {
  id: string;
  status: 'open' | 'closed';
}

export default function DashboardPage() {
  const { state, can } = useSession();
  const cases = useApiData<{ cases: CaseSummary[] }>(can('case.read') ? '/cases' : null);
  const notifications = useApiData<{ unread: number }>('/notifications');
  const registry = useApiData<{
    versions: { app_version: string; status: string; count: number }[];
  }>(can('registry.read') ? '/cases/registry' : null);

  if (state.status !== 'ready') return <Loading />;
  const open = cases.data?.cases.filter((row) => row.status === 'open').length;

  return (
    <>
      <title>{t('dashboard.title')}</title>
      <PageHeading>{t('dashboard.title')}</PageHeading>
      <p>{t('dashboard.welcome', { name: state.me.displayName })}</p>
      {cases.error === undefined ? null : <Message kind="error">{errorText(cases.error)}</Message>}
      <ul className="list-plain">
        {notifications.data === undefined ? null : (
          <li>{t('dashboard.unread', { count: notifications.data.unread })}</li>
        )}
        {open === undefined ? null : <li>{t('dashboard.casesOpen', { count: open })}</li>}
      </ul>
      {registry.data === undefined ? null : (
        <>
          <h2>{t('dashboard.registryTitle')}</h2>
          <DataTable
            caption={t('dashboard.registryCaption')}
            head={[
              t('dashboard.registryVersion'),
              t('common.status'),
              t('dashboard.registryCount'),
            ]}
          >
            {registry.data.versions.map((row) => (
              <tr key={`${row.app_version}-${row.status}`}>
                <td>{row.app_version}</td>
                <td>{row.status === 'open' ? t('cases.open') : t('cases.closed')}</td>
                <td>{row.count}</td>
              </tr>
            ))}
          </DataTable>
        </>
      )}
    </>
  );
}
