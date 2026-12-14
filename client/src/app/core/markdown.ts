import { marked, type Tokens } from 'marked';
import DOMPurify from 'dompurify';

/**
 * Markdown -> sanitized HTML for reviews and answers: gfm + `==highlight==`,
 * sanitized before hitting [innerHTML] so an AI- or hand-written file can never
 * inject script. Images are dropped: a remote one would call out to its server
 * just by being shown.
 */

interface HighlightToken extends Tokens.Generic {
  type: 'highlight';
  text: string;
  tokens: Tokens.Generic[];
}

// `==text==` -> <mark>text</mark>, with inline markdown still parsed inside.
const highlightExtension = {
  name: 'highlight',
  level: 'inline' as const,
  start(src: string): number | undefined {
    const i = src.indexOf('==');
    return i < 0 ? undefined : i;
  },
  tokenizer(this: { lexer: { inlineTokens(s: string): Tokens.Generic[] } }, src: string) {
    const m = /^==(?=\S)([\s\S]*?\S)==/.exec(src);
    if (!m) return undefined;
    const token: HighlightToken = {
      type: 'highlight',
      raw: m[0],
      text: m[1],
      tokens: this.lexer.inlineTokens(m[1]),
    };
    return token;
  },
  renderer(this: { parser: { parseInline(t: Tokens.Generic[]): string } }, token: Tokens.Generic) {
    return `<mark>${this.parser.parseInline((token as HighlightToken).tokens)}</mark>`;
  },
};

marked.use({
  gfm: true,
  breaks: true,
  extensions: [highlightExtension],
});

export function renderMarkdown(md: string | null | undefined): string {
  const raw = marked.parse(md ?? '', { async: false }) as string;
  return DOMPurify.sanitize(raw, {
    ADD_TAGS: ['mark', 'u'],
    FORBID_TAGS: ['img', 'picture', 'video', 'audio', 'source', 'svg', 'style', 'form', 'input'],
    ADD_ATTR: ['target', 'rel'],
  });
}
