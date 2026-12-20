import { describe, expect, it } from 'vitest';
import {
  CORRECTION_LINE_MAX,
  CORRECTION_MESSAGE_MAX,
  composeCorrectionMessage,
} from './recette.service.js';

describe('composeCorrectionMessage', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({
    id: `c${String(i)}`,
    text: `- Scénario s${String(i)} : ${'x'.repeat(900)}`,
  }));

  it('borne chaque ligne et le message, et garde toujours la consigne', () => {
    const instruction = 'Consigne du consultant. '.repeat(40).slice(0, 1_000);
    const { message, sent } = composeCorrectionMessage(3, many, instruction);
    expect(message.length).toBeLessThanOrEqual(CORRECTION_MESSAGE_MAX);
    expect(message.endsWith(instruction)).toBe(true);
    for (const line of message.split('\n').slice(1, 1 + sent.length)) {
      expect(line.length).toBeLessThanOrEqual(CORRECTION_LINE_MAX);
    }
  });

  it('ne transmet que les corrections dont la ligne tient ; les autres restent ouvertes', () => {
    const { sent } = composeCorrectionMessage(1, many, 'y'.repeat(1_000));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThan(many.length);
    expect(sent).toEqual(many.slice(0, sent.length).map((c) => c.id));
  });

  it('transmet tout quand la place suffit', () => {
    const { sent, message } = composeCorrectionMessage(
      1,
      [{ id: 'a', text: '- Scénario a : ok' }],
      undefined,
    );
    expect(sent).toEqual(['a']);
    expect(message).toContain('- Scénario a : ok');
  });
});
