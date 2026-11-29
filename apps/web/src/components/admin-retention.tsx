'use client';

import { useCallback, useEffect, useState } from 'react';
import type { RetentionItem } from '@processia/contracts';
import { t } from '@processia/i18n';
import {
  Button,
  DataTable,
  Dialog,
  Notice,
  showToast,
  StatusBadge,
  TextField,
} from '@processia/ui';
import { endpoints } from '../lib/endpoints';
import { errorMessage } from '../lib/errors';
import { formatDate } from '../lib/format';

/**
 * Conservation des données (WP-25, ADR 0033) : échéance de chaque mission et purge définitive par
 * l'administrateur. La purge exige de retaper le nom de la mission.
 */
export function AdminRetentionPage() {
  const [items, setItems] = useState<RetentionItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState<RetentionItem | null>(null);
  const [typed, setTyped] = useState('');
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    endpoints.listRetention().then(setItems, (caught: unknown) => setError(errorMessage(caught)));
  }, []);
  useEffect(load, [load]);

  function close(): void {
    setTarget(null);
    setTyped('');
    setDialogError(null);
  }

  async function purge(): Promise<void> {
    if (target === null) return;
    setBusy(true);
    setDialogError(null);
    try {
      const report = await endpoints.purgeMission(target.id, typed);
      const rows = Object.values(report.rows).reduce((sum, count) => sum + count, 0);
      showToast({
        tone: 'success',
        title: t('admin.retention.purged', {
          name: target.name,
          rows: String(rows),
          objects: String(report.objects),
        }),
      });
      close();
      load();
    } catch (caught) {
      setDialogError(errorMessage(caught));
    }
    setBusy(false);
  }

  return (
    <div className="stack-lg">
      <div>
        <h1>{t('admin.retention.heading')}</h1>
        <p className="muted">{t('admin.retention.intro')}</p>
      </div>
      {error ? (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      ) : null}
      {items === null && error === null ? <p role="status">{t('ui.loading')}</p> : null}
      {items !== null && items.length === 0 ? (
        <Notice tone="info">{t('admin.retention.empty')}</Notice>
      ) : null}
      {items !== null && items.length > 0 ? (
        <DataTable caption={t('admin.retention.table.caption')}>
          <thead>
            <tr>
              <th scope="col">{t('admin.retention.table.name')}</th>
              <th scope="col">{t('admin.retention.table.client')}</th>
              <th scope="col">{t('admin.retention.table.phase')}</th>
              <th scope="col">{t('admin.retention.table.until')}</th>
              <th scope="col">{t('admin.retention.table.state')}</th>
              <th scope="col">{t('admin.retention.table.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id}>
                <td className="strong">{item.name}</td>
                <td>{item.clientName}</td>
                <td>{t(`phases.${item.phase}`)}</td>
                <td>
                  {item.retentionUntil === null
                    ? t('admin.retention.none')
                    : formatDate(item.retentionUntil)}
                </td>
                <td>
                  <StatusBadge tone={item.expired ? 'warning' : 'neutral'}>
                    {item.expired ? t('admin.retention.expired') : t('admin.retention.active')}
                  </StatusBadge>
                </td>
                <td>
                  <Button
                    variant="secondary"
                    aria-label={t('admin.retention.purgeFor', { name: item.name })}
                    onPress={() => setTarget(item)}
                  >
                    {t('admin.retention.purge')}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      ) : null}

      <Dialog
        title={t('admin.retention.dialog.title', { name: target?.name ?? '' })}
        isOpen={target !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <div className="stack">
          <Notice tone="warning">{t('admin.retention.dialog.warning')}</Notice>
          {target !== null && !target.expired ? (
            <Notice tone="info">{t('admin.retention.dialog.early')}</Notice>
          ) : null}
          {dialogError ? (
            <Notice tone="danger" role="alert">
              {dialogError}
            </Notice>
          ) : null}
          <TextField
            label={t('admin.retention.dialog.confirmLabel')}
            value={typed}
            onChange={setTyped}
            autoComplete="off"
          />
          <div className="row">
            <Button variant="secondary" onPress={close}>
              {t('admin.retention.dialog.cancel')}
            </Button>
            <Button
              variant="danger"
              isDisabled={busy || target === null || typed.trim() !== target.name.trim()}
              onPress={() => void purge()}
            >
              {t('admin.retention.dialog.confirm')}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
