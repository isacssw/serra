/**
 * Telegram as a chat: the `ChatPort` the core calls freely and the `WorkerWriter` only `deliver` holds. Everything that
 * knows Telegram's messages lives here: who can see a chat, the copy of Serra's notices, HTML and inline keyboards,
 * the 👀 reaction and "typing…", and the thread record Serra keeps because Telegram has none (`src/chat/threads.ts`).
 *
 * Who can see a chat: the owner's private chat with the bot is theirs alone; any other chat (someone else's private
 * chat, a group) counts as outside, since Telegram can't say who is on the owner's team.
 */
import { extname } from 'node:path';
import { chatId, chatName, rawId } from '../chat/connection.ts';
import { MessageGone, type Audience, type ChatPort, type HistoryLine, type InPlaceOf, type Notice, type OwnerNotify, type PersonId, type Replacement, type Result, type Target, type WorkerOut } from '../chat/port.ts';
import { clearedFor, type Cleared, type WorkerWriter } from '../chat/writer.ts';
import type { Clock } from '../clock.ts';
import { errorMessage } from '../lib/errors.ts';
import type { QuestionCard } from '../questions.ts';
import { TelegramError, type InlineKeyboard, type TelegramApi } from './api.ts';
import { receiveTelegramFiles } from './files.ts';
import { escapeHtml, link, markdownToHtml, messageHtml, plain } from './markup.ts';
import type { ThreadStore } from '../chat/threads.ts';

/** The most a card's HTML may be: under Telegram's 4096, with room for its entities. */
const CARD_LIMIT = 4000;

/** `build`'s HTML from `text`, cut until it fits: the text is cut, never the HTML, which Telegram refuses half closed. */
const fitted = (text: string, build: (text: string) => string): string => {
  let cut = text;
  let html = build(cut);
  while (html.length > CARD_LIMIT && cut.length > 0) {
    cut = cut.slice(0, Math.floor(cut.length * 0.8));
    html = build(`${cut}…`);
  }
  return html;
};

export const TELEGRAM = 'telegram';
/** A Telegram ID (chat or user) as the core keeps it. */
export const telegramId = (raw: string | number): string => chatId(TELEGRAM, String(raw));

/** The reactions Serra puts on a person's message: seen and being worked on, and held for an update. */
export const SEEN = '👀';
export const HELD = '😴';

/** How old an answer about who can see a chat may be when worker words are written on it. */
const CLEARED_TTL_MS = 60_000;
/** Buttons a question card shows; more options are listed and answered by number. */
const MAX_BUTTONS = 8;

type Logger = { warn(message: string): void; debug(message: string): void };

/** A question card's button: `q:<nonce>:<option>`, well inside Telegram's 64 bytes. */
export const questionData = (nonce: string, index: number): string => `q:${nonce}:${index}`;
export const QUESTION_DATA = /^q:([a-f0-9]{32}):(\d{1,2})$/;

const QUESTION_HINTS: Record<Extract<Notice, { kind: 'question-hint' }>['hint'], string> = {
  'choose': 'Choose an answer first.',
  'invalid-answer': 'Please choose one of the answers, or reply with its label or number.',
  'changed': 'That question changed or was already answered in T3. I’ll check for the next one.',
  'not-sent': 'I couldn’t send that answer to T3. Please try again, or answer in T3.',
  'owner-only': 'Only the bot’s owner can allow this.',
  'unconfirmed': 'I couldn’t confirm who can see this chat just now, so I haven’t taken that answer. Please answer again in a minute.',
};

const noticeText = (notice: Notice): string => {
  switch (notice.kind) {
    case 'here': return 'I\'m here. What do you need?';
    case 'refused': return 'Sorry, I only take requests from my owner.';
    case 'failed': return notice.owner
      ? 'Something went wrong on my side, so I couldn\'t pick this up. The details are in Serra\'s Jobs and log.'
      : 'Something went wrong on my side, so I couldn\'t pick this up. My owner will take a look.';
    case 'withheld': return 'Some of what I knew for this answer has since been made private, so I won\'t post it. Ask again and I\'ll answer with what I may share now.';
    case 'unconfirmed': return 'I couldn\'t confirm who can see this chat just now, so I haven\'t posted my answer here. Ask again in a minute and I\'ll try again.';
    case 'setup-problem': return 'I can\'t check who can see this chat: my Telegram token isn\'t accepted. I\'ve told my owner how to fix it.';
    case 'fresh-session': return 'Some knowledge this conversation used has changed, so I\'m carrying on in a fresh session.';
    case 'test': return 'Test message from Serra: this chat works.';
    case 'waiting-in-t3': return notice.where === 'orca'
      ? 'I\'m waiting for you in Orca: open Orca to answer. Messages here reach me once it\'s answered.'
      : notice.where === 'app'
      ? 'I\'m waiting for you in the Serra app: answer it in Jobs › Transcript. Messages here reach me once it\'s answered.'
      : 'I\'m waiting for you in T3: it needs an action there, such as a token, an approval, or a question Telegram can\'t show. Messages here reach me once it\'s answered.';
    case 'orca-unavailable': return 'Orca isn’t running. Open Orca and this job will continue.';
    case 'images-unsupported': return `${notice.agent} can't see images, so it only got the file's path.`;
    case 'usage-limit': {
      if (notice.outcome === 'fallback') return `${notice.agent} hit its usage limit; retrying once on ${notice.target}.`;
      if (notice.outcome === 'wait') return `${notice.agent} hit its usage limit; will retry automatically ${notice.retryClock ? `at ${notice.retryClock}` : `in ${notice.waitLabel}`}.`;
      return notice.retried
        ? `${notice.agent} hit its usage limit and the retry${notice.retryTarget ? ` on ${notice.retryTarget}` : ''} also failed. Left in Needs you.`
        : `${notice.agent} hit its usage limit. Left in Needs you.`;
    }
    case 'question-hint': return QUESTION_HINTS[notice.hint];
  }
};

