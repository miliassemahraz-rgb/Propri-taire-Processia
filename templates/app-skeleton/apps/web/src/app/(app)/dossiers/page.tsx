'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import {
  Badge,
  Button,
  DataTable,
  Loading,
  Message,
  PageHeading,
  TextField,
} from '../../../components/ui';
import { t } from '../../../i18n';
import { api, errorText } from '../../../lib/api';
import { formatDate } from '../../../lib/format';
import { useSession } from '../../../lib/session';
import { useApiData } from '../../../lib/use-api-data';

interface CaseRow {
  id: string;
  reference: string;
  title: string;
  status: 'open' | 'closed';
  app_version: string;
  created_at: string;
}

export default function CasesPage() {
  const { can } = useSession();
  const list = useApiData<{ cases: CaseRow[] }>('/cases');
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [created, setCreated] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  async function create(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    setCreated(undefined);
    try {
      const row = await api<CaseRow>('/cases', { method: 'POST', body: { title } });
      setTitle('');
      setCreated(t('cases.created', { reference: row.reference }));
      list.reload();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <title>{t('cases.title')}</title>
      <PageHeading>{t('cases.title')}</PageHeading>
      {list.error === undefined ? null : <Message kind="error">{errorText(list.error)}</Message>}
      {list.loading && list.data === undefined ? <Loading /> : null}
      {list.data === undefined ? null : list.data.cases.length === 0 ? (
        <p>{t('common.empty')}</p>
      ) : (
        <DataTable
          caption={t('cases.caption')}
          head={[
            t('cases.reference'),
            t('cases.titleLabel'),
            t('common.status'),
            t('common.version'),
            t('common.date'),
          ]}
        >
          {list.data.cases.map((row) => (
            <tr key={row.id}>
              <td>
                <Link
                  href={`/dossiers/${row.id}`}
                  aria-label={t('cases.openCase', { reference: row.reference })}
                >
                  {row.reference}
                </Link>
              </td>
              <td>{row.title}</td>
              <td>
                <Badge tone={row.status === 'open' ? 'ok' : 'neutral'}>
                  {row.status === 'open' ? t('cases.open') : t('cases.closed')}
                </Badge>
              </td>
              <td>{row.app_version}</td>
              <td>{formatDate(row.created_at)}</td>
            </tr>
          ))}
        </DataTable>
      )}
      {can('case.create') ? (
        <section className="panel" aria-labelledby="new-case">
          <h2 id="new-case">{t('cases.newTitle')}</h2>
          {error === undefined ? null : <Message kind="error">{error}</Message>}
          {created === undefined ? null : <Message kind="success">{created}</Message>}
          <form onSubmit={(event) => void create(event)} noValidate>
            <TextField
              label={t('cases.titleLabel')}
              name="title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              required
            />
            <Button type="submit" busy={busy}>
              {t('common.create')}
            </Button>
          </form>
        </section>
      ) : null}
    </>
  );
}
