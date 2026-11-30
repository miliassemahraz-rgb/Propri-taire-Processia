'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button, DataTable, Loading, Message, PageHeading } from '../../../../components/ui';
import { t } from '../../../../i18n';
import { api, errorText } from '../../../../lib/api';
import { formatDateTime } from '../../../../lib/format';

interface Entry {
  id: string;
  at: string;
  actor_name: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
}

/** Journal de traçabilité : lecture seule, du plus récent au plus ancien. */
export default function AuditPage() {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>();

  const load = useCallback(async (before?: string) => {
    setLoading(true);
    try {
      const result = await api<{ entries: Entry[]; next: string | null }>(
        `/audit?limit=50${before === undefined ? '' : `&before=${before}`}`,
      );
      setEntries((current) =>
        before === undefined ? result.entries : [...current, ...result.entries],
      );
      setNext(result.next ?? null);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <title>{t('audit.title')}</title>
      <PageHeading>{t('audit.title')}</PageHeading>
      <p>{t('audit.intro')}</p>
      {error === undefined ? null : <Message kind="error">{error}</Message>}
      {loading && entries.length === 0 ? <Loading /> : null}
      {entries.length === 0 ? null : (
        <DataTable
          caption={t('audit.caption')}
          head={[t('audit.when'), t('audit.who'), t('audit.action'), t('audit.entity')]}
        >
          {entries.map((entry) => (
            <tr key={entry.id}>
              <td>{formatDateTime(entry.at)}</td>
              <td>{entry.actor_name ?? t('audit.system')}</td>
              <td>{entry.action}</td>
              <td>{entry.entity_type ?? t('common.none')}</td>
            </tr>
          ))}
        </DataTable>
      )}
      {next === null ? null : (
        <div className="actions">
          <Button variant="secondary" busy={loading} onClick={() => void load(next)}>
            {t('common.loadMore')}
          </Button>
        </div>
      )}
    </>
  );
}
