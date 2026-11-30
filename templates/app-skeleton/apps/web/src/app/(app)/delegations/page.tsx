'use client';

import { useState, type FormEvent } from 'react';
import {
  Badge,
  Button,
  DataTable,
  Message,
  PageHeading,
  SelectField,
  TextField,
} from '../../../components/ui';
import { t, tDynamic } from '../../../i18n';
import { api, errorText } from '../../../lib/api';
import { formatDateTime } from '../../../lib/format';
import { useSession } from '../../../lib/session';
import { useApiData } from '../../../lib/use-api-data';

interface Delegation {
  id: string;
  delegator_id: string;
  delegator_name: string;
  delegate_name: string;
  role_key: string;
  starts_at: string;
  ends_at: string;
  revoked_at: string | null;
}

function localInput(offsetHours: number): string {
  const date = new Date(Date.now() + offsetHours * 3_600_000);
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 16);
}

function stateOf(row: Delegation): string {
  const now = Date.now();
  if (row.revoked_at !== null) return t('delegations.revoked');
  if (new Date(row.ends_at).getTime() <= now) return t('delegations.ended');
  if (new Date(row.starts_at).getTime() > now) return t('delegations.upcoming');
  return t('delegations.current');
}

/** Délégation temporaire : un rôle propre, confié à un collègue pour une période limitée. */
export default function DelegationsPage() {
  const { state } = useSession();
  const list = useApiData<{ delegations: Delegation[] }>('/delegations');
  const directory = useApiData<{ users: { id: string; display_name: string }[] }>(
    '/users/directory?kind=internal',
  );
  const [delegateId, setDelegateId] = useState('');
  const [roleKey, setRoleKey] = useState('');
  const [startsAt, setStartsAt] = useState(localInput(0));
  const [endsAt, setEndsAt] = useState(localInput(24 * 7));
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | undefined>();
  const [busy, setBusy] = useState(false);

  const myId = state.status === 'ready' ? state.me.id : '';
  const delegable =
    state.status === 'ready'
      ? state.me.roles.filter((role) => role !== 'admin' && role !== 'client')
      : [];

  async function create(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setMessage(undefined);
    try {
      await api('/delegations', {
        method: 'POST',
        body: {
          delegateId,
          roleKey: roleKey === '' ? delegable[0] : roleKey,
          startsAt: new Date(startsAt).toISOString(),
          endsAt: new Date(endsAt).toISOString(),
          ...(reason === '' ? {} : { reason }),
        },
      });
      setReason('');
      setMessage({ kind: 'success', text: t('delegations.created') });
      list.reload();
    } catch (caught) {
      setMessage({ kind: 'error', text: errorText(caught) });
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string): Promise<void> {
    try {
      await api(`/delegations/${id}`, { method: 'DELETE' });
      list.reload();
    } catch (caught) {
      setMessage({ kind: 'error', text: errorText(caught) });
    }
  }

  return (
    <>
      <title>{t('delegations.title')}</title>
      <PageHeading>{t('delegations.title')}</PageHeading>
      <p>{t('delegations.intro')}</p>
      {message === undefined ? null : <Message kind={message.kind}>{message.text}</Message>}
      {list.data === undefined || list.data.delegations.length === 0 ? (
        <p>{t('common.empty')}</p>
      ) : (
        <DataTable
          caption={t('delegations.caption')}
          head={[
            t('delegations.delegator'),
            t('delegations.delegate'),
            t('delegations.role'),
            t('delegations.from'),
            t('delegations.to'),
            t('common.status'),
            t('common.actions'),
          ]}
        >
          {list.data.delegations.map((row) => (
            <tr key={row.id}>
              <td>{row.delegator_name}</td>
              <td>{row.delegate_name}</td>
              <td>{tDynamic('roles', row.role_key, 'common.none')}</td>
              <td>{formatDateTime(row.starts_at)}</td>
              <td>{formatDateTime(row.ends_at)}</td>
              <td>
                <Badge tone="neutral">{stateOf(row)}</Badge>
              </td>
              <td>
                {row.delegator_id === myId && row.revoked_at === null ? (
                  <Button
                    variant="secondary"
                    onClick={() => void revoke(row.id)}
                  >
                    {t('delegations.revoke', { name: row.delegate_name })}
                  </Button>
                ) : null}
              </td>
            </tr>
          ))}
        </DataTable>
      )}
      <form className="panel" onSubmit={(event) => void create(event)} noValidate>
        <div className="form-grid">
          <SelectField
            label={t('delegations.delegate')}
            name="delegate"
            value={delegateId}
            onChange={(event) => setDelegateId(event.target.value)}
            required
          >
            <option value="">{t('delegations.pickUser')}</option>
            {(directory.data?.users ?? [])
              .filter((user) => user.id !== myId)
              .map((user) => (
                <option key={user.id} value={user.id}>
                  {user.display_name}
                </option>
              ))}
          </SelectField>
          <SelectField
            label={t('delegations.role')}
            name="role"
            value={roleKey === '' ? (delegable[0] ?? '') : roleKey}
            onChange={(event) => setRoleKey(event.target.value)}
          >
            {delegable.map((role) => (
              <option key={role} value={role}>
                {tDynamic('roles', role, 'common.none')}
              </option>
            ))}
          </SelectField>
          <TextField
            label={t('delegations.from')}
            type="datetime-local"
            name="startsAt"
            value={startsAt}
            onChange={(event) => setStartsAt(event.target.value)}
            required
          />
          <TextField
            label={t('delegations.to')}
            type="datetime-local"
            name="endsAt"
            value={endsAt}
            onChange={(event) => setEndsAt(event.target.value)}
            required
          />
        </div>
        <TextField
          label={t('delegations.reason')}
          name="reason"
          value={reason}
          maxLength={300}
          onChange={(event) => setReason(event.target.value)}
        />
        <Button type="submit" busy={busy} disabled={delegateId === '' || delegable.length === 0}>
          {t('delegations.submit')}
        </Button>
      </form>
    </>
  );
}
