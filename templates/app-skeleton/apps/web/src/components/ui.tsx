import {
  useId,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
} from 'react';
import { t } from '../i18n';

/**
 * Composants accessibles de base (RGAA) : chaque champ a une étiquette liée, un texte d'aide et un
 * message d'erreur associés par `aria-describedby` ; les messages sont annoncés (`role`) ; le focus
 * est visible (voir globals.css). Les étendre plutôt que d'utiliser des éléments nus.
 */

export function Button({
  variant = 'primary',
  busy = false,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger';
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      {...props}
      className={`btn btn-${variant}`}
      disabled={props.disabled === true || busy}
      aria-busy={busy || undefined}
    >
      {children}
    </button>
  );
}

interface FieldShellProps {
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
}

function Shell({
  label,
  hint,
  error,
  render,
}: FieldShellProps & {
  render: (props: { id: string; describedBy: string | undefined }) => ReactNode;
}) {
  const id = useId();
  const hintId = hint === undefined ? undefined : `${id}-hint`;
  const errorId = error === undefined ? undefined : `${id}-error`;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {hint === undefined ? null : (
        <p id={hintId} className="hint">
          {hint}
        </p>
      )}
      {render({ id, describedBy })}
      {error === undefined ? null : (
        <p id={errorId} className="field-error">
          {error}
        </p>
      )}
    </div>
  );
}

export function TextField({
  label,
  hint,
  error,
  ...props
}: FieldShellProps & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <Shell
      label={label}
      hint={hint}
      error={error}
      render={({ id, describedBy }) => (
        <input
          {...props}
          id={id}
          aria-describedby={describedBy}
          aria-invalid={error === undefined ? undefined : true}
        />
      )}
    />
  );
}

export function SelectField({
  label,
  hint,
  error,
  children,
  ...props
}: FieldShellProps & SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <Shell
      label={label}
      hint={hint}
      error={error}
      render={({ id, describedBy }) => (
        <select
          {...props}
          id={id}
          aria-describedby={describedBy}
          aria-invalid={error === undefined ? undefined : true}
        >
          {children}
        </select>
      )}
    />
  );
}

/** Groupe de cases à cocher dans un `fieldset` avec légende. */
export function CheckboxGroup({
  legend,
  options,
  value,
  onChange,
}: {
  legend: string;
  options: { value: string; label: string }[];
  value: string[];
  onChange: (next: string[]) => void;
}) {
  return (
    <fieldset className="field">
      <legend>{legend}</legend>
      {options.map((option) => (
        <label key={option.value} className="check">
          <input
            type="checkbox"
            checked={value.includes(option.value)}
            onChange={(event) =>
              onChange(
                event.target.checked
                  ? [...value, option.value]
                  : value.filter((current) => current !== option.value),
              )
            }
          />
          {option.label}
        </label>
      ))}
    </fieldset>
  );
}

/** Message de retour : une erreur est annoncée tout de suite (`alert`), le reste poliment (`status`). */
export function Message({
  kind,
  children,
}: {
  kind: 'error' | 'success' | 'info';
  children: ReactNode;
}) {
  return (
    <p className={`message message-${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      {children}
    </p>
  );
}

/** Indicateur de chargement ; `data-loading` : les captures de la documentation attendent sa fin. */
export function Loading() {
  return (
    <p role="status" className="muted" data-loading="">
      {t('a11y.loading')}
    </p>
  );
}

export function PageHeading({ children }: { children: ReactNode }) {
  return <h1 className="page-title">{children}</h1>;
}

/** Tableau de données : légende obligatoire (masquée visuellement), en-têtes de colonnes. */
export function DataTable({
  caption,
  head,
  children,
}: {
  caption: string;
  head: string[];
  children: ReactNode;
}) {
  return (
    <div className="table-wrap">
      <table>
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            {head.map((label) => (
              <th key={label} scope="col">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function Badge({
  tone,
  children,
}: {
  tone: 'ok' | 'neutral' | 'warn';
  children: ReactNode;
}) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}
