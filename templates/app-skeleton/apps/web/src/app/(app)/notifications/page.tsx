'use client';

import Link from 'next/link';
import { Badge, Button, DataTable, Loading, Message, PageHeading } from '../../../components/ui';
import { t, tDynamic } from '../../../i18n';
import { api, errorText } from '../../../lib/api';
import { formatDateTime } from '../../../lib/format';
import { useApiData } from '../../../lib/use-api-data';

interface Item {
  id: string;
  kind: string;
  params: Record<string, string>;
  link: string | null;
  created_at: string;
  read_at: string | null;
}

/** Centre de notifications : personnel, avec marquage « lu » ; chaque notification a son courriel. */
export default function NotificationsPage() {
  const list = useApiData<{ items: Item[]; unread: number }>('/notifications');

  async function mark(path: string): Promise<void> {
    await api(path, { method: 'POST' });
    list.reload();
  }

  return (
    <>
      <title>{t('notifications.title')}</title>
      <PageHeading>{t('notifications.title')}</PageHeading>
      {list.error === undefined ? null : <Message kind="error">{errorText(list.error)}</Message>}
      {list.data === undefined ? (
        list.loading ? (
          <Loading />
        ) : null
      ) : list.data.items.length === 0 ? (
        <p>{t('common.empty')}</p>
      ) : (
        <>
          <div className="actions">
            <Button variant="secondary" onClick={() => void mark('/notifications/read-all')}>
              {t('notifications.markAllRead')}
            </Button>
          </div>
          <DataTable
            caption={t('notifications.caption')}
            head={[
              t('notifications.title'),
              t('common.date'),
              t('common.status'),
              t('common.actions'),
            ]}
          >
            {list.data.items.map((item) => (
              <tr key={item.id} className={item.read_at === null ? 'unread' : undefined}>
                <td>
                  {tDynamic('notifications.kinds', item.kind, 'errors.UNKNOWN', item.params)}
                  {item.link === null ? null : (
                    <>
                      {' '}
                      <Link href={item.link}>{t('notifications.open')}</Link>
                    </>
                  )}
                </td>
                <td>{formatDateTime(item.created_at)}</td>
                <td>
                  <Badge tone={item.read_at === null ? 'warn' : 'neutral'}>
                    {item.read_at === null ? t('notifications.unread') : t('notifications.read')}
                  </Badge>
                </td>
                <td>
                  {item.read_at === null ? (
                    <Button
                      variant="secondary"
                      onClick={() => void mark(`/notifications/${item.id}/read`)}
                    >
                      {t('notifications.markRead')}
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </DataTable>
        </>
      )}
    </>
  );
}
