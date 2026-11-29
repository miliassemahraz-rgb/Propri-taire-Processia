'use client';

import { t } from '@processia/i18n';
import { QUICK_WIN_MAX_EFFORT, QUICK_WIN_MIN_GAIN, type MatrixPoint } from '@processia/model';
import { Button, DataTable } from '@processia/ui';
import { MATRIX_BOX, MATRIX_SCALE, placePoints, shortCode } from '../../lib/optimisations';

interface Props {
  points: readonly MatrixPoint[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

/**
 * Matrice gain × effort (WP-22, maquette `Optimisations.dc.html`). Le dessin (SVG) est une image
 * décrite ; le tableau qui le suit donne les mêmes positions, avec un bouton par optimisation :
 * c'est lui qui sert au clavier et aux lecteurs d'écran (RGAA 1 et 11). Les gains rapides sont en
 * haut à gauche, nommés en texte et pas seulement par une couleur.
 */
export function GainEffortMatrix({ points, selectedId, onSelect }: Props) {
  const { width, height, left, right, top, bottom } = MATRIX_BOX;
  const cellW = (right - left) / 5;
  const cellH = (bottom - top) / 5;
  const placed = placePoints(points);
  const quick = points.filter((p) => p.quickWin).length;
  // Zone des gains rapides : efforts 1 à 2, gains 4 à 5.
  const zoneW = QUICK_WIN_MAX_EFFORT * cellW;
  const zoneH = (5 - QUICK_WIN_MIN_GAIN + 1) * cellH;

  return (
    <div className="stack" data-testid="matrix">
      <figure className="matrix-figure">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="matrix-svg"
          role="img"
          aria-labelledby="matrix-title matrix-desc"
        >
          <title id="matrix-title">{t('optimisations.matrix.svgTitle')}</title>
          <desc id="matrix-desc">
            {t('optimisations.matrix.svgDesc', { count: points.length, quick })}
          </desc>
          <rect x={left} y={top} width={zoneW} height={zoneH} className="matrix-zone" />
          <text x={left + 8} y={top + 18} className="matrix-zone-label">
            {t('optimisations.matrix.quickWinZone')}
          </text>
          {MATRIX_SCALE.map((n) => (
            <g key={n}>
              <line
                x1={left}
                x2={right}
                y1={bottom - n * cellH}
                y2={bottom - n * cellH}
                className="matrix-grid"
              />
              <line
                x1={left + n * cellW}
                x2={left + n * cellW}
                y1={top}
                y2={bottom}
                className="matrix-grid"
              />
              <text
                x={left - 12}
                y={bottom - (n - 0.5) * cellH + 4}
                className="matrix-tick"
                textAnchor="end"
              >
                {n}
              </text>
              <text
                x={left + (n - 0.5) * cellW}
                y={bottom + 20}
                className="matrix-tick"
                textAnchor="middle"
              >
                {n}
              </text>
            </g>
          ))}
          <line x1={left} x2={left} y1={top} y2={bottom} className="matrix-axis" />
          <line x1={left} x2={right} y1={bottom} y2={bottom} className="matrix-axis" />
          <text
            x={left + (right - left) / 2}
            y={height - 12}
            className="matrix-axis-label"
            textAnchor="middle"
          >
            {t('optimisations.matrix.axisEffort')} →
          </text>
          <text
            transform={`translate(16 ${top + (bottom - top) / 2}) rotate(-90)`}
            className="matrix-axis-label"
            textAnchor="middle"
          >
            {t('optimisations.matrix.axisGain')} →
          </text>
          {placed.map((p) => (
            // Les points sont décoratifs pour les technologies d'assistance (le tableau les porte) :
            // le clic à la souris est un raccourci vers le même détail.
            <g
              key={p.id}
              data-testid="matrix-point"
              data-code={p.code}
              data-gain={p.gain}
              data-effort={p.effort}
              data-quick-win={p.quickWin ? 'true' : 'false'}
              className={`matrix-point${selectedId === p.id ? ' is-selected' : ''}${p.quickWin ? ' is-quick' : ''}`}
              onClick={() => onSelect(p.id)}
            >
              <circle cx={p.cx} cy={p.cy} r={12} />
              <text x={p.cx} y={p.cy + 4} textAnchor="middle">
                {shortCode(p.code)}
              </text>
            </g>
          ))}
        </svg>
        <figcaption className="muted small">{t('optimisations.matrix.intro')}</figcaption>
      </figure>

      <DataTable caption={t('optimisations.matrix.caption')}>
        <thead>
          <tr>
            <th scope="col">{t('optimisations.matrix.colOptimisation')}</th>
            <th scope="col">{t('optimisations.matrix.colGain')}</th>
            <th scope="col">{t('optimisations.matrix.colEffort')}</th>
            <th scope="col">{t('optimisations.matrix.colQuickWin')}</th>
            <th scope="col">{t('optimisations.matrix.colAction')}</th>
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr
              key={p.id}
              data-testid="matrix-row"
              data-code={p.code}
              data-gain={p.gain}
              data-effort={p.effort}
              data-quick-win={p.quickWin ? 'true' : 'false'}
              className={selectedId === p.id ? 'map-row is-selected' : 'map-row'}
            >
              <th scope="row">
                <span className="mono">{p.code}</span> {p.label}
              </th>
              <td>{p.gain}</td>
              <td>{p.effort}</td>
              <td>{p.quickWin ? t('optimisations.matrix.yes') : t('optimisations.matrix.no')}</td>
              <td>
                <Button
                  variant="secondary"
                  aria-pressed={selectedId === p.id}
                  aria-label={t('optimisations.matrix.select', { code: p.code })}
                  onPress={() => onSelect(p.id)}
                >
                  {p.code}
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </DataTable>
    </div>
  );
}
