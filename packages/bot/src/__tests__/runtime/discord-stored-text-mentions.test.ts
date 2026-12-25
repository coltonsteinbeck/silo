import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '../../../../..');

const storedTextEcho = /memory\.memoryContent|truncatedPrompt|getSavedSystemPrompt|systemPrompt/;

/** Files that echo stored or saved text to Discord without neutralizing @everyone/@here. */
export function unsanitizedStoredDiscordEchoes(file: string, source: string): string[] {
  const hits: string[] = [];
  if (!storedTextEcho.test(source)) return hits;
  if (!/sanitizeDiscordMassMentions\s*\(/.test(source)) {
    hits.push(`${file}: stored text is echoed to Discord without sanitizeDiscordMassMentions`);
  }
  if (/\$\{[^}]*memory\.memoryContent\.slice/.test(source)) {
    hits.push(`${file}: raw memory.memoryContent is interpolated into a Discord reply`);
  }
  return hits;
}

function commandSource(relativePath: string): string {
  return readFileSync(resolve(root, relativePath), 'utf8');
}

test('memory view and saved prompt view neutralize mass mentions in stored text', () => {
  const files = ['packages/bot/src/commands/memory/view.ts', 'packages/bot/src/commands/config.ts'];
  const hits = files.flatMap(file => unsanitizedStoredDiscordEchoes(file, commandSource(file)));
  if (hits.length > 0) {
    throw new Error(
      'Stored or saved text can still ping @everyone or @here. Pass it through sanitizeDiscordMassMentions before the Discord reply.\n' +
        hits.join('\n')
    );
  }
  expect(hits).toEqual([]);
});

test('flags the stored-text echoes left after digest, search, and the 2.2.0 prompt view', () => {
  // 1110952 sanitized digest output. #82 sanitized search. 21fcf47 (#143) sanitized /config system-prompt view.
  const memoryViewBeforeFix = `
    embed.addFields({
      name: \`\${memory.contextType} - \${memory.id.slice(0, 8)}\`,
      value: \`\${memory.memoryContent.slice(0, 200)}\${memory.memoryContent.length > 200 ? '...' : ''}\${expiresText}\`,
      inline: false
    });
    await interaction.editReply({ embeds: [embed] });
  `;
  const configViewBeforeFix = `
    const truncatedPrompt =
      prompt.length > 1500 ? prompt.substring(0, 1500) + '...\\n*(truncated)*' : prompt;
    await interaction.editReply({
      content: \`**System Prompt**\\n\\\`\\\`\\\`\\n\${truncatedPrompt}\\n\\\`\\\`\\\`\`
    });
  `;
  expect(
    unsanitizedStoredDiscordEchoes('packages/bot/src/commands/memory/view.ts', memoryViewBeforeFix)
  ).not.toEqual([]);
  expect(
    unsanitizedStoredDiscordEchoes('packages/bot/src/commands/config.ts', configViewBeforeFix)
  ).not.toEqual([]);
  expect(
    unsanitizedStoredDiscordEchoes(
      'packages/bot/src/commands/memory/view.ts',
      'const value = sanitizeDiscordMassMentions(formatStoredMemoryField(memory.memoryContent));'
    )
  ).toEqual([]);
});
