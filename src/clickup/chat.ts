/**
 * ClickUp as a chat: the `ChatPort` the core calls freely and the `WorkerWriter` only `deliver` holds. Everything that
 * knows ClickUp's messages lives here: who can see a conversation, the copy of Serra's notices, Markdown, question
 * cards without buttons, and the 👀 and ⏳ reactions.
 *
 * Where things are. A conversation is a ClickUp chat channel (a channel, a DM or a group DM). A job's thread is the
 * reply thread of the message that started it: Serra answers there, and a reply there carries the job on.
 *
 * Who can see a conversation: the owner's DM with Serra's member is theirs alone; everything else counts as outside,
 * since ClickUp can't tell Serra who in a channel is on the owner's team.
 *
 * ClickUp's chat has no buttons, no typing indicator and no files. A question lists its answers, and is answered by a
 * reply with the number or the label; a file the worker attaches is named in the reply instead.
 */
import { chatName } from '../chat/connection.ts';
import { MessageGone, type Audience, type ChatPort, type HistoryLine, type InPlaceOf, type Notice, type OwnerNotify, type PersonId, type Replacement, type Target, type WorkerOut } from '../chat/port.ts';
import type { ThreadStore } from '../chat/threads.ts';
import { clearedFor, type Cleared, type WorkerWriter } from '../chat/writer.ts';
import type { Clock } from '../clock.ts';
import { errorMessage } from '../lib/errors.ts';
import type { QuestionCard } from '../questions.ts';
import { isGone, type ClickUpApi } from './api.ts';
import { clickupId, clickupRaw, REACTIONS } from './ids.ts';
import { mentionsBot, withoutBotMention } from './incoming.ts';
import { link, messageText } from './markup.ts';
import type { Poller } from './poller.ts';

/** How old an answer about who can see a conversation may be when worker words are written on it. */
const CLEARED_TTL_MS = 60_000;
/** How many earlier replies of a thread reach the worker. */
const HISTORY = 50;

/** What an upload answers: ClickUp's chat API takes no files, so the reply says so where the file would be. */
export const NO_FILES = 'ClickUp chat can’t take files';

type Logger = { warn(message: string): void; debug(message: string): void };

const QUESTION_HINTS: Record<Extract<Notice, { kind: 'question-hint' }>['hint'], string> = {
  'choose': 'Choose an answer first: reply with its number or label.',
  'invalid-answer': 'Please reply with the number or the label of one of the answers.',
  'changed': 'That question changed or was already answered in T3. I’ll check for the next one.',
  'not-sent': 'I couldn’t send that answer to T3. Please try again, or answer in T3.',
  'owner-only': 'Only the bot’s owner can allow this.',
  'unconfirmed': 'I couldn’t confirm who can see this conversation just now, so I haven’t taken that answer. Please answer again in a minute.',
};

const noticeText = (notice: Notice): string => {
  switch (notice.kind) {
    case 'here': return 'I\'m here. What do you need?';
    case 'refused': return 'Sorry, I only take requests from my owner.';
    case 'failed': return notice.owner
      ? 'Something went wrong on my side, so I couldn\'t pick this up. The details are in Serra\'s Jobs and log.'
      : 'Something went wrong on my side, so I couldn\'t pick this up. My owner will take a look.';
    case 'withheld': return 'Some of what I knew for this answer has since been made private, so I won\'t post it. Ask again and I\'ll answer with what I may share now.';
    case 'unconfirmed': return 'I couldn\'t confirm who can see this conversation just now, so I haven\'t posted my answer here. Ask again in a minute and I\'ll try again.';
    case 'setup-problem': return notice.problem === 'bad-token'
      ? 'I can\'t check who can see this conversation: my ClickUp token isn\'t accepted. I\'ve told my owner how to fix it.'
      : 'I can\'t check who can see this conversation: I\'m missing access here. I\'ve told my owner how to fix it.';
    case 'fresh-session': return 'Some knowledge this conversation used has changed, so I\'m carrying on in a fresh session.';
    case 'waiting-in-t3': return notice.where === 'app'
      ? 'I\'m waiting for you in the Serra app: answer it in Jobs › Transcript. Messages here reach me once it\'s answered.'
      : 'I\'m waiting for you in T3: it needs an action there, such as a token, an approval, or a question ClickUp can\'t show. Messages here reach me once it\'s answered.';
    case 'images-unsupported': return `${notice.agent} can't see images, so it only got the file's path.`;
    case 'question-hint': return QUESTION_HINTS[notice.hint];
  }
};

