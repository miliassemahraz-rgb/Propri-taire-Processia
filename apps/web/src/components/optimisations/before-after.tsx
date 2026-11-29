'use client';

import { useMemo, useState } from 'react';
import { t } from '@processia/i18n';
import { buildOutline, type BusinessModel, type Optimisation } from '@processia/model';
import { Button, Notice } from '@processia/ui';
import { markersByElement } from '../../lib/mapping';
import { optimisationPreview } from '../../lib/optimisations';
import { entryText } from '../mapping/dialogue-panel';
import { SimpleView } from '../mapping/simple-view';

const noop = (): void => {};

const levelLabel = (model: BusinessModel, diagram: string): string => {
  const outline = buildOutline(model, diagram);
  return outline?.anchorCode === undefined
    ? diagram
    : t('optimisations.beforeAfter.levelItem', { code: outline.anchorCode });
};

/**
 * « Voir avant / après » (WP-22, maquette « Voir AS-IS et TO-BE côte à côte ») : le niveau de la
 * cartographie que l'optimisation modifie, avant et après elle seule, avec les marqueurs Ajouté,
 * Modifié et Supprimé. Le ChangeSet est appliqué à une copie du modèle ; rien n'est enregistré.
 */
export function OptimisationBeforeAfter({
  model,
  optimisation,
}: {
  model: BusinessModel;
  optimisation: Optimisation;
}) {
  const preview = useMemo(() => optimisationPreview(model, optimisation), [model, optimisation]);
  const [chosen, setChosen] = useState<string | null>(null);
  if (preview === null) {
    return (
      <Notice tone="warning" role="status">
        {t('optimisations.beforeAfter.missing')}
      </Notice>
    );
  }
  const diagram =
    chosen !== null && preview.diagrams.includes(chosen) ? chosen : (preview.diagrams[0] ?? null);
  const before = diagram === null ? undefined : buildOutline(preview.before, diagram);
  const after = diagram === null ? undefined : buildOutline(preview.after, diagram);
  const headingId = `before-after-${optimisation.id}`;
  const titleOf = (outline: typeof before, suffix: string): string =>
    `${outline?.anchorCode ?? ''} ${outline?.anchorLabel ?? ''} (${suffix})`.trim();

  return (
    <section
      className="stack"
      aria-labelledby={headingId}
      data-testid="before-after"
      data-code={optimisation.code}
    >
      <h4 id={headingId} className="h4">
        {t('optimisations.beforeAfter.heading', { code: optimisation.code })}
      </h4>
      <p className="muted small">{t('optimisations.beforeAfter.note')}</p>

      <div className="stack-sm">
        <p className="small strong">{t('optimisations.beforeAfter.changes')}</p>
        <ul className="dialogue-changes small" data-testid="before-after-changes">
          {preview.entries.map((entry) => (
            <li
              key={`${entry.change}-${entry.id}`}
              className={`dialogue-change dialogue-change--${entry.change}`}
              data-change={entry.change}
            >
              {entryText(entry)}
            </li>
          ))}
        </ul>
      </div>

      {preview.diagrams.length > 1 ? (
        <div role="group" aria-label={t('optimisations.beforeAfter.level')} className="row">
          {preview.diagrams.map((d) => (
            <Button
              key={d}
              variant="secondary"
              aria-pressed={d === diagram}
              onPress={() => setChosen(d)}
            >
              {levelLabel(preview.before, d)}
            </Button>
          ))}
        </div>
      ) : null}

      {diagram === null ? (
        <p className="muted small">{t('optimisations.beforeAfter.noDiagram')}</p>
      ) : (
        <div className="before-after-pair">
          <section className="stack-sm" aria-label={t('optimisations.beforeAfter.before')}>
            <h5 className="h5">{t('optimisations.beforeAfter.before')}</h5>
            {before === undefined ? (
              <p className="muted small">{t('optimisations.beforeAfter.outlineMissing')}</p>
            ) : (
              <SimpleView
                outline={before}
                title={titleOf(before, t('optimisations.beforeAfter.before'))}
                markers={markersByElement(preview.before)}
                changes={preview.beforeChanges}
                selectedId={null}
                onSelect={noop}
                onOpen={noop}
              />
            )}
          </section>
          <section
            className="stack-sm"
            aria-label={t('optimisations.beforeAfter.after', { code: optimisation.code })}
          >
            <h5 className="h5">
              {t('optimisations.beforeAfter.after', { code: optimisation.code })}
            </h5>
            {after === undefined ? (
              <p className="muted small">{t('optimisations.beforeAfter.outlineMissing')}</p>
            ) : (
              <SimpleView
                outline={after}
                title={titleOf(
                  after,
                  t('optimisations.beforeAfter.after', { code: optimisation.code }),
                )}
                markers={markersByElement(preview.after)}
                changes={preview.afterChanges}
                selectedId={null}
                onSelect={noop}
                onOpen={noop}
              />
            )}
          </section>
        </div>
      )}
    </section>
  );
}
