'use client';

import { useParams } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import {
  Badge,
  Button,
  DataTable,
  Loading,
  Message,
  PageHeading,
  SelectField,
  TextField,
} from '../../../../components/ui';
import { t } from '../../../../i18n';
import { api, errorText } from '../../../../lib/api';
import { formatDate, formatDateTime, formatSize } from '../../../../lib/format';
import { useSession } from '../../../../lib/session';
import { useApiData } from '../../../../lib/use-api-data';

interface CaseRow {
  id: string;
  reference: string;
  title: string;
  status: 'open' | 'closed';
  app_version: string;
  created_at: string;
  closed_at: string | null;
  retention_until: string | null;
}

interface DocumentRow {
  id: string;
  name: string;
  version: number;
  size_bytes: string;
  created_at: string;
  uploaded_by_name: string | null;
}

interface Person {
  id: string;
  display_name: string;
  kind: string;
}

export default function CaseDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { can } = useSession();
  const found = useApiData<{ case: CaseRow }>(`/cases/${id}`);
  const documents = useApiData<{ documents: DocumentRow[] }>(
    can('document.read') ? `/cases/${id}/documents` : null,
  );
  const assignees = useApiData<{ users: Person[] }>(
    can('case.assign') ? `/cases/${id}/assignments` : null,
  );
  const internal = useApiData<{ users: Person[] }>(
    can('case.assign') ? '/users/directory?kind=internal' : null,
  );
  const external = useApiData<{ users: Person[] }>(
    can('case.assign') ? '/users/directory?kind=external' : null,
  );

  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | undefined>();
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<string | undefined>): Promise<void> {
    setBusy(true);
    setMessage(undefined);
    try {
      const text = await work();
      if (text !== undefined) setMessage({ kind: 'success', text });
    } catch (caught) {
      setMessage({ kind: 'error', text: errorText(caught) });
    } finally {
      setBusy(false);
    }
  }

  function upload(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    void run(async () => {
      await api(`/cases/${id}/documents`, { method: 'POST', body: form });
      formElement.reset();
      documents.reload();
      return t('caseDetail.uploaded');
    });
  }

  function assign(event: FormEvent): void {
    event.preventDefault();
    void run(async () => {
      await api(`/cases/${id}/assignments`, { method: 'POST', body: { userId: pick } });
      setPick('');
      assignees.reload();
      return t('caseDetail.assigned');
    });
  }

  if (found.error !== undefined) return <Message kind="error">{errorText(found.error)}</Message>;
  if (found.data === undefined) return <Loading />;
  const row = found.data.case;
  const people = [...(internal.data?.users ?? []), ...(external.data?.users ?? [])].filter(
    (person) => !(assignees.data?.users ?? []).some((assigned) => assigned.id === person.id),
  );

  return (
    <>
      <title>{t('caseDetail.titleSuffix', { reference: row.reference })}</title>
      <PageHeading>{t('caseDetail.titleSuffix', { reference: row.reference })}</PageHeading>
      {message === undefined ? null : <Message kind={message.kind}>{message.text}</Message>}

      <section aria-labelledby="case-info">
        <h2 id="case-info">{t('caseDetail.info')}</h2>
        <dl>
          <dt>{t('cases.titleLabel')}</dt>
          <dd>{row.title}</dd>
          <dt>{t('common.status')}</dt>
          <dd>
            <Badge tone={row.status === 'open' ? 'ok' : 'neutral'}>
              {row.status === 'open' ? t('cases.open') : t('cases.closed')}
            </Badge>
          </dd>
          <dt>{t('caseDetail.appVersion')}</dt>
          <dd>{row.app_version}</dd>
          <dt>{t('caseDetail.createdAt')}</dt>
          <dd>{formatDateTime(row.created_at)}</dd>
          {row.closed_at === null ? null : (
            <>
              <dt>{t('caseDetail.closedAt')}</dt>
              <dd>{formatDateTime(row.closed_at)}</dd>
            </>
          )}
          {row.retention_until === null ? null : (
            <>
              <dt>{t('caseDetail.retentionUntil')}</dt>
              <dd>{formatDate(row.retention_until)}</dd>
            </>
          )}
        </dl>
        {row.status === 'open' && can('case.close') ? (
          <Button
            variant="secondary"
            busy={busy}
            onClick={() =>
              void run(async () => {
                await api(`/cases/${id}/close`, { method: 'POST' });
                found.reload();
                return t('caseDetail.closed');
              })
            }
          >
            {t('caseDetail.closeCase')}
          </Button>
        ) : null}
      </section>

      {can('case.assign') ? (
        <section aria-labelledby="case-assign">
          <h2 id="case-assign">{t('caseDetail.assignments')}</h2>
          {assignees.data === undefined || assignees.data.users.length === 0 ? (
            <p>{t('common.empty')}</p>
          ) : (
            <DataTable
              caption={t('caseDetail.assignCaption')}
              head={[t('common.name'), t('users.kind'), t('common.actions')]}
            >
              {assignees.data.users.map((person) => (
                <tr key={person.id}>
                  <td>{person.display_name}</td>
                  <td>
                    {person.kind === 'internal' ? t('common.internal') : t('common.external')}
                  </td>
                  <td>
                    <Button
                      variant="secondary"
                      onClick={() =>
                        void run(async () => {
                          await api(`/cases/${id}/assignments/${person.id}`, { method: 'DELETE' });
                          assignees.reload();
                          return undefined;
                        })
                      }
                    >
                      {t('caseDetail.unassign', { name: person.display_name })}
                    </Button>
                  </td>
                </tr>
              ))}
            </DataTable>
          )}
          <form className="panel" onSubmit={assign} noValidate>
            <SelectField
              label={t('caseDetail.assignUser')}
              name="assignee"
              value={pick}
              onChange={(event) => setPick(event.target.value)}
              required
            >
              <option value="">{t('caseDetail.pickUser')}</option>
              {people.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.display_name} (
                  {person.kind === 'internal' ? t('common.internal') : t('common.external')})
                </option>
              ))}
            </SelectField>
            <Button type="submit" busy={busy} disabled={pick === ''}>
              {t('caseDetail.assignSubmit')}
            </Button>
          </form>
        </section>
      ) : null}

      <section aria-labelledby="case-docs">
        <h2 id="case-docs">{t('caseDetail.documents')}</h2>
        {documents.data === undefined || documents.data.documents.length === 0 ? (
          <p>{t('common.empty')}</p>
        ) : (
          <DataTable
            caption={t('caseDetail.documentsCaption')}
            head={[
              t('caseDetail.documentName'),
              t('caseDetail.documentVersion'),
              t('caseDetail.documentSize'),
              t('caseDetail.documentBy'),
              t('common.date'),
            ]}
          >
            {documents.data.documents.map((document) => (
              <tr key={document.id}>
                <td>
                  <a
                    href={`/api/documents/${document.id}/download`}
                    aria-label={t('caseDetail.download', { name: document.name })}
                  >
                    {document.name}
                  </a>
                </td>
                <td>{document.version}</td>
                <td>{formatSize(Number(document.size_bytes))}</td>
                <td>{document.uploaded_by_name ?? t('common.none')}</td>
                <td>{formatDateTime(document.created_at)}</td>
              </tr>
            ))}
          </DataTable>
        )}
        {row.status === 'open' && can('document.upload') ? (
          <form className="panel" onSubmit={upload} noValidate>
            <h3>{t('caseDetail.upload')}</h3>
            <TextField
              label={t('caseDetail.uploadFile')}
              name="file"
              type="file"
              accept=".pdf,.png,.jpg,.jpeg,.txt,.csv,.docx,.xlsx"
              required
            />
            <Button type="submit" busy={busy}>
              {t('caseDetail.uploadSubmit')}
            </Button>
          </form>
        ) : null}
      </section>
    </>
  );
}
