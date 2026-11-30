import { describe, expect, test } from 'bun:test';
import { detectMildProfanity, sanitizeAssistantProfanity } from '../../security/profanity-policy';

describe('profanity-policy', () => {
  test('detects mild profanity terms', () => {
    const matches = detectMildProfanity('this is fucking annoying and total bullshit');
    expect(matches).toContain('fucking');
    expect(matches).toContain('bullshit');
  });

  test('sanitizes assistant profanity output', () => {
    const result = sanitizeAssistantProfanity('That is a shit plan, what the hell.');
    expect(result.changed).toBe(true);
    expect(result.sanitized).toContain('*** plan');
    expect(result.sanitized).toContain('the ***.');
    expect(result.matchedTerms).toContain('shit');
  });

  test('preserves status citation URLs while scrubbing adjacent prose', () => {
    const url = 'https://example.org/hell-let-loose/update';
    expect(
      sanitizeAssistantProfanity(`What the hell.\n\nSources:\n${url}`, { preserveUrls: true })
    ).toEqual({
      sanitized: `What the ***.\n\nSources:\n${url}`,
      changed: true,
      matchedTerms: ['hell']
    });
  });

  test.each([
    'https://example.com',
    'https://example.org/updates/(release-(hell))',
    "https://example.test/why-it's-so-damn-hot"
  ])('stops URL preservation at the Markdown link boundary for %s', url => {
    const link = `[status](${url})`;
    const result = sanitizeAssistantProfanity(`See ${link}—damn.`, { preserveUrls: true });
    expect(result.sanitized).toBe(`See ${link}—***.`);
    expect(result.matchedTerms).toEqual(['damn']);
  });

  test('replaces all repeated occurrences and tracks each detection', () => {
    const detected = detectMildProfanity('fuck fuck');
    const result = sanitizeAssistantProfanity('fuck fuck');

    expect(detected).toContain('fuck');
    expect(result.sanitized).toBe('*** ***');
    expect(result.matchedTerms).toEqual(['fuck', 'fuck']);
  });

  test('does not sanitize partial-word matches', () => {
    const input = 'shitake is tasty and scunthorpe is a town';
    const detected = detectMildProfanity(input);
    const result = sanitizeAssistantProfanity(input);

    expect(detected).toHaveLength(0);
    expect(result.changed).toBe(false);
    expect(result.sanitized).toBe(input);
    expect(result.matchedTerms).toHaveLength(0);
  });

  test('sanitizes profanity case-insensitively', () => {
    const input = 'FUCK FuCk';
    const detected = detectMildProfanity(input);
    const result = sanitizeAssistantProfanity(input);

    expect(detected).toContain('fuck');
    expect(result.sanitized).toBe('*** ***');
    expect(result.matchedTerms).toEqual(['fuck', 'fuck']);
  });
});
