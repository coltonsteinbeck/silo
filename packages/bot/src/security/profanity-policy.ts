const MILD_PROFANITY_TERMS = [
  'fuck',
  'fucking',
  'shit',
  'damn',
  'hell',
  'ass',
  'bastard',
  'crap',
  'bullshit',
  'wtf'
] as const;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildWholeWordRegex(term: string, global: boolean = false): RegExp {
  return new RegExp(`\\b${escapeRegex(term)}\\b`, global ? 'gi' : 'i');
}

const TERM_PATTERNS = MILD_PROFANITY_TERMS.map(term => ({
  term,
  testPattern: buildWholeWordRegex(term),
  replacePattern: buildWholeWordRegex(term, true)
}));

export function detectMildProfanity(content: string): string[] {
  const matches = new Set<string>();
  for (const { term, testPattern } of TERM_PATTERNS) {
    if (testPattern.test(content)) {
      matches.add(term);
    }
  }
  return [...matches];
}

function scrubOutsideUrls(content: string, scrub: (prose: string) => string): string {
  const urls = /https?:\/\//gi;
  const parts: string[] = [];
  let cursor = 0;
  let scheme: RegExpExecArray | null;
  while ((scheme = urls.exec(content))) {
    let end = urls.lastIndex;
    let depth = 0;
    for (; end < content.length; end += 1) {
      const character = content[end]!;
      if (/[\s<>"`]/u.test(character) || (character === ')' && depth === 0)) break;
      if (character === '(') depth += 1;
      if (character === ')') depth -= 1;
    }
    if (end === urls.lastIndex) continue;
    parts.push(scrub(content.slice(cursor, scheme.index)), content.slice(scheme.index, end));
    cursor = end;
    urls.lastIndex = end;
  }
  parts.push(scrub(content.slice(cursor)));
  return parts.join('');
}

export function sanitizeAssistantProfanity(
  content: string,
  options?: { preserveUrls?: boolean }
): {
  sanitized: string;
  changed: boolean;
  matchedTerms: string[];
} {
  const matchedTerms: string[] = [];
  const scrub = (text: string) => {
    let sanitized = text;
    for (const { term, testPattern, replacePattern } of TERM_PATTERNS) {
      if (testPattern.test(sanitized)) {
        sanitized = sanitized.replace(replacePattern, () => {
          matchedTerms.push(term);
          return '***';
        });
      }
    }
    return sanitized;
  };
  const sanitized = options?.preserveUrls ? scrubOutsideUrls(content, scrub) : scrub(content);

  return {
    sanitized,
    changed: sanitized !== content,
    matchedTerms
  };
}

export const profanityPolicy = {
  detectMildProfanity,
  sanitizeAssistantProfanity
};
