import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '../../../../..');

/** Lore facts injected into the system prompt without the memory-context sanitizer. */
export function unsanitizedLoreFactInjections(file: string, source: string): string[] {
  const hits: string[] = [];
  if (!/Canonical lore facts|loreMemoryFactsBlock/.test(source)) return hits;
  if (/memory\.memoryContent/.test(source) && !/formatLoreMemoryFacts\s*\(/.test(source)) {
    hits.push(`${file}: lore facts interpolate memory.memoryContent without formatLoreMemoryFacts`);
  }
  if (
    /Canonical lore facts[\s\S]{0,600}memory\.memoryContent/.test(source) &&
    !/sanitizeMemoryContentForContext\s*\(/.test(source)
  ) {
    hits.push(`${file}: canonical lore facts skip sanitizeMemoryContentForContext`);
  }
  return hits;
}

function productionSource(relativePath: string): string {
  return readFileSync(resolve(root, relativePath), 'utf8');
}

test('lore facts use the memory-context sanitizer before prompt injection', () => {
  const files = ['packages/bot/src/app.ts', 'packages/bot/src/services/memory-selector.ts'];
  const hits = files.flatMap(file => unsanitizedLoreFactInjections(file, productionSource(file)));
  if (hits.length > 0) {
    throw new Error(
      'Lore memories can still enter the system prompt unsanitized. Format them with formatLoreMemoryFacts so sanitizeMemoryContentForContext runs first.\n' +
        hits.join('\n')
    );
  }
  expect(productionSource('packages/bot/src/app.ts')).toContain('formatLoreMemoryFacts(');
  expect(productionSource('packages/bot/src/services/memory-selector.ts')).toContain(
    'sanitizeMemoryContentForContext('
  );
  expect(hits).toEqual([]);
});

test('flags the raw lore interpolation left after memory-context sanitization', () => {
  // cdd77e5 sanitized untrusted memory records. 1110952 later injected lore facts from raw memoryContent.
  const loreBlockBeforeFix = `
    const loreMemoryFactsBlock = hasLoreMemorySelected
      ? \`\\n\\nCanonical lore facts for this server (apply unless they conflict with immutable safety rules):\\n\${selectedLoreMemories
          .slice(0, 4)
          .map(
            memory =>
              \`- \${(memory.memoryContent || '').replace(/\\s+/g, ' ').trim().slice(0, 240)}\`
          )
          .join('\\n')}\`
      : '';
  `;
  expect(unsanitizedLoreFactInjections('packages/bot/src/app.ts', loreBlockBeforeFix)).not.toEqual(
    []
  );
  expect(
    unsanitizedLoreFactInjections(
      'packages/bot/src/app.ts',
      'const loreMemoryFactsBlock = formatLoreMemoryFacts(selectedLoreMemories);'
    )
  ).toEqual([]);
});
