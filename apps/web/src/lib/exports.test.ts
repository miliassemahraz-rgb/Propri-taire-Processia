import type { ExportsOverviewDto } from '@processia/contracts';
import { describe, expect, it } from 'vitest';
import { bpmnBlock, bpmnVersion, filenameFromDisposition, reportBlock } from './exports';

const overview = (patch: Partial<ExportsOverviewDto> = {}): ExportsOverviewDto => ({
  asIsVersion: null,
  headVersion: 10,
  toBeVersion: null,
  optimisationCount: 0,
  findingCount: 0,
  ...patch,
});

describe('exports : disponibilité', () => {
  it('avant la validation du dossier, tout est verrouillé', () => {
    expect(reportBlock('analysis', overview())).toBe('locked');
    expect(bpmnBlock('as_is', 'analysis', overview())).toBe('locked');
  });

  it('le rapport attend l’AS-IS validé, pas la clôture du TO-BE', () => {
    expect(reportBlock('mapping', overview())).toBe('asIsNotValidated');
    expect(reportBlock('transformation', overview({ asIsVersion: 7 }))).toBeNull();
    expect(reportBlock('transformation', null)).toBeNull();
  });

  it('chaque ZIP BPMN attend sa version', () => {
    const asIsOnly = overview({ asIsVersion: 7 });
    expect(bpmnBlock('as_is', 'transformation', asIsOnly)).toBeNull();
    expect(bpmnBlock('to_be', 'transformation', asIsOnly)).toBe('toBeNotClosed');
    expect(
      bpmnBlock('to_be', 'transformation', overview({ asIsVersion: 7, toBeVersion: 12 })),
    ).toBeNull();
    expect(bpmnVersion('as_is', asIsOnly)).toBe(7);
    expect(bpmnVersion('to_be', asIsOnly)).toBeNull();
  });

  it('lit le nom de fichier de l’en-tête', () => {
    expect(filenameFromDisposition('attachment; filename="bpmn-as-is-x-v7.zip"', 'a.zip')).toBe(
      'bpmn-as-is-x-v7.zip',
    );
    expect(filenameFromDisposition(null, 'a.zip')).toBe('a.zip');
  });
});
