// What the voice bubble says out loud about a worker's reply: its opening sentences, verbatim, never code. Pure.
// The worker writes Markdown for a screen; the ear gets at most `MAX_WORDS` of its first prose, cut at a sentence end.
// A sentence that carries a path, a URL (other than a pull request) or a code span longer than a name is dropped whole,
// never trimmed, so the words left can't change meaning. Nothing clean left: null, and the caller says a neutral line.

/** About fifteen seconds of speech. */
const MAX_WORDS = 40;

const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)\S*/g;
const URL = /\bhttps?:\/\/\S+/;
/** A file path: a slash between names, or a name with a code file's extension. */
const PATH = /(?:^|[\s(])(?:\.{0,2}\/)?[\w.-]+\/[\w./-]+|\b[\w-]+\.(?:ts|tsx|js|mjs|cjs|json|md|py|swift|go|rs|rb|java|kt|css|html|ya?ml|sh|toml|lock)\b/;

/** Inline code: a short name is read as words (`pnpm test` → pnpm test); anything longer drops the sentence. */
const speakInlineCode = (sentence: string): string | null => {
  let dropped = false;
  const spoken = sentence.replace(/`([^`]*)`/g, (_match, inner: string) => {
    if (inner.length > 24 || /[/\\{}();=<>]/.test(inner)) { dropped = true; return ''; }
    return inner;
  });
  return dropped ? null : spoken;
};

/** Markdown emphasis, links and list marks as plain words. */
const plain = (text: string): string => text
  // Links first: a pull request's URL inside `[PR #130](…)` would otherwise be rewritten and break the link.
  .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  .replace(/\[([^\]]+)\]\((?:[^)]*)\)/g, '$1')
  .replace(PR_URL, (_match, number: string) => `pull request ${number}`)
  .replace(/(\*\*|__)(.+?)\1/g, '$2')
  .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?:;]|$)/g, '$1$2')
  .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
  .replace(/\s+/g, ' ')
  .trim();

/** Paragraphs a listener would hear: not code, tables, quotes, headings or rules. */
const proseParagraphs = (markdown: string): string[] => markdown
  .replace(/```[\s\S]*?(?:```|$)/g, '\n\n')
  .split(/\n\s*\n/)
  .map((block) => block.trim())
  .filter((block) => block && !/^(?:#{1,6}\s|\||>|-{3,}|\*{3,}|<)/.test(block) && /[A-Za-z]{2}/.test(block));

/** Sentences end at . ! or ? before a space or the end; a dot inside `session.ts` or `v1.2` doesn't end one. */
const sentencesOf = (paragraph: string): string[] => paragraph.match(/(?:[^.!?]|[.!?](?!\s|$))+(?:[.!?]+(?=\s|$)|$)/g)?.map((part) => part.trim()).filter(Boolean) ?? [];

const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;

/**
 * The opening sentences of a reply, safe to speak, up to `max` words, or null when the reply opens with nothing a
 * listener should hear. Only the first prose paragraph counts: the lead is the worker's summary, not a tour of the reply.
 */
export const spokenLead = (markdown: string, max = MAX_WORDS): string | null => {
  const first = proseParagraphs(markdown)[0];
  if (!first) return null;
  const kept: string[] = [];
  let count = 0;
  for (const raw of sentencesOf(first.replace(/\n/g, ' '))) {
    const withCode = speakInlineCode(raw);
    if (withCode === null) continue;
    // A Markdown link is heard as its words, so only a bare URL drops the sentence.
    const prOnly = withCode.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(PR_URL, 'pull request');
    if (URL.test(prOnly) || PATH.test(prOnly)) continue;
    const sentence = plain(withCode);
    if (!sentence) continue;
    const size = words(sentence);
    if (count + size > max) {
      // The first sentence alone is too long: cut it at a word boundary rather than say nothing.
      if (kept.length === 0) kept.push(`${sentence.split(/\s+/).slice(0, max).join(' ').replace(/[,;:]$/, '')}…`);
      break;
    }
    kept.push(sentence);
    count += size;
  }
  const lead = kept.join(' ').trim();
  return lead ? lead : null;
};

/**
 * Text made safe for speech: secrets hidden by `scrub` (passed in, so this file stays pure), and any sentence still
 * holding a token's shape dropped whole. Null when nothing is left.
 */
export const safeForSpeech = (text: string, scrub: (text: string) => string): string | null => {
  const kept = sentencesOf(scrub(text)).filter((sentence) => !sentence.includes('[hidden]'));
  const out = kept.join(' ').trim();
  return out ? out : null;
};
