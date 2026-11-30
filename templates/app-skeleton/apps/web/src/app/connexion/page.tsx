'use client';

import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { Button, Loading, Message, PageHeading, TextField } from '../../components/ui';
import { branding } from '../../branding/branding';
import { t } from '../../i18n';
import { api, errorText } from '../../lib/api';
import { useSession } from '../../lib/session';

type Step = 'password' | 'enrol' | 'verify';

interface Enrolment {
  secret: string;
  otpauthUri: string;
}

/**
 * Connexion [PO-314] : mot de passe, puis, pour les collaborateurs seulement, un code TOTP
 * (enrôlement à la première connexion). Les clients externes entrent par le mot de passe seul.
 */
export default function LoginPage() {
  const { state, refresh } = useSession();
  const router = useRouter();
  const [step, setStep] = useState<Step>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [enrolment, setEnrolment] = useState<Enrolment | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  // Session déjà ouverte ou à moitié ouverte (rechargement de page pendant l'étape du code).
  useEffect(() => {
    if (state.status === 'ready') router.replace('/tableau-de-bord');
    if (state.status === 'partial') {
      if (state.me.stage === 'totp_enrol') void startEnrol();
      else setStep('verify');
    }
  }, [state.status]);

  async function startEnrol(): Promise<void> {
    const result = await api<Enrolment>('/auth/totp/enrol', { method: 'POST' });
    setEnrolment(result);
    setStep('enrol');
  }

  async function run(work: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }

  function submitPassword(event: FormEvent): void {
    event.preventDefault();
    void run(async () => {
      const result = await api<{ stage: string }>('/auth/login', {
        method: 'POST',
        body: { email, password },
      });
      setPassword('');
      if (result.stage === 'full') {
        await refresh();
        router.replace('/tableau-de-bord');
      } else if (result.stage === 'totp_enrol') {
        await startEnrol();
      } else {
        setStep('verify');
      }
    });
  }

  function submitCode(event: FormEvent): void {
    event.preventDefault();
    const path = step === 'enrol' ? '/auth/totp/enrol/confirm' : '/auth/totp/verify';
    void run(async () => {
      try {
        await api(path, { method: 'POST', body: { code } });
      } catch (caught) {
        // Un code faux ferme la session partielle (verify) : on repart de l'étape du mot de passe.
        if (step === 'verify') setStep('password');
        throw caught;
      }
      setCode('');
      await refresh();
      router.replace('/tableau-de-bord');
    });
  }

  return (
    <main id="contenu" tabIndex={-1} className="auth-main">
      <title>{t('login.title')}</title>
      <div className="auth-brand">
        <Image src={branding.logo.src} alt={branding.logo.alt} width={40} height={40} unoptimized />
        <span>{branding.name}</span>
      </div>
      {state.status === 'loading' ? <Loading /> : null}
      {step === 'password' && state.status !== 'loading' ? (
        <form onSubmit={submitPassword} noValidate>
          <PageHeading>{t('login.title')}</PageHeading>
          <p>{t('login.intro')}</p>
          {error === undefined ? null : <Message kind="error">{error}</Message>}
          <TextField
            label={t('common.email')}
            type="email"
            name="email"
            autoComplete="username"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
          <TextField
            label={t('common.password')}
            type="password"
            name="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
          <Button type="submit" busy={busy}>
            {t('login.submit')}
          </Button>
        </form>
      ) : null}
      {step === 'verify' ? (
        <form onSubmit={submitCode} noValidate>
          <PageHeading>{t('login.codeTitle')}</PageHeading>
          <p>{t('login.codeIntro')}</p>
          {error === undefined ? null : <Message kind="error">{error}</Message>}
          <TextField
            label={t('login.codeLabel')}
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            value={code}
            onChange={(event) => setCode(event.target.value.trim())}
            required
          />
          <Button type="submit" busy={busy}>
            {t('login.codeSubmit')}
          </Button>
        </form>
      ) : null}
      {step === 'enrol' && enrolment !== null ? (
        <form onSubmit={submitCode} noValidate>
          <PageHeading>{t('login.enrolTitle')}</PageHeading>
          <p>{t('login.enrolIntro')}</p>
          <p>
            {t('login.enrolSecret')} :
            <br />
            <code className="code" data-testid="totp-secret">
              {enrolment.secret}
            </code>
          </p>
          <p>
            <a href={enrolment.otpauthUri}>{t('login.enrolLink')}</a>
          </p>
          {error === undefined ? null : <Message kind="error">{error}</Message>}
          <TextField
            label={t('login.codeLabel')}
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            value={code}
            onChange={(event) => setCode(event.target.value.trim())}
            required
          />
          <Button type="submit" busy={busy}>
            {t('login.enrolSubmit')}
          </Button>
        </form>
      ) : null}
    </main>
  );
}
