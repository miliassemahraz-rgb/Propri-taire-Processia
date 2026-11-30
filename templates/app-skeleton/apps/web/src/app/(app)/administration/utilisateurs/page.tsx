'use client';

import { useState, type FormEvent } from 'react';
import {
  Badge,
  Button,
  CheckboxGroup,
  DataTable,
  Loading,
  Message,
  PageHeading,
  SelectField,
  TextField,
} from '../../../../components/ui';
import { t, tDynamic } from '../../../../i18n';
import { api, errorText } from '../../../../lib/api';
import { useSession } from '../../../../lib/session';
import { useApiData } from '../../../../lib/use-api-data';

interface UserRow {
  id: string;
  email: string;
  display_name: string;
  kind: 'internal' | 'external';
  active: boolean;
  totp_enrolled: boolean;
  roles: string[];
}

const INTERNAL_ROLES = ['admin', 'manager', 'collaborator'];

function roleOptions(kind: 'internal' | 'external') {
  return (kind === 'internal' ? INTERNAL_ROLES : ['client']).map((role) => ({
    value: role,
    label: tDynamic('roles', role, 'common.none'),
  }));
}

/** Administration des utilisateurs, de leurs rôles et de leur double authentification. */
export default function UsersPage() {
  const { can } = useSession();
  const list = useApiData<{ users: UserRow[] }>('/users');
  const canManage = can('user.manage');
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | undefined>();
  const [busy, setBusy] = useState(false);

  // Création
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [kind, setKind] = useState<'internal' | 'external'>('internal');
  const [roles, setRoles] = useState<string[]>(['collaborator']);
  const [password, setPassword] = useState('');

  // Modification
  const [editing, setEditing] = useState<UserRow | undefined>();
  const [editName, setEditName] = useState('');
  const [editActive, setEditActive] = useState(true);
  const [editRoles, setEditRoles] = useState<string[]>([]);
  const [newPassword, setNewPassword] = useState('');

  async function run(work: () => Promise<string>): Promise<void> {
    setBusy(true);
    setMessage(undefined);
    try {
      setMessage({ kind: 'success', text: await work() });
      list.reload();
    } catch (caught) {
      setMessage({ kind: 'error', text: errorText(caught) });
    } finally {
      setBusy(false);
    }
  }

  function create(event: FormEvent): void {
    event.preventDefault();
    void run(async () => {
      await api('/users', { method: 'POST', body: { email, displayName, kind, roles, password } });
      setEmail('');
      setDisplayName('');
      setPassword('');
      return t('users.created');
    });
  }

  function changeKind(value: string): void {
    const next = value === 'external' ? 'external' : 'internal';
    setKind(next);
    setRoles(next === 'external' ? ['client'] : ['collaborator']);
  }

  function startEdit(user: UserRow): void {
    setEditing(user);
    setEditName(user.display_name);
    setEditActive(user.active);
    setEditRoles(user.roles);
    setNewPassword('');
    setMessage(undefined);
  }

  function save(event: FormEvent): void {
    event.preventDefault();
    if (editing === undefined) return;
    void run(async () => {
      await api(`/users/${editing.id}`, {
        method: 'PATCH',
        body: { displayName: editName, active: editActive, roles: editRoles },
      });
      setEditing(undefined);
      return t('common.saved');
    });
  }

  return (
    <>
      <title>{t('users.title')}</title>
      <PageHeading>{t('users.title')}</PageHeading>
      {message === undefined ? null : <Message kind={message.kind}>{message.text}</Message>}
      {list.error === undefined ? null : <Message kind="error">{errorText(list.error)}</Message>}
      {list.data === undefined ? (
        <Loading />
      ) : (
        <DataTable
          caption={t('users.caption')}
          head={[
            t('common.name'),
            t('common.email'),
            t('users.kind'),
            t('users.roles'),
            t('users.totp'),
            t('common.status'),
            t('common.actions'),
          ]}
        >
          {list.data.users.map((user) => (
            <tr key={user.id}>
              <td>{user.display_name}</td>
              <td>{user.email}</td>
              <td>{user.kind === 'internal' ? t('common.internal') : t('common.external')}</td>
              <td>{user.roles.map((role) => tDynamic('roles', role, 'common.none')).join(', ')}</td>
              <td>
                {user.kind === 'external'
                  ? t('users.totpNotApplicable')
                  : user.totp_enrolled
                    ? t('users.totpEnrolled')
                    : t('users.totpPending')}
              </td>
              <td>
                <Badge tone={user.active ? 'ok' : 'warn'}>
                  {user.active ? t('common.active') : t('common.inactive')}
                </Badge>
              </td>
              <td>
                {canManage ? (
                  <Button
                    variant="secondary"
                    aria-label={t('users.edit', { name: user.display_name })}
                    onClick={() => startEdit(user)}
                  >
                    {t('common.edit')}
                  </Button>
                ) : null}
              </td>
            </tr>
          ))}
        </DataTable>
      )}

      {canManage && editing !== undefined ? (
        <section className="panel" aria-labelledby="edit-user">
          <h2 id="edit-user">{t('users.editTitle')}</h2>
          <form onSubmit={save} noValidate>
            <TextField
              label={t('users.displayName')}
              name="editName"
              value={editName}
              onChange={(event) => setEditName(event.target.value)}
              required
            />
            <label className="check">
              <input
                type="checkbox"
                checked={editActive}
                onChange={(event) => setEditActive(event.target.checked)}
              />
              {t('users.active')}
            </label>
            <CheckboxGroup
              legend={t('users.roles')}
              options={roleOptions(editing.kind)}
              value={editRoles}
              onChange={setEditRoles}
            />
            <div className="actions">
              <Button type="submit" busy={busy}>
                {t('common.save')}
              </Button>
              <Button variant="secondary" onClick={() => setEditing(undefined)}>
                {t('common.cancel')}
              </Button>
              {editing.kind === 'internal' ? (
                <Button
                  variant="secondary"
                  busy={busy}
                  onClick={() =>
                    void run(async () => {
                      await api(`/users/${editing.id}/totp-reset`, { method: 'POST' });
                      return t('users.totpReset');
                    })
                  }
                >
                  {t('users.resetTotp')}
                </Button>
              ) : null}
            </div>
          </form>
          <h3>{t('users.resetPassword')}</h3>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void run(async () => {
                await api(`/users/${editing.id}/password-reset`, {
                  method: 'POST',
                  body: { password: newPassword },
                });
                setNewPassword('');
                return t('users.passwordReset');
              });
            }}
            noValidate
          >
            <TextField
              label={t('users.newPassword')}
              type="password"
              name="newPassword"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
            />
            <Button type="submit" variant="secondary" busy={busy} disabled={newPassword === ''}>
              {t('users.resetPassword')}
            </Button>
          </form>
        </section>
      ) : null}

      {canManage ? (
        <section className="panel" aria-labelledby="new-user">
          <h2 id="new-user">{t('users.newTitle')}</h2>
          <form onSubmit={create} noValidate>
            <div className="form-grid">
              <TextField
                label={t('common.email')}
                type="email"
                name="email"
                autoComplete="off"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />
              <TextField
                label={t('users.displayName')}
                name="displayName"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                required
              />
              <SelectField
                label={t('users.kind')}
                hint={t('users.kindHelp')}
                name="kind"
                value={kind}
                onChange={(event) => changeKind(event.target.value)}
              >
                <option value="internal">{t('common.internal')}</option>
                <option value="external">{t('common.external')}</option>
              </SelectField>
              <CheckboxGroup
                legend={t('users.roles')}
                options={roleOptions(kind)}
                value={roles}
                onChange={setRoles}
              />
            </div>
            <TextField
              label={t('users.initialPassword')}
              type="password"
              name="password"
              autoComplete="new-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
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
