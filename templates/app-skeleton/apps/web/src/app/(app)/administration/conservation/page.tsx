'use client';

import { useState, type FormEvent } from 'react';
import {
  Button,
  DataTable,
  Loading,
  Message,
  PageHeading,
  SelectField,
  TextField,
} from '../../../../components/ui';
import { t, tDynamic } from '../../../../i18n';
import { api, errorText } from '../../../../lib/api';
import { formatDate } from '../../../../lib/format';
import { useApiData } from '../../../../lib/use-api-data';

interface Overview {
  policies: { entity: string; months: number }[];
  dueCases: { id: string; reference: string; retention_until: string }[];
}

/** Conservation (RGPD) : durées par catégorie, dossiers échus, purge définitive d'un dossier. */
export default function RetentionPage() {
  const overview = useApiData<Overview>('/retention');
  const cases = useApiData<{
    cases: { id: string; reference: string; title: string; status: string }[];
  }>('/cases');
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | undefined>();
  const [months, setMonths] = useState<Record<string, string>>({});
  const [target, setTarget] = useState('');
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<string>): Promise<void> {
    setBusy(true);
    setMessage(undefined);
    try {
      setMessage({ kind: 'success', text: await work() });
      overview.reload();
      cases.reload();
    } catch (caught) {
      setMessage({ kind: 'error', text: errorText(caught) });
    } finally {
      setBusy(false);
    }
  }

  function purge(event: FormEvent): void {
    event.preventDefault();
    void run(async () => {
      const result = await api<{ reference: string; objectsDeleted: number }>(
        `/retention/cases/${target}/purge`,
        { method: 'POST', body: { reference } },
      );
      setTarget('');
      setReference('');
      return t('retention.purged', { reference: result.reference, count: result.objectsDeleted });
    });
  }

  return (
    <>
      <title>{t('retention.title')}</title>
      <PageHeading>{t('retention.title')}</PageHeading>
      <p>{t('retention.intro')}</p>
      {message === undefined ? null : <Message kind={message.kind}>{message.text}</Message>}
      {overview.data === undefined ? (
        <Loading />
      ) : (
        <>
          <DataTable
            caption={t('retention.policiesCaption')}
            head={[t('retention.entity'), t('retention.months'), t('common.actions')]}
          >
            {overview.data.policies.map((policy) => {
              const label = tDynamic('retention.entities', policy.entity, 'common.none');
              return (
                <tr key={policy.entity}>
                  <td>{label}</td>
                  <td>
                    <TextField
                      label={`${t('retention.months')} : ${label}`}
                      type="number"
                      min={1}
                      max={600}
                      name={`months-${policy.entity}`}
                      value={months[policy.entity] ?? String(policy.months)}
                      onChange={(event) =>
                        setMonths({ ...months, [policy.entity]: event.target.value })
                      }
                    />
                  </td>
                  <td>
                    <Button
                      variant="secondary"
                      busy={busy}
                      aria-label={`${t('common.save')} : ${label}`}
                      onClick={() =>
                        void run(async () => {
                          await api(`/retention/policies/${policy.entity}`, {
                            method: 'PUT',
                            body: { months: Number(months[policy.entity] ?? policy.months) },
                          });
                          return t('common.saved');
                        })
                      }
                    >
                      {t('common.save')}
                    </Button>
                  </td>
                </tr>
              );
            })}
          </DataTable>

          <h2>{t('retention.dueTitle')}</h2>
          {overview.data.dueCases.length === 0 ? (
            <p>{t('retention.dueEmpty')}</p>
          ) : (
            <DataTable
              caption={t('retention.dueCaption')}
              head={[t('cases.reference'), t('retention.until')]}
            >
              {overview.data.dueCases.map((row) => (
                <tr key={row.id}>
                  <td>{row.reference}</td>
                  <td>{formatDate(row.retention_until)}</td>
                </tr>
              ))}
            </DataTable>
          )}
        </>
      )}

      <section className="panel" aria-labelledby="purge-case">
        <h2 id="purge-case">{t('retention.purgeTitle')}</h2>
        <p>{t('retention.purgeIntro')}</p>
        <form onSubmit={purge} noValidate>
          <SelectField
            label={t('retention.purgeCase')}
            name="case"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
            required
          >
            <option value="">{t('retention.pickCase')}</option>
            {(cases.data?.cases ?? []).map((row) => (
              <option key={row.id} value={row.id}>
                {row.reference} : {row.title}
              </option>
            ))}
          </SelectField>
          <TextField
            label={t('retention.purgeReference')}
            name="reference"
            value={reference}
            onChange={(event) => setReference(event.target.value)}
            required
          />
          <Button
            type="submit"
            variant="danger"
            busy={busy}
            disabled={target === '' || reference === ''}
          >
            {t('retention.purgeSubmit')}
          </Button>
        </form>
      </section>
    </>
  );
}
