import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '../../../../..');
const sendCall = /\.(?:reply|editReply|followUp|edit)\s*\(/g;

/** Discord sends that can still parse @everyone, @here, or user mentions. */
export function mentionParsingSends(source: string): string[] {
  const hits: string[] = [];
  for (const match of source.matchAll(sendCall)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const close = matchingParen(source, open);
    const arg = source.slice(open + 1, close).trim();
    if (!arg.startsWith('{') || !/allowedMentions\s*:\s*\{\s*parse\s*:\s*\[\s*\]/.test(arg)) {
      hits.push(arg.slice(0, 80).replace(/\s+/g, ' '));
    }
  }
  return hits;
}

function matchingParen(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const char = source[i];
    if (char === "'" || char === '"' || char === '`') {
      i = skipString(source, i);
      continue;
    }
    if (char === '(') depth++;
    if (char === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error('Unclosed Discord send call');
}

function skipString(source: string, start: number): number {
  const quote = source[start];
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === '\\') {
      i++;
      continue;
    }
    if (quote === '`' && source[i] === '$' && source[i + 1] === '{') {
      i = matchingBrace(source, i + 1);
      continue;
    }
    if (source[i] === quote) return i;
  }
  throw new Error('Unclosed string in Discord send call');
}

function matchingBrace(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const char = source[i];
    if (char === "'" || char === '"' || char === '`') {
      i = skipString(source, i);
      continue;
    }
    if (char === '{') depth++;
    if (char === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error('Unclosed template expression in Discord send call');
}

function commandSource(relativePath: string): string {
  return readFileSync(resolve(root, relativePath), 'utf8');
}

test('draw and video Discord replies disable mention parsing', () => {
  const hits = ['packages/bot/src/commands/draw.ts', 'packages/bot/src/commands/video.ts'].flatMap(
    file => mentionParsingSends(commandSource(file)).map(hit => `${file}: ${hit}`)
  );
  if (hits.length > 0) {
    throw new Error(
      'Draw or video reply can still parse Discord mentions. Send an object with allowedMentions: { parse: [] }.\n' +
        hits.join('\n')
    );
  }
  expect(hits).toEqual([]);
});

test('flags the mention-parsing replies left after the #82 search, digest, and thread sweep', () => {
  // c6df2c1 added allowedMentions to search, digest, and thread. draw and video still sent strings.
  const drawBeforeFix = `
    await interaction.editReply(
      \`Error generating image: \${this.formatImageError(error, 'generation')}\`
    );
    await interaction.editReply({
      content: generation.content,
      embeds: [],
      files: generation.files
    });
  `;
  const videoBeforeFix = `
    await interaction.editReply('No video provider configured for grok-imagine-video.');
    await interaction.editReply({
      embeds: [],
      files: inlineVideo.files
    });
  `;
  expect(mentionParsingSends(drawBeforeFix)).toHaveLength(2);
  expect(mentionParsingSends(videoBeforeFix)).toHaveLength(2);
  expect(
    mentionParsingSends(
      "await interaction.editReply({ content: 'ok', allowedMentions: { parse: [] } });"
    )
  ).toEqual([]);
});