/** What a question card asks for, by how it is answered. */
const howToAnswer = (question: QuestionCard['questions'][number], copy: boolean): string => {
  const where = copy ? 'Reply to this message' : 'Reply in this thread';
  if (!question.options.length) return `${where} with your answer.`;
  if (question.multiSelect) return `${where} with the numbers, like 1,3.`;
  return `${where} with the number or the label${!copy && question.allowCustomAnswer !== false ? ', or your own answer' : ''}.`;
};

export interface ClickUpChatOptions {
  api: ClickUpApi;
  workspace: string;
  /** The message each run's reply went out as, so a restart finds it (`src/chat/threads.ts`). */
  store: Pick<ThreadStore, 'replyOf' | 'recordReply'>;
  /** Serra's member, known after it signed in. */
  botId: () => string;
  username: () => string;
  /** The owner's ClickUp user ID and their DM with Serra's member, or null before they paired. */
  owner: () => { id: string; dm: string } | null;
  /** Names of the workspace's members, by core ID. */
  names: ReadonlyMap<string, string>;
  poller: Pick<Poller, 'track' | 'closeCopy' | 'typeOf'>;
  logger: Logger;
  clock: Pick<Clock, 'now'>;
}

export const createClickUpChat = ({ api, workspace, store, botId, username, owner, names, poller, logger, clock }: ClickUpChatOptions): { chat: ChatPort; writer: WorkerWriter } => {
  const now = (): number => clock.now();
  const self = (): PersonId => clickupId(botId());
  /** Never anyone's ID before pairing: a ClickUp user ID is a number. */
  const ownerId = (): PersonId => clickupId(owner()?.id ?? 'unpaired');

  const audienceOf = (target: Target): Audience => {
    const paired = owner();
    const conversation = clickupRaw(target.conversation);
    // The DM the owner paired in, while ClickUp still lists it as a one-to-one DM: a channel it became (or one not
    // listed yet) is outside.
    return paired !== null && conversation === paired.dm && poller.typeOf(conversation) === 'DM' ? 'owner' : 'external';
  };

  /** Posts in a job's thread (as a reply to its first message), or in the conversation itself. Returns the message's ID. */
  const post = async (target: Target, content: string): Promise<string> => {
    const channel = clickupRaw(target.conversation);
    const sent = target.thread ? await api.reply(workspace, target.thread, content) : await api.post(workspace, channel, content);
    // Serra's own post keeps its thread read for replies.
    if (target.thread) poller.track(target.thread, channel, { since: now(), now: now() });
    return sent.id;
  };

  const footer = (link_: string | null, notify: OwnerNotify): string => {
    const t3 = link_ ? link(link_, 'T3 thread') : 'T3 thread';
    // The owner is named, never mentioned: nothing Serra posts notifies anyone by name.
    return `_${notify === 'cc' ? 'cc my owner · ' : ''}${t3}_`;
  };
  const replyText = (body: string, link_: string | null, notify: OwnerNotify): string =>
    messageText(`${notify === 'callout' ? '**This one needs you.**\n\n' : ''}${body}`, footer(link_, notify));

  const questionText = (card: QuestionCard, copyOf?: { chat: string; link: string | null }): string => {
    const question = card.questions[card.index];
    if (!question) throw new Error(`The card has no question ${card.index + 1}`);
    const head = `**I need your input${card.questions.length > 1 ? ` (${card.index + 1}/${card.questions.length})` : ''}.**\n${question.question}`;
    const listed = question.options.length
      ? `\n\n${question.options.map((option, index) => `${index + 1}. ${option.label}${option.description && option.description !== option.label ? ` — ${option.description}` : ''}`).join('\n')}`
      : '';
    const who = question.id === 'permission' ? ' Only the bot owner can answer.' : '';
    const from = copyOf ? `From ${chatName(copyOf.chat)}${copyOf.link ? ` · ${link(copyOf.link, 'Open thread')}` : ''}. ` : '';
    return messageText(`${head}${listed}`, `_${from}${howToAnswer(question, copyOf !== undefined)}${who}_`);
  };

  const answeredText = (card: QuestionCard, by?: PersonId, via?: string): string => {
    const lines = card.questions.flatMap((question) => {
      const answer = Object.hasOwn(card.answers, question.id) ? card.answers[question.id] : undefined;
      const label = (value: string): string => question.options.find((option) => (option.value ?? option.label) === value)?.label ?? value;
      return answer === undefined ? [] : [`${question.question}\n**${Array.isArray(answer) ? answer.map(label).join(', ') : label(answer)}**`];
    });
    const head = via ? `Answered in ${chatName(via)}.` : by ? 'Answer sent. Continuing…' : 'This question is no longer waiting for an answer.';
    return messageText([head, ...lines].join('\n\n'));
  };

  const render = (out: WorkerOut): string => {
    switch (out.kind) {
      case 'reply': return replyText(out.markdown, out.link, out.notify);
      case 'status': {
        const at = new Date(out.updatedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
        return messageText(out.markdown, `_Updated ${at} · ${link(out.link, 'T3 thread')}_`);
      }
      case 'progress': return `_${out.text.replace(/\s+/g, ' ').replace(/_/g, ' ').slice(0, 500)}_`;
      case 'question': return questionText(out.card, out.copyOf);
      case 'answered': return answeredText(out.card, out.by, out.via);
      case 'review': return messageText(out.markdown, `_Prepared by ${out.from} · ${link(out.link, 'request thread')}_`);
      case 'failure-detail': return `Something went wrong on my side.\n\`\`\`\n${out.line.slice(0, 500).replace(/`/g, 'ˋ')}\n\`\`\``;
    }
  };

  const noticeContent = (notice: Replacement, inPlaceOf?: InPlaceOf): string => {
    if (notice.kind === 'question-closed') return 'This question was closed: some knowledge it used was made private.';
    if (notice.kind === 'question-over') return notice.answered ? 'Answer sent. Continuing…' : 'This question is no longer waiting for an answer.';
    const text = noticeText(notice);
    if (notice.kind === 'waiting-in-t3' && notice.link && !notice.where) return `${text}\n\n${link(notice.link, 'Open it in T3')}`;
    if (inPlaceOf?.frame === 'reply') return replyText(text, inPlaceOf.link, inPlaceOf.notify);
    return text;
  };

  const said = (text: string): { mentions: string[]; prose: string } => {
    const mentioned = mentionsBot(text, username(), botId());
    return { mentions: mentioned ? [self()] : [], prose: mentioned ? withoutBotMention(text, username(), botId()) : text };
  };

  const chat: ChatPort = {
    self: () => self(),
    owner: () => ownerId(),
    displayName: async (person) => names.get(person) ?? clickupRaw(person),
    // Other people's mentions aren't documented by ClickUp, so only Serra's own is read; the rest stays as written.
    parse: (_conversation, text) => said(text),
    async read(_conversation, text) {
      const { mentions, prose } = said(text);
      return { text: prose, mentions, prose };
    },
    async history(target, before) {
      if (target.thread === null || target.thread === before) return { lines: [], more: false };
      try {
        const page = await api.replies(workspace, target.thread, HISTORY);
        const cut = page.items.find((message) => message.id === before)?.date;
        const lines: HistoryLine[] = page.items
          .filter((message) => message.id !== before && (cut === undefined || message.date < cut))
          .sort((a, b) => a.date - b.date)
          .map((message) => ({
            id: message.id, text: message.content, files: [],
            from: message.userId === botId() ? { kind: 'self' } : { kind: 'person', id: clickupId(message.userId) },
          }));
        return { lines, more: page.next !== null };
      } catch (error) {
        logger.debug(`Reading ClickUp thread ${target.thread} failed: ${errorMessage(error)}`);
        return null;
      }
    },
    // ClickUp's chat API carries no attachments: nothing comes in with a message.
    receiveFiles: async () => '',
    // ClickUp gives a message no web link in its API.
    permalink: async () => null,
    async findReply(target, intent) {
      const found = store.replyOf(intent.runId);
      return found && found.chat === clickupRaw(target.conversation) ? found.id : null;
    },
    audience: async (target) => ({ ok: true, value: audienceOf(target) }),
    async notice(target, notice, inPlaceOf) {
      const id = await post(target, noticeContent(notice, inPlaceOf));
      if (inPlaceOf?.runId) store.recordReply(inPlaceOf.runId, clickupRaw(target.conversation), id);
      return id;
    },
    async replaceWithNotice(ref, notice, frame) {
      poller.closeCopy(ref.id);
      return api.edit(workspace, ref.id, noticeContent(notice, frame === 'status' ? { runId: '', frame } : undefined))
        .then(() => true, (error: unknown) => { logger.debug(`Replacing ClickUp message ${ref.id} failed: ${errorMessage(error)}`); return false; });
    },
    async remove(ref) {
      poller.closeCopy(ref.id);
      await api.remove(workspace, ref.id).catch((error: unknown) => logger.debug(`Removing ClickUp message ${ref.id} failed: ${errorMessage(error)}`));
    },
    async acknowledge(ref, on) {
      // A reaction ClickUp doesn't take (or one already there) is a 400: best effort, so it passes quietly.
      await api.react(workspace, ref.id, REACTIONS.seen, on).catch((error: unknown) => logger.debug(`👀 on ClickUp message ${ref.id} failed: ${errorMessage(error)}`));
    },
    // ClickUp's chat has no typing indicator.
    setWorking: async () => {},
  };

  /** A proof is for one conversation and a short while, as Slack's writer checks. */
  const check = (proof: Cleared, conversation = proof.target.conversation): void => {
    if (proof.target.conversation !== conversation) throw new Error(`Cleared for ${proof.target.conversation}, not ${conversation}`);
    if (now() - proof.at > CLEARED_TTL_MS) throw new Error(`Who can see ${conversation} was checked too long ago to post on`);
  };

  const writer: WorkerWriter = {
    async clear(target) {
      return { ok: true, value: clearedFor(target, audienceOf(target), now()) };
    },
    async send(proof, out) {
      check(proof);
      const id = await post(proof.target, render(out));
      if (out.kind === 'reply' || out.kind === 'status') store.recordReply(out.runId, clickupRaw(proof.target.conversation), id);
      // A copy of an approval is answered by a reply to it: its replies are read from now on.
      if (out.kind === 'question' && out.copyOf && !proof.target.thread) {
        const question = out.card.questions[out.card.index];
        poller.track(id, clickupRaw(proof.target.conversation), { since: now() - 5_000, now: now() }, { nonce: out.card.nonce, labels: question?.options.map((option) => option.label) ?? [] });
      }
      return id;
    },
    async revise(proof, ref, out) {
      check(proof, ref.conversation);
      if (out.kind === 'answered') poller.closeCopy(ref.id);
      try { await api.edit(workspace, ref.id, render(out)); }
      catch (error) {
        if (isGone(error)) throw new MessageGone(ref);
        throw error;
      }
    },
    async upload(proof) {
      check(proof);
      return new Error(NO_FILES);
    },
  };

  return { chat, writer };
};

