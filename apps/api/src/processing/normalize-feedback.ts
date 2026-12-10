import { createHash } from 'node:crypto';
import { PROCESSOR_VERSION } from './processing-event.js';

export function normalizeFeedback(content: string) {
  const normalizedText = content.normalize('NFC').trim().replace(/\s+/gu, ' ');

  return {
    processorVersion: PROCESSOR_VERSION,
    normalizedText,
    fingerprint: createHash('sha256')
      .update(normalizedText, 'utf8')
      .digest('hex'),
    characterCount: Array.from(normalizedText).length,
    wordCount:
      normalizedText.length === 0 ? 0 : normalizedText.split(' ').length,
  };
}