const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

export interface TelegramChatOptions {
  api: TelegramApi;
  store: ThreadStore;
  /** The bot's Telegram user ID and @username, known after `getMe`. */
  botId: () => string;
  username: () => string;
  /** The owner's Telegram user ID, or null before they paired. */
  owner: () => string | null;
  /** Names learned from messages: Telegram has no lookup by ID. */
  names: ReadonlyMap<string, string>;
  profileDir: string;
  logger: Logger;
  clock: Pick<Clock, 'now'>;
}

/** A message's text as Serra keeps it in its thread record. */
const lineText = (out: WorkerOut): string => {
  switch (out.kind) {
    case 'reply': case 'status': case 'review': return out.markdown;
    case 'progress': return out.text;
    case 'question': return out.card.questions[out.card.index]?.question ?? '';
    case 'answered': return 'Answer sent.';
    case 'failure-detail': return 'Something went wrong on my side.';
  }
};

export const createTelegramChat = ({ api, store, botId, username, owner, names, profileDir, logger, clock }: TelegramChatOptions): { chat: ChatPort; writer: WorkerWriter } => {
  const now = (): number => clock.now();
  const self = (): PersonId => telegramId(botId());
  /** Never anyone's ID before pairing: a Telegram user ID is a number. */
  const ownerId = (): PersonId => telegramId(owner() ?? 'unpaired');
  const raw = (id: string): string => rawId(TELEGRAM, id);
  /** The bot's @mention. Usernames are letters, digits and underscores, so nothing in one needs escaping. */
  const mention = (): RegExp => new RegExp(`@${username().replace(/\W/g, '')}\\b`, 'gi');

  const audienceOf = (target: Target): Audience => {
    const paired = owner();
    // A private chat's ID is the person's own user ID.
    return paired !== null && raw(target.conversation) === paired ? 'owner' : 'external';
  };

  /** Posts in a thread, as a reply to its first message, and records the message in the thread. */
  const post = async (target: Target, html: string, text: string, keyboard?: InlineKeyboard): Promise<string> => {
    const chat = raw(target.conversation);
    const sent = await api.sendMessage(chat, html, { ...(target.thread ? { replyTo: Number(target.thread) } : {}), ...(keyboard ? { keyboard } : {}) });
    const id = String(sent.message_id);
    if (target.thread) store.add(chat, target.thread, { id, from: 'self', text }, now());
    return id;
  };

  const footer = (link_: string | null, notify: OwnerNotify): string => {
    const t3 = link_ ? link(link_, 'T3 thread') : 'T3 thread';
    return `<i>${notify === 'cc' ? 'cc my owner · ' : ''}${t3}</i>`;
  };
  const replyHtml = (body: string, link_: string | null, notify: OwnerNotify): string =>
    `${notify === 'callout' ? '<b>This one needs you.</b>\n\n' : ''}${messageHtml(body, footer(link_, notify))}`;

  /** A copy's line saying where the card is from (`src/chat/mirrors.ts`). */
  const fromLine = (copyOf: { chat: string; link: string | null }): string =>
    `<i>From ${escapeHtml(chatName(copyOf.chat))}${copyOf.link ? ` · ${link(copyOf.link, 'Open thread')}` : ''}</i>`;

  const questionHtml = (card: QuestionCard, copyOf?: { chat: string; link: string | null }): { html: string; keyboard?: InlineKeyboard } => {
    const question = card.questions[card.index];
    if (!question) throw new Error(`The card has no question ${card.index + 1}`);
    const buttons = question.options.length > 0 && !question.multiSelect && question.options.length <= MAX_BUTTONS;
    const listed = question.options.length > 0 && !buttons
      ? `\n\n${question.options.map((option, index) => `${index + 1}. ${escapeHtml(option.label)}${option.description && option.description !== option.label ? ` — ${escapeHtml(option.description)}` : ''}`).join('\n')}`
      : buttons ? `\n\n${question.options.filter((option) => option.description && option.description !== option.label).map((option) => `<b>${escapeHtml(option.label)}</b>: ${escapeHtml(option.description)}`).join('\n')}`.trimEnd() : '';
    const custom = !question.options.length || question.allowCustomAnswer !== false;
    const how = !question.options.length ? 'Reply with your answer.'
      : buttons ? (custom ? 'Tap an answer, or reply with your own.' : 'Tap an answer.')
        : question.multiSelect ? 'Reply with the numbers, like 1,3.' : 'Reply with a number.';
    const who = question.id === 'permission' || question.id === 'usage_limit' ? ' Only the bot owner can answer.' : '';
    // A copy is answered by its buttons only: a message here would be a new request, not an answer.
    const cardHtml = (text: string, list = listed): string => {
      const top = `<b>I need your input${card.questions.length > 1 ? ` (${card.index + 1}/${card.questions.length})` : ''}.</b>\n${markdownToHtml(text)}`;
      return copyOf ? `${top}${list}\n\n${fromLine(copyOf)}` : `${top}${list}\n\n<i>${how}${who}</i>`;
    };
    // The question is cut to fit, never the HTML (a cut tag is refused); a list too long for any room goes, the buttons stay.
    let html = fitted(question.question, (text) => cardHtml(text));
    if (html.length > CARD_LIMIT) html = fitted(question.question, (text) => cardHtml(text, ''));
    if (!buttons) return { html };
    return { html, keyboard: question.options.map((option, index) => [{ text: option.label.slice(0, 60), callback_data: questionData(card.nonce, index) }]) };
  };

  const answeredHtml = (card: QuestionCard, by?: PersonId, via?: string): string => {
    const head = via ? `Answered in ${chatName(via)}.` : by ? 'Answer sent. Continuing…' : 'This question is no longer waiting for an answer.';
    /** Each question cut to `room` characters (an ellipsis after a cut), its answer whole. */
    const build = (room: number): string => [escapeHtml(head), ...card.questions.flatMap((question) => {
      const answer = Object.hasOwn(card.answers, question.id) ? card.answers[question.id] : undefined;
      const label = (value: string): string => question.options.find((option) => (option.value ?? option.label) === value)?.label ?? value;
      const text = question.question.length > room ? `${question.question.slice(0, room)}…` : question.question;
      return answer === undefined ? [] : [`${markdownToHtml(text)}\n<b>${escapeHtml((Array.isArray(answer) ? answer.map(label).join(', ') : label(answer)).slice(0, 300))}</b>`];
    })].join('\n\n');
    let room = Math.max(0, ...card.questions.map((question) => question.question.length));
    let html = build(room);
    while (html.length > CARD_LIMIT && room > 0) { room = Math.floor(room * 0.8); html = build(room); }
    return html;
  };

  const render = (out: WorkerOut): { html: string; keyboard?: InlineKeyboard } => {
    switch (out.kind) {
      case 'reply': return { html: replyHtml(out.markdown, out.link, out.notify) };
      case 'status': {
        const at = new Date(out.updatedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
        return { html: messageHtml(out.markdown, `<i>Updated ${at} · ${link(out.link, 'T3 thread')}</i>`) };
      }
      case 'progress': return { html: `<i>${escapeHtml(out.text.slice(0, 500))}</i>` };
      case 'question': return questionHtml(out.card, out.copyOf);
      case 'answered': return { html: answeredHtml(out.card, out.by, out.via) };
      case 'review': return { html: messageHtml(out.markdown, `<i>Prepared by ${escapeHtml(out.from)} · ${link(out.link, 'request thread')}</i>`) };
      case 'failure-detail': return { html: `Something went wrong on my side.\n<code>${escapeHtml(out.line.slice(0, 500))}</code>` };
    }
  };

  const noticeHtml = (notice: Replacement, inPlaceOf?: InPlaceOf): string => {
    if (notice.kind === 'question-closed') return plain('This question was closed: some knowledge it used was made private.');
    if (notice.kind === 'question-over') return plain(notice.answered ? 'Answer sent. Continuing…' : 'This question is no longer waiting for an answer.');
    const text = noticeText(notice);
    if (notice.kind === 'waiting-in-t3' && notice.link && !notice.where) return `${plain(text)}\n\n${link(notice.link, 'Open it in T3')}`;
    if (inPlaceOf?.frame === 'reply') return replyHtml(text, inPlaceOf.link, inPlaceOf.notify);
    return plain(text);
  };

  const chat: ChatPort = {
    self: () => self(),
    owner: () => ownerId(),
    displayName: async (person) => names.get(person) ?? raw(person),
    parse(_conversation, text) {
      if (!username()) return { mentions: [], prose: text };
      return { mentions: mention().test(text) ? [self()] : [], prose: text.replace(mention(), ' ') };
    },
    async read(conversation, text) {
      const { mentions, prose } = chat.parse(conversation, text);
      return { text: prose.replace(/[ \t]{2,}/g, ' ').trim(), mentions, prose };
    },
    async history(target, before) {
      if (target.thread === null) return { lines: [], more: false };
      const lines: HistoryLine[] = store.lines(raw(target.conversation), target.thread, before).map((line) => ({
        id: line.id, text: line.text, files: [],
        from: line.from === 'self' ? { kind: 'self' } : { kind: 'person', id: telegramId(line.from) },
      }));
      return { lines, more: false };
    },
    receiveFiles: (_conversation, files, limit) => receiveTelegramFiles(api, files, profileDir, limit),
    async permalink(ref) {
      // Only a supergroup's messages have links; a private chat's don't.
      const group = /^-100(\d+)$/.exec(raw(ref.conversation));
      return group ? `https://t.me/c/${group[1]}/${ref.id}` : null;
    },
    async findReply(target, intent) {
      const found = store.replyOf(intent.runId);
      return found && found.chat === raw(target.conversation) ? found.id : null;
    },
    audience: async (target) => ({ ok: true, value: audienceOf(target) }),
    async notice(target, notice, inPlaceOf) {
      const id = await post(target, noticeHtml(notice, inPlaceOf), notice.kind);
      if (inPlaceOf?.runId) store.recordReply(inPlaceOf.runId, raw(target.conversation), id);
      return id;
    },
    async replaceWithNotice(ref, notice, frame) {
      return api.editMessageText(raw(ref.conversation), Number(ref.id), noticeHtml(notice, frame === 'status' ? { runId: '', frame } : undefined))
        .then(() => true, (error: unknown) => { logger.debug(`Replacing Telegram message ${ref.id} failed: ${errorMessage(error)}`); return false; });
    },
    async remove(ref) {
      await api.deleteMessage(raw(ref.conversation), Number(ref.id)).catch((error: unknown) => logger.debug(`Removing Telegram message ${ref.id} failed: ${errorMessage(error)}`));
    },
    async acknowledge(ref, on) {
      await api.setReaction(raw(ref.conversation), Number(ref.id), on ? SEEN : null).catch((error: unknown) => logger.debug(`👀 on Telegram message ${ref.id} failed: ${errorMessage(error)}`));
    },
    async setWorking(target, on) {
      if (on) await api.sendTyping(raw(target.conversation)).catch(() => {});
    },
  };

  /** A proof is for one conversation and a short while, as Slack's writer checks. */
  const check = (proof: Cleared, conversation = proof.target.conversation): void => {
    if (proof.target.conversation !== conversation) throw new Error(`Cleared for ${proof.target.conversation}, not ${conversation}`);
    if (now() - proof.at > CLEARED_TTL_MS) throw new Error(`Who can see ${conversation} was checked too long ago to post on`);
  };

  const writer: WorkerWriter = {
    clear: async (target): Promise<Result<Cleared>> => ({ ok: true, value: clearedFor(target, audienceOf(target), now()) }),
    async send(proof, out) {
      check(proof);
      const { html, keyboard } = render(out);
      const id = await post(proof.target, html, lineText(out), keyboard);
      if (out.kind === 'reply' || out.kind === 'status') store.recordReply(out.runId, raw(proof.target.conversation), id);
      return id;
    },
    async revise(proof, ref, out) {
      check(proof, ref.conversation);
      const { html, keyboard } = render(out);
      try { await api.editMessageText(raw(ref.conversation), Number(ref.id), html, keyboard ? { keyboard } : {}); }
      catch (error) {
        if (error instanceof TelegramError && /message to edit not found|MESSAGE_ID_INVALID/i.test(error.description)) throw new MessageGone(ref);
        throw error;
      }
    },
    async upload(proof, file) {
      check(proof);
      const chat = raw(proof.target.conversation);
      try {
        const sent = await api.sendFile(chat, file.path, { caption: file.label, photo: IMAGE.has(extname(file.path).toLowerCase()), ...(proof.target.thread ? { replyTo: Number(proof.target.thread) } : {}) });
        if (proof.target.thread) store.add(chat, proof.target.thread, { id: String(sent.message_id), from: 'self', text: file.label }, now());
        return null;
      } catch (error) { return error instanceof Error ? error : new Error(String(error)); }
    },
  };

  return { chat, writer };
};
