/**
 * What a ClickUp chat message means for Serra: a message for the core (and in which thread), an answer typed on a copy
 * of an approval, a pairing code, or nothing. Pure.
 *
 * - **The owner's DM** with Serra's member: every top-level message starts a job, whose thread is the message itself;
 *   Serra answers in its reply thread, and a reply there carries the job on.
 * - **A channel or a group DM**: only a top-level message that mentions Serra's member starts a job, in that message's
 *   reply thread. Replies in a thread Serra owns reach the core, a mention or not, like a reply in a Slack thread.
 * - **Before pairing**, a top-level DM is either the pairing code or gets a fixed line.
 *
 * Serra's own messages (its member's `user_id`) are never for Serra. ClickUp has no bots or webhooks in chat.
 */
import type { IncomingMessage } from '../types.ts';
import type { ChannelType, ClickUpMessage } from './api.ts';
import { clickupId } from './ids.ts';

/** A pairing code as the app shows it: 8 letters and digits, sent alone (spaces allowed, as the app groups it). */
const CODE = /^[A-Za-z2-9]{4} ?[A-Za-z2-9]{4}$/;

/** The code in `text`, when the message is only a pairing code. */
export const pairingCode = (text: string): string | null => {
  const trimmed = text.trim().replace(/^`|`$/g, '');
  return CODE.test(trimmed) ? trimmed.replace(' ', '').toUpperCase() : null;
};

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * How a mention of Serra's member can look in a message's Markdown. ClickUp doesn't document it, so all the forms it
 * plausibly takes are read (an assumption, checked against nothing real):
 * - a plain `@Name` (the member's username, any case, not followed by more of a name),
 * - a Markdown link whose text is `@Name` or `Name`, as a rich-text mention may be exported: `[@Name](…)`,
 * - `<@id>` or a link with the member's ID in it, as some chats write a mention.
 */
const mentionForms = (username: string, botId: string): RegExp[] => {
  const name = escape(username);
  const id = escape(botId);
  // Links first: their text holds the plain form too.
  return [
    ...(username ? [new RegExp(`\\[@?${name}\\]\\([^)\\s]*\\)`, 'giu')] : []),
    ...(botId ? [new RegExp(`\\[[^\\]\\n]*\\]\\([^)\\s]*\\b${id}\\b[^)\\s]*\\)`, 'gu'), new RegExp(`<@${id}>`, 'gu')] : []),
    ...(username ? [new RegExp(`(?<![\\p{L}\\p{N}_@])@${name}(?![\\p{L}\\p{N}_])`, 'giu')] : []),
  ];
};

/** Whether `content` mentions Serra's member. */
export const mentionsBot = (content: string, username: string, botId: string): boolean =>
  mentionForms(username, botId).some((form) => new RegExp(form.source, form.flags.replace('g', '')).test(content));

/** `content` with every mention of Serra's member taken out. */
export const withoutBotMention = (content: string, username: string, botId: string): string =>
  mentionForms(username, botId).reduce((text, form) => text.replace(form, ' '), content).replace(/[ \t]{2,}/g, ' ').trim();

/** Where a polled message was written: its channel, and the thread it is a reply in (null for a top-level message). */
export interface Where { channel: string; type: ChannelType; thread: string | null }

export type Translated =
  | { kind: 'message'; msg: IncomingMessage }
  /** Nobody is paired yet and someone DMs Serra's member: `code` when the message could be the pairing code. */
  | { kind: 'unpaired'; channel: string; from: string; code: string | null };

export interface TranslateContext {
  botId: string;
  username: string;
  /** The owner's ClickUp user ID, or null before pairing. */
  owner: string | null;
}

export const translateMessage = (message: ClickUpMessage, where: Where, context: TranslateContext): Translated | null => {
  if (message.userId === context.botId) return null;
  const text = message.content;
  if (!text.trim()) return null;
  const dm = where.type === 'DM';
  const mention = mentionsBot(text, context.username, context.botId);
  const base = { channel: clickupId(where.channel), messageTs: message.id, user: clickupId(message.userId), text };
  if (where.thread !== null) {
    // A reply in a thread Serra owns (the poller reads no other): it carries the job on.
    return { kind: 'message', msg: { ...base, threadTs: where.thread, direct: dm || mention, ...(dm ? { im: true } : {}) } };
  }
  if (dm && context.owner === null) return { kind: 'unpaired', channel: where.channel, from: message.userId, code: pairingCode(text) };
  if (!dm && !mention) return null;
  return { kind: 'message', msg: { ...base, threadTs: message.id, direct: true, ...(dm ? { im: true } : {}) } };
};

/**
 * The answer a reply on a copy of an approval names: an option's number or its label, any case. Null when it names none.
 * A copy offers a few single answers (`src/chat/mirrors.ts`), so one number or one label is all it takes.
 */
export const copyAnswer = (text: string, labels: readonly string[]): number | null => {
  const input = text.trim().replace(/^\*+|\*+$/g, '').trim().toLowerCase();
  if (/^\d{1,2}$/.test(input)) {
    const index = Number(input) - 1;
    return index >= 0 && index < labels.length ? index : null;
  }
  const index = labels.findIndex((label) => label.trim().toLowerCase() === input);
  return index === -1 ? null : index;
};
