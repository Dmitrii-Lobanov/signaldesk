import { describe, expect, it } from 'vitest';
import { normalizeFeedback } from './normalize-feedback.js';

describe('normalizeFeedback', () => {
  it('normalizes equivalent Unicode and whitespace while preserving punctuation', () => {
    const result = normalizeFeedback('  Cafe\u0301\t\n🚀!  ');

    expect(result).toEqual(normalizeFeedback('Café 🚀!'));
    expect(result).toMatchObject({
      processorVersion: 'feedback-normalization-v1',
      normalizedText: 'Café 🚀!',
      characterCount: 7,
      wordCount: 2,
    });
  });

  it('produces the SHA-256 fingerprint of the normalized UTF-8 text', () => {
    expect(normalizeFeedback('  abc\n').fingerprint).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(normalizeFeedback('ABC').normalizedText).toBe('ABC');
  });

  it('counts zero words and characters for whitespace-only input', () => {
    expect(normalizeFeedback(' \t\n ')).toMatchObject({
      normalizedText: '',
      characterCount: 0,
      wordCount: 0,
    });
  });
});
