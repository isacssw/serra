/**
 * The worker's Markdown as a ClickUp chat message. ClickUp's chat takes Markdown (`content_format: text/md`), so little
 * changes: links to anything but http(s) become plain text, `@everyone`-style words can't reach everyone, and a reply
 * longer than ClickUp's 40,000 characters is cut at a line and says the rest is in T3. Pure.
 */

/** ClickUp's cap on a chat message's content. */
export const MESSAGE_LIMIT = 40_000;

/** `[label](url)` for an http(s) URL, or just the label when the URL isn't one. */
export const link = (url: string, label: string): string =>
  (/^https?:\/\/[^\s<>()]+$/.test(url) ? `[${label.replace(/[[\]]/g, '')}](${url})` : label);

/** Markdown links to anything but http(s) (`javascript:`, `file:`) as their label. */
const safeLinks = (markdown: string): string =>
  markdown.replace(/\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (match, label: string, url: string) => (/^<?https?:\/\//.test(url) ? match : label));

/**
 * Words ClickUp may read as a mention of everyone in a channel. A zero-width space after the `@` keeps them as text.
 * Assumption: ClickUp's API doesn't turn a plain `@Name` into a mention that notifies; these are the broad ones.
 */
const quiet = (markdown: string): string => markdown.replace(/@(everyone|channel|here|all)\b/gi, '@​$1');

/**
 * The worker's Markdown as one message, `footer` (Serra's own line) under it. A body too long is cut at a line break
 * when there is one near the end, a code block it cut open is closed, and it says the rest is in T3.
 */
export const messageText = (markdown: string, footer = ''): string => {
  const tail = footer ? `\n\n${footer}` : '';
  const body = quiet(safeLinks(markdown.replace(/\r\n/g, '\n'))).trim();
  if (body.length + tail.length <= MESSAGE_LIMIT) return `${body}${tail}`;
  const note = '\n\n_…cut short, the full reply is in T3_';
  const room = MESSAGE_LIMIT - tail.length - note.length - 8;
  let cut = body.slice(0, room);
  const line = cut.lastIndexOf('\n');
  if (line > room * 0.6) cut = cut.slice(0, line);
  if ((cut.match(/^\s*```/gm) ?? []).length % 2 === 1) cut += '\n```';
  return `${cut}${note}${tail}`;
};
