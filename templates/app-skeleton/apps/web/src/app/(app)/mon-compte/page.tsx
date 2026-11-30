'use client';

import { useState, type FormEvent } from 'react';
import { Button, Message, PageHeading, TextField } from '../../../components/ui';
import { t } from '../../../i18n';
import { api, errorText } from '../../../lib/api';

export default function AccountPage() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | undefined>();
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setMessage(undefined);
    try {
      await api('/auth/password', { method: 'POST', body: { current, next } });
      setCurrent('');
      setNext('');
      setMessage({ kind: 'success', text: t('account.changed') });
    } catch (caught) {
      setMessage({ kind: 'error', text: errorText(caught) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <title>{t('account.title')}</title>
      <PageHeading>{t('account.title')}</PageHeading>
      {message === undefined ? null : <Message kind={message.kind}>{message.text}</Message>}
      <form onSubmit={(event) => void submit(event)} noValidate>
        <TextField
          label={t('account.currentPassword')}
          type="password"
          name="current"
          autoComplete="current-password"
          value={current}
          onChange={(event) => setCurrent(event.target.value)}
          required
        />
        <TextField
          label={t('account.newPassword')}
          type="password"
          name="next"
          autoComplete="new-password"
          value={next}
          onChange={(event) => setNext(event.target.value)}
          required
        />
        <Button type="submit" busy={busy}>
          {t('account.submit')}
        </Button>
      </form>
    </>
  );
}
