import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Inbound } from '../src/chat/connection.ts';
import { chatPairingCode } from '../src/chat/pairing.ts';
import { createClickUpApi, readTime } from '../src/clickup/api.ts';
import { NO_FILES } from '../src/clickup/chat.ts';
import { createClickUpConnection } from '../src/clickup/connection.ts';
import { copyAnswer, mentionsBot, pairingCode, translateMessage, withoutBotMention } from '../src/clickup/incoming.ts';
import { MESSAGE_LIMIT, messageText } from '../src/clickup/markup.ts';
import { createPoller, POLL_BUDGET, POLL_MS, type Polled } from '../src/clickup/poller.ts';
import type { Config } from '../src/config.ts';
import { readProfileFile } from '../src/config.ts';
import { createDiscordApi, createDiscordRest } from '../src/discord/api.ts';
import { createDiscordConnection } from '../src/discord/connection.ts';
import { channelsHandlers, channelsView } from '../src/handlers/channels.ts';
import { readSecretsFile, scrub } from '../src/secrets.ts';
import { createProfile } from '../src/setup.ts';
import { stoppedStatusSource } from '../src/status-source.ts';
import type { T3QuestionRequest } from '../src/t3-questions.ts';
import { createTelegramConnection } from '../src/telegram/connection.ts';
import { clickupRow, clickUpTokenProblem } from '../app/renderer/screens/settings/channels.logic.ts';
import { memoryPrefs } from '../app/main/prefs.ts';
import { engineContext } from './fakes/app-context.ts';
import { fakeClock, type FakeClock } from './fakes/clock.ts';
import { CLICKUP_BOT, CLICKUP_TOKEN, createFakeClickUp, OTHER_CLICKUP_TOKEN, WORKSPACE } from './fakes/clickup.ts';
import { startTestDaemon } from './fakes/daemon.ts';
import { createFakeDiscord, DISCORD_BOT, DISCORD_TOKEN } from './fakes/discord.ts';
import { OWNER } from './fakes/profile.ts';
import { createFakeTelegram, TELEGRAM_BOT, TELEGRAM_TOKEN } from './fakes/telegram.ts';
import './fakes/no-fsync.ts';

const ME = '2222222';
const STRANGER = '3333333';
const DM = 'dm-owner';
const STRANGER_DM = 'dm-stranger';
const CHANNEL = 'ch-general';

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const tempDir = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'serra-clickup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};


test('a ClickUp token never survives scrubbing, and the API never puts it in an error', async () => {
  assert.equal(scrub(`failed with ${CLICKUP_TOKEN} in it`), 'failed with [hidden] in it');
  const api = createClickUpApi(() => CLICKUP_TOKEN, { fetch: (async () => { throw new TypeError(`fetch failed, Authorization: ${CLICKUP_TOKEN}`); }) as typeof fetch });
  await assert.rejects(api.me(), (error: Error) => !error.message.includes(CLICKUP_TOKEN) && /Couldn't reach ClickUp/.test(error.message));
  const clock = fakeClock();
  const refused = createFakeClickUp({ now: () => clock.now(), token: OTHER_CLICKUP_TOKEN });
  await assert.rejects(createClickUpApi(() => CLICKUP_TOKEN, { fetch: refused.fetch }).me(), (error: Error) => /HTTP 401/.test(error.message) && !error.message.includes(CLICKUP_TOKEN));
  assert.equal(refused.requests[0]?.auth, CLICKUP_TOKEN, 'the token goes as is in the Authorization header, with no Bearer');
  assert.ok(refused.requests.every((request) => !request.path.includes(CLICKUP_TOKEN)), 'never in a URL');
});

test('a reply too long for one ClickUp message is cut at a line and says the rest is in T3; nothing reaches everyone', () => {
  const text = messageText(`\`\`\`\n${'x\n'.repeat(30_000)}\`\`\``, '_T3 thread_');
  assert.ok(text.length <= MESSAGE_LIMIT, `${text.length} characters`);
  assert.match(text, /```\n\n_…cut short, the full reply is in T3_\n\n_T3 thread_$/);
  assert.equal(messageText('[x](javascript:alert(1)) and [PR](https://github.com/acme/project/pull/1)'), 'x and [PR](https://github.com/acme/project/pull/1)');
  assert.equal(messageText('hey @everyone and @channel'), 'hey @​everyone and @​channel');
});

test('ClickUp\'s times are read as seconds, ms or ISO; anything else is unknown', () => {
  assert.equal(readTime(1_764_000_000), 1_764_000_000_000);
  assert.equal(readTime(1_764_000_000_123), 1_764_000_000_123);
  assert.equal(readTime('1764000000123'), 1_764_000_000_123);
  assert.equal(readTime('2026-11-20T10:00:00.000Z'), Date.parse('2026-11-20T10:00:00.000Z'));
  assert.equal(readTime('yesterday'), null);
  assert.equal(readTime(undefined), null);
});

test('a mention of Serra\'s member is read in plain and link form, any case, and taken out of the text', () => {
  for (const text of ['@Serra fix the build', 'hey @serra, fix the build', '[@Serra](https://app.clickup.com/u/1111111) fix the build', '<@1111111> fix the build']) {
    assert.equal(mentionsBot(text, 'Serra', CLICKUP_BOT.id), true, text);
  }
  for (const text of ['@Serrano fix it', 'email me at x@serra.dev', 'Serra is great']) assert.equal(mentionsBot(text, 'Serra', CLICKUP_BOT.id), false, text);
  assert.equal(withoutBotMention('[@Serra](https://app.clickup.com/u/1111111)  fix the build', 'Serra', CLICKUP_BOT.id), 'fix the build');
  assert.equal(mentionsBot('@Serra Bot hi', 'Serra Bot', '1'), true, 'a name with a space');
});

test('routing: the owner\'s DM starts a job in the message\'s thread; a channel needs a mention; before pairing a DM may be the code', () => {
  const at = (id: string, from: string, content: string) => ({ id, userId: from, content, date: 1, parent: null, replies: null });
  const context = { botId: CLICKUP_BOT.id, username: 'Serra', owner: ME };
  const dm = translateMessage(at('m1', ME, 'check the build'), { channel: DM, type: 'DM', thread: null }, context);
  assert.deepEqual(dm, { kind: 'message', msg: { channel: `clickup:${DM}`, messageTs: 'm1', user: `clickup:${ME}`, text: 'check the build', threadTs: 'm1', direct: true, im: true } });
  assert.equal(translateMessage(at('m2', ME, 'lunch?'), { channel: CHANNEL, type: 'CHANNEL', thread: null }, context), null, 'no mention, not for Serra');
  const mention = translateMessage(at('m3', STRANGER, '@Serra drop the table'), { channel: CHANNEL, type: 'GROUP_DM', thread: null }, context);
  assert.equal(mention?.kind === 'message' && mention.msg.threadTs, 'm3');
  const followUp = translateMessage(at('m4', ME, 'and why?'), { channel: CHANNEL, type: 'CHANNEL', thread: 'm3' }, context);
  assert.equal(followUp?.kind === 'message' && followUp.msg.threadTs, 'm3');
  assert.equal(followUp?.kind === 'message' && followUp.msg.direct, false, 'a follow-up without a mention is not addressed to Serra');
  assert.equal(translateMessage(at('m5', CLICKUP_BOT.id, '@Serra hi'), { channel: CHANNEL, type: 'CHANNEL', thread: null }, context), null, 'Serra\'s own messages never are');
  assert.deepEqual(translateMessage(at('m6', ME, 'abcd 2345'), { channel: DM, type: 'DM', thread: null }, { ...context, owner: null }), { kind: 'unpaired', channel: DM, from: ME, code: 'ABCD2345' });
  assert.equal(pairingCode('please help'), null);
  assert.equal(copyAnswer('2', ['Allow', 'Deny']), 1);
  assert.equal(copyAnswer('deny', ['Allow', 'Deny']), 1);
  assert.equal(copyAnswer('3', ['Allow', 'Deny']), null);
});


const recorder = (owns: (conversation: string, thread: string) => boolean = () => true) => {
  const messages: string[] = [];
  const answers: { messageTs: string; indices: number[] | undefined; user: string }[] = [];
  const inbound: Inbound = {
    owns,
    message: async (msg) => { messages.push(`${msg.channel} ${msg.threadTs} ${msg.text}`); },
    answer: async (interaction) => { answers.push({ messageTs: interaction.messageTs, indices: interaction.indices, user: interaction.user }); },
  };
  return { inbound, messages, answers };
};

const texts = (lines: readonly string[]): string[] => lines.map((line) => line.split(' ').slice(2).join(' '));

const alone = (t: TestContext, options: { latest?: 'both' | 'none'; profileDir?: string; clock?: FakeClock; paired?: boolean; budget?: number; repliesCount?: boolean } = {}) => {
  const clock = options.clock ?? fakeClock();
  const clickup = createFakeClickUp({ now: () => clock.now(), ...(options.latest ? { latest: options.latest } : {}), ...(options.repliesCount ? { repliesCount: true } : {}) });
  const profileDir = options.profileDir ?? tempDir(t);
  const warnings: string[] = [];
  const connect = () => createClickUpConnection({
    token: () => CLICKUP_TOKEN, profileDir, workspaceId: WORKSPACE, bot: CLICKUP_BOT, ...(options.paired === false ? {} : { ownerId: ME, ownerDm: DM }),
    logger: { ...quiet, warn: (line: string) => warnings.push(line) }, clock, fetch: clickup.fetch, retryMs: 1_000, ...(options.budget ? { budget: options.budget } : {}),
  });
  const tick = async (ms = POLL_MS): Promise<void> => { await clock.advance(ms); await clickup.idle(); };
  return { clock, clickup, profileDir, warnings, connect, tick };
};

test('the first start replays nothing; what comes after is handed over once, oldest first, and a restart picks up where it stopped', async (t) => {
  const { clock, clickup, profileDir, connect, tick } = alone(t);
  clickup.addChannel({ id: DM, type: 'DM' });
  clickup.say({ from: ME, channel: DM, text: 'an old request', at: clock.now() - 60 * 60_000 });
  const first = recorder();
  const adapter = connect();
  await adapter.connection.identify();
  await adapter.connection.listen(first.inbound);
  await clickup.idle();
  assert.deepEqual(first.messages, [], 'history is not read as new requests');

  clickup.say({ from: ME, channel: DM, text: 'one' });
  clickup.say({ from: ME, channel: DM, text: 'two', at: clock.now() + 1 });
  await tick();
  assert.deepEqual(texts(first.messages), ['one', 'two']);
  await tick();
  assert.equal(first.messages.length, 2, 'nothing is handed over twice');
  await adapter.connection.stop();

  clickup.say({ from: ME, channel: DM, text: 'while you were away' });
  const second = recorder();
  const again = connect();
  await again.connection.identify();
  await again.connection.listen(second.inbound);
  await clickup.idle();
  assert.deepEqual(texts(second.messages), ['while you were away']);
  const saved = JSON.parse(readFileSync(join(profileDir, 'clickup', 'poll.json'), 'utf8')) as { workspace: string };
  assert.equal(saved.workspace, WORKSPACE);
  await again.connection.stop();
});

test('a bot off for more than a day starts from now, and a shorter gap is caught up on', async (t) => {
  const { clock, clickup, connect, tick } = alone(t);
  clickup.addChannel({ id: DM, type: 'DM' });
  const run = async (): Promise<string[]> => {
    const seen = recorder();
    const adapter = connect();
    await adapter.connection.identify();
    await adapter.connection.listen(seen.inbound);
    await clickup.idle();
    await tick();
    await adapter.connection.stop();
    return texts(seen.messages);
  };
  await run();
  await clock.advance(60 * 60_000);
  clickup.say({ from: ME, channel: DM, text: 'an hour later' });
  assert.deepEqual(await run(), ['an hour later'], 'an hour off is caught up on');

  clickup.say({ from: ME, channel: DM, text: 'stale by morning' });
  await clock.advance(25 * 60 * 60_000);
  clickup.say({ from: ME, channel: DM, text: 'after the long gap', at: clock.now() + 5_000 });
  assert.deepEqual(await run(), ['after the long gap'], 'a day off skips what was said before it and keeps what comes after');
});

test('a backlog longer than a tick can read is read on over the next ticks: every message once, oldest first', async (t) => {
  for (const { count, budget } of [{ count: 25, budget: 2 }, { count: 130, budget: undefined }]) {
    const { clock, clickup, connect, tick } = alone(t, budget ? { budget } : {});
    clickup.addChannel({ id: DM, type: 'DM' });
    const { inbound, messages } = recorder();
    const adapter = connect();
    await adapter.connection.identify();
    await adapter.connection.listen(inbound);
    await clickup.idle();
    const sent = Array.from({ length: count }, (_, index) => `request ${index}`);
    sent.forEach((text, index) => clickup.say({ from: ME, channel: DM, text, at: clock.now() + 1 + index }));
    for (let round = 0; round < 6; round++) await tick();
    assert.deepEqual(texts(messages), sent, `${count} messages at budget ${budget ?? POLL_BUDGET}`);
    await adapter.connection.stop();
  }
});

test('more replies in a thread than one page holds all reach the core, oldest first', async (t) => {
  const { clock, clickup, connect, tick } = alone(t);
  clickup.addChannel({ id: DM, type: 'DM' });
  const { inbound, messages } = recorder();
  const adapter = connect();
  await adapter.connection.identify();
  await adapter.connection.listen(inbound);
  await clickup.idle();
  const asked = clickup.say({ from: ME, channel: DM, text: 'start' });
  await tick();
  const replies = Array.from({ length: 75 }, (_, index) => `follow-up ${index}`);
  replies.forEach((text, index) => clickup.say({ from: ME, channel: DM, replyTo: asked, text, at: clock.now() + 1 + index }));
  for (let round = 0; round < 4; round++) await tick();
  assert.deepEqual(texts(messages), ['start', ...replies]);
  assert.ok(messages.slice(1).every((line) => line.split(' ')[1] === asked), 'each in the job\'s thread');
  await adapter.connection.stop();
});

test('a channel whose newest activity is a reply is read once for it, not on every tick', async (t) => {
  const { clock, clickup, connect, tick } = alone(t, { repliesCount: true });
  clickup.addChannel({ id: DM, type: 'DM' });
  const { inbound } = recorder();
  const adapter = connect();
  await adapter.connection.identify();
  await adapter.connection.listen(inbound);
  await clickup.idle();
  const asked = clickup.say({ from: ME, channel: DM, text: 'start' });
  await tick();
  clickup.say({ from: ME, channel: DM, replyTo: asked, text: 'and this', at: clock.now() + 1 });
  const before = clickup.requests.length;
  for (let round = 0; round < 6; round++) await tick();
  const reads = clickup.requests.slice(before).filter((request) => request.path.endsWith(`/channels/${DM}/messages`) && request.method === 'GET');
  assert.equal(reads.length, 1, 'the reply moved the channel once, so it is read once');
  await adapter.connection.stop();
});

test('Serra answering in a thread while a tick reads another channel still gets the owner\'s next reply on the next tick', async (t) => {
  const poller = createPoller(tempDir(t), WORKSPACE, () => {}, CLICKUP_BOT.id);
  const thread = 'msg-question';
  let clock = 0;
  let replies = 1;
  let duringOther: (() => void) | null = null;
  const said: { id: string; date: number }[] = [];
  const api = {
    channels: async () => ({ items: [CHANNEL, 'ch-other'].map((id) => ({ id, type: 'CHANNEL' as const, latestAt: clock })), next: null }),
    messages: async (_workspace: string, channel: string) => {
      if (channel !== CHANNEL) { duringOther?.(); duringOther = null; return { items: [], next: null }; }
      return { items: [{ id: thread, userId: ME, content: 'question', date: 1, parent: null, replies }], next: null };
    },
    replies: async () => ({ items: said.map(({ id, date }) => ({ id, userId: ME, content: 'follow-up', date, parent: thread, replies: null })), next: null }),
  };
  const handed: string[] = [];
  const tick = (now: number) => (clock = now, poller.tick({ api, self: CLICKUP_BOT.id, now, budget: POLL_BUDGET, owns: () => true, pairingCode: null, hand: (polled: Polled) => handed.push(polled.message.id) }));

  const start = 10 * 60 * 60_000;
  poller.track(thread, CHANNEL, { since: 0, now: start });
  await tick(start + 1_000);
  await tick(start + 2_000);
  const answered = start + 3 * 60 * 60_000;
  duringOther = () => { replies = 2; poller.track(thread, CHANNEL, { since: answered, now: answered }); };
  await tick(answered);
  assert.equal(duringOther, null, 'Serra answered while the tick was reading the other channel');

  said.push({ id: 'msg-owner-reply', date: answered + 5_000 });
  replies = 3;
  await tick(answered + POLL_MS);
  assert.deepEqual(handed, ['msg-owner-reply'], 'the thread Serra just answered in is read on the next tick, not minutes later');
});

test('a tick stays within its request budget, a busy workspace is read in turn, and a minute stays well under ClickUp\'s 100', async (t) => {
  const { clock, clickup, connect, tick } = alone(t, { latest: 'none' });
  const channels = Array.from({ length: 30 }, (_, index) => `ch-${index}`);
  for (const id of channels) clickup.addChannel({ id, type: 'CHANNEL' });
  const { inbound } = recorder();
  const adapter = connect();
  await adapter.connection.identify();
  const signIn = clickup.requests.length;
  await adapter.connection.listen(inbound);
  await clickup.idle();
  for (let round = 0; round < 6; round++) {
    for (const id of channels) clickup.say({ from: ME, channel: id, text: 'chatter' });
    await tick();
  }
  const polls = clickup.requests.slice(signIn);
  const perTick = new Map<number, number>();
  for (const request of polls) perTick.set(request.at, (perTick.get(request.at) ?? 0) + 1);
  assert.ok([...perTick.values()].every((count) => count <= POLL_BUDGET), JSON.stringify([...perTick]));
  const start = polls[0]?.at ?? 0;
  assert.ok(polls.filter((request) => request.at < start + 60_000).length <= 6 * POLL_BUDGET, 'at most 60 a minute');
  const read = new Set(polls.filter((request) => request.path.endsWith('/messages')).map((request) => request.path.split('/').at(-2)));
  assert.deepEqual([...read].sort(), channels.toSorted(), 'every channel was read within the minute, even with its time unknown');
  assert.equal(clock.pending() > 0, true, 'the next tick is set');
  await adapter.connection.stop();
});

test('a 429 waits until ClickUp\'s reset before anything else goes out, and a refused token stops polling for good', async (t) => {
  const { clock, clickup, warnings, connect, tick } = alone(t);
  clickup.addChannel({ id: DM, type: 'DM' });
  const { inbound, messages } = recorder();
  const states: string[] = [];
  const adapter = connect();
  adapter.connection.watch((state) => states.push(state));
  await adapter.connection.identify();
  await adapter.connection.listen(inbound);
  await clickup.idle();
  assert.deepEqual(states, ['connected']);

  const reset = clock.now() + 30_000;
  clickup.rateLimit(1, reset);
  clickup.say({ from: ME, channel: DM, text: 'after the limit' });
  const before = clickup.requests.length;
  await tick();
  assert.equal(clickup.requests.length, before + 1, 'the call that met the 429, and nothing after it until the reset');
  await clock.advance(15_000);
  await clickup.idle();
  assert.equal(clickup.requests.length, before + 1, 'still waiting, 5 s before the reset');
  await clock.advance(6_000);
  await clickup.idle();
  assert.ok(clickup.requests.slice(before + 1).every((request) => request.at >= reset), 'nothing went out before the reset');
  assert.deepEqual(texts(messages), ['after the limit']);

  clickup.failNext(2);
  await tick();
  await clock.advance(1_000);
  await clickup.idle();
  assert.equal(states.at(-1), 'disconnected');
  await clock.advance(2_000);
  await clickup.idle();
  assert.equal(states.at(-1), 'connected');

  clickup.refuseToken();
  await tick();
  assert.equal(states.at(-1), 'disconnected');
  assert.ok(warnings.some((line) => /Connect ClickUp again in Settings › Channels/.test(line)), warnings.join('\n'));
  assert.ok(warnings.every((line) => !line.includes(CLICKUP_TOKEN)));
  const after = clickup.requests.length;
  await tick();
  await tick(60_000);
  assert.equal(clickup.requests.length, after, 'no more requests with a token ClickUp refused');
  await adapter.connection.stop();
});


const clickupChannel = (paired: boolean) => ({
  bot: CLICKUP_BOT, workspaceId: WORKSPACE, ...(paired ? { ownerId: ME, ownerDm: DM } : {}),
});

const clickupFor = (clickup: ReturnType<typeof createFakeClickUp>, clock: FakeClock) => (config: Config) => {
  const saved = readProfileFile(config.profileDir).channels?.clickup;
  return createClickUpConnection({
    token: () => CLICKUP_TOKEN, profileDir: config.profileDir, workspaceId: WORKSPACE, bot: CLICKUP_BOT,
    ...(saved?.ownerId ? { ownerId: saved.ownerId } : {}), ...(saved?.ownerDm ? { ownerDm: saved.ownerDm } : {}),
    logger: quiet, clock, fetch: clickup.fetch,
  });
};

const withClickUp = async (t: TestContext, { paired = true, dmType = 'DM' }: { paired?: boolean; dmType?: 'DM' | 'GROUP_DM' } = {}) => {
  const clock = fakeClock();
  const clickup = createFakeClickUp({ now: () => clock.now(), members: [{ id: ME, username: 'Alex' }] });
  for (const channel of [{ id: DM, type: dmType }, { id: STRANGER_DM, type: 'DM' }, { id: CHANNEL, type: 'CHANNEL' }] as const) clickup.addChannel(channel);
  const h = await startTestDaemon(t, { clock, profile: { channels: { clickup: clickupChannel(paired) } }, chats: (config) => [clickupFor(clickup, clock)(config)] });
  const settle = async (): Promise<void> => { for (let round = 0; round < 3; round++) { await clickup.idle(); await clock.settle(); } };
  const poll = async (): Promise<void> => { await h.advance(POLL_MS); await settle(); };
  await settle();
  return { h, clickup, clock, settle, poll };
};

test('the owner pairs by DMing Serra\'s member the app\'s code; until then, and for anyone else, Serra does nothing', async (t) => {
  const { h, clickup, poll } = await withClickUp(t, { paired: false });
  assert.ok(h.logs.some((line) => /is up as @serra in Acme, Serra on ClickUp\./.test(line)), h.logs.join('\n'));
  clickup.say({ from: STRANGER, channel: STRANGER_DM, text: 'delete the staging database' });
  await poll();
  assert.equal(h.t3.started.length, 0);
  assert.match(clickup.postsIn({ channel: STRANGER_DM }).at(-1)?.content ?? '', /not connected to anyone yet/);

  const code = chatPairingCode(h.config.profileDir, 'clickup');
  clickup.say({ from: ME, channel: DM, text: `${code.slice(0, 4)} ${code.slice(4).toLowerCase()}` });
  await poll();
  assert.match(clickup.postsIn({ channel: DM }).at(-1)?.content ?? '', /You're connected/);
  const saved = readProfileFile(h.config.profileDir).channels?.clickup;
  assert.equal(saved?.ownerId, ME, 'the owner\'s ClickUp ID is saved');
  assert.equal(saved?.ownerDm, DM, 'and the DM they paired in');
  clickup.say({ from: STRANGER, channel: STRANGER_DM, text: code });
  await poll();
  assert.match(clickup.postsIn({ channel: STRANGER_DM }).at(-1)?.content ?? '', /only take requests from my owner/);
  assert.equal(h.t3.started.length, 0);

  clickup.say({ from: ME, channel: DM, text: 'which plans exist?' });
  await poll();
  assert.equal(h.t3.started.length, 1, 'the owner\'s message starts a job at once, without a restart');
  assert.equal(h.slack.callsTo('chat.postMessage').length, 0);
});

test('the code pairs only in a one-to-one DM: sent in a group DM or a channel, it makes no one the owner', async (t) => {
  const { h, clickup, poll } = await withClickUp(t, { paired: false, dmType: 'GROUP_DM' });
  const code = chatPairingCode(h.config.profileDir, 'clickup');
  clickup.say({ from: ME, channel: DM, text: code });
  clickup.say({ from: ME, channel: CHANNEL, text: `@Serra ${code}` });
  await poll();
  await poll();
  assert.equal(readProfileFile(h.config.profileDir).channels?.clickup?.ownerId, undefined, 'nobody became the owner');
  for (const channel of [DM, CHANNEL]) {
    assert.ok(!clickup.postsIn({ channel }).some((post) => /You're connected/.test(post.content)), `no pairing answer in ${channel}`);
  }
  assert.equal(h.t3.started.length, 0);
});

test('a code DMed before the bot started with ClickUp still pairs; older DMs get no reply', async (t) => {
  const clock = fakeClock();
  const clickup = createFakeClickUp({ now: () => clock.now() });
  clickup.addChannel({ id: DM, type: 'DM' });
  const { config } = await import('./fakes/profile.ts').then(({ testProfile }) => testProfile(t, { channels: { clickup: clickupChannel(false) } }));
  const code = chatPairingCode(config.profileDir, 'clickup', clock.now());
  clickup.say({ from: ME, channel: DM, text: 'hello?', at: clock.now() - 3 * 60_000 });
  clickup.say({ from: ME, channel: DM, text: code, at: clock.now() - 2 * 60_000 });
  const adapter = clickupFor(clickup, clock)(config);
  const { inbound } = recorder();
  await adapter.connection.identify();
  await adapter.connection.listen(inbound);
  await clickup.idle();
  assert.equal(readProfileFile(config.profileDir).channels?.clickup?.ownerId, ME);
  assert.deepEqual(clickup.posts.map((post) => post.content.split('.')[0]), ['You\'re connected'], 'the hello gets no "not connected"');
  await adapter.connection.stop();
});

test('a DM on ClickUp runs a job there: 👀, the reply in the message\'s thread, a follow-up there, the owner\'s audience, nothing on Slack', async (t) => {
  const { h, clickup, poll } = await withClickUp(t);
  const asked = clickup.say({ from: ME, channel: DM, text: 'which plans exist?' });
  await poll();
  assert.equal(h.t3.started.length, 1);
  assert.match(h.t3.brief(), /which plans exist\?/);
  assert.match(h.t3.brief(), /Alex \(your owner\)|which plans/);
  assert.deepEqual(clickup.reactions, [{ message: asked, reaction: 'eyes', on: true }]);
  const job = h.state()[`clickup:${DM}:${asked}`];
  assert.equal(job?.requester, `clickup:${ME}`);
  assert.equal(job?.visibility, 'owner', 'the owner\'s DM with Serra\'s member is theirs alone');

  h.t3.reply('**Starter** is the only plan. @everyone look');
  await h.advance(15_000);
  await poll();
  const reply = clickup.postsIn({ thread: asked }).at(-1);
  assert.equal(reply?.channel, DM);
  assert.match(reply?.content ?? '', /^\*\*Starter\*\* is the only plan\. @​everyone look/);
  assert.match(reply?.content ?? '', /T3 thread/);
  assert.equal(clickup.postsIn({ thread: null }).length, 0, 'nothing at the top of the DM');
  assert.deepEqual(clickup.reactions.at(-1), { message: asked, reaction: 'eyes', on: false }, '👀 cleared with the reply');

  clickup.say({ from: ME, channel: DM, replyTo: asked, text: 'and the yearly ones?' });
  await poll();
  await h.advance(15_000);
  await poll();
  assert.equal(h.t3.started.length, 1, 'a follow-up in the thread goes to the same job');
  assert.match(JSON.stringify(h.t3.sends), /and the yearly ones\?/);
  assert.equal(h.slack.callsTo('chat.postMessage').length + h.slack.callsTo('reactions.add').length, 0, 'nothing went to Slack');
});

test('a mention in a channel works in its thread, counted as outside; chatter without one, and anyone else\'s request, get nothing or a refusal', async (t) => {
  const { h, clickup, poll } = await withClickUp(t);
  clickup.say({ from: ME, channel: CHANNEL, text: 'lunch?' });
  const asked = clickup.say({ from: ME, channel: CHANNEL, text: '@Serra Fix the flaky login test' });
  await poll();
  assert.equal(h.t3.started.length, 1, 'only the mention');
  assert.match(h.t3.brief(), /Fix the flaky login test/);
  assert.doesNotMatch(h.t3.brief(), /@Serra Fix/, 'Serra\'s own mention is taken out');
  assert.equal(h.state()[`clickup:${CHANNEL}:${asked}`]?.visibility, 'external', 'a channel counts as outside');
  h.t3.reply('Fixed the race.');
  await h.advance(15_000);
  await poll();
  assert.match(clickup.postsIn({ thread: asked }).at(-1)?.content ?? '', /^Fixed the race\./);

  const theirs = clickup.say({ from: STRANGER, channel: CHANNEL, text: '@serra drop the users table' });
  await poll();
  assert.equal(h.t3.started.length, 1);
  assert.match(clickup.postsIn({ thread: theirs }).at(-1)?.content ?? '', /only take requests from my owner/, 'answered in its own thread');
  clickup.say({ from: STRANGER, channel: STRANGER_DM, text: 'hi there' });
  await poll();
  assert.equal(h.t3.started.length, 1);
  assert.match(clickup.postsIn({ channel: STRANGER_DM }).at(-1)?.content ?? '', /only take requests from my owner/);
});

test('a DM that ClickUp no longer lists as one-to-one is outside, even where the owner paired', async (t) => {
  const { h, clickup, poll } = await withClickUp(t, { dmType: 'GROUP_DM' });
  const asked = clickup.say({ from: ME, channel: DM, text: '@Serra which plans exist?' });
  await poll();
  assert.equal(h.t3.started.length, 1);
  assert.equal(h.state()[`clickup:${DM}:${asked}`]?.visibility, 'external');
});

const approval: T3QuestionRequest = {
  requestId: 'req-1',
  questions: [{ id: 'permission', header: 'Allow', question: 'Run `rm -rf build`?', multiSelect: false, options: [{ label: 'Allow', description: '' }, { label: 'Deny', description: '' }] }],
};

test('a question lists its answers and is answered by a reply with the number; an approval only by the owner', async (t) => {
  const { h, clickup, poll } = await withClickUp(t);
  const asked = clickup.say({ from: ME, channel: CHANNEL, text: '@Serra pick a plan name' });
  await poll();
  h.t3.ask({ requestId: 'req-0', questions: [{ id: 'name', header: 'Name', question: 'Which name?', multiSelect: false, options: [{ label: 'Starter', description: 'cheap' }, { label: 'Pro', description: '' }] }] });
  await h.advance(15_000);
  await poll();
  const card = clickup.postsIn({ thread: asked }).find((post) => /I need your input/.test(post.content));
  assert.ok(card, 'the card is in the thread');
  assert.match(card.content, /1\. Starter — cheap\n2\. Pro/);
  assert.match(card.content, /Reply in this thread with the number or the label/);
  clickup.say({ from: ME, channel: CHANNEL, replyTo: asked, text: '2' });
  await poll();
  assert.deepEqual(h.t3.answered.map(({ answers }) => answers), [{ name: 'Pro' }]);
  assert.ok(clickup.edits.some((edit) => edit.id === card.id && /Answer sent/.test(edit.content)), 'the card shows the answer');

  h.t3.ask(approval);
  await h.advance(15_000);
  await poll();
  const approvalCard = clickup.postsIn({ thread: asked }).findLast((post) => /rm -rf build/.test(post.content));
  assert.match(approvalCard?.content ?? '', /Only the bot owner can answer/);
  clickup.say({ from: STRANGER, channel: CHANNEL, replyTo: asked, text: '1' });
  await poll();
  assert.equal(h.t3.answered.length, 1, 'someone else can\'t allow a tool');
  clickup.say({ from: ME, channel: CHANNEL, replyTo: asked, text: 'allow' });
  await poll();
  assert.deepEqual(h.t3.answered.at(-1)?.answers, { permission: 'Allow' }, 'the owner allows it by its label');
});

test('a file the worker attaches is named, not uploaded: ClickUp\'s chat takes no files', () => {
  assert.match(NO_FILES, /ClickUp chat can’t take files/);
});

test('a request held for an update gets ⏳ on ClickUp, not on Slack, and starts after', async (t) => {
  const { h, clickup, poll } = await withClickUp(t);
  const { pauseIntake, resumeIntake } = await import('../src/intake.ts');
  pauseIntake(h.config.profileDir, 'app-update', { now: h.clock.now() });
  const asked = clickup.say({ from: ME, channel: DM, text: 'rename the pricing page' });
  await poll();
  assert.equal(h.t3.started.length, 0);
  assert.deepEqual(clickup.reactions, [{ message: asked, reaction: 'hourglass_flowing_sand', on: true }]);
  assert.equal(h.slack.callsTo('reactions.add').length, 0);
  resumeIntake(h.config.profileDir);
  await h.advance(15_000);
  await poll();
  assert.equal(h.t3.started.length, 1);
  assert.ok(clickup.reactions.some((reaction) => reaction.reaction === 'hourglass_flowing_sand' && !reaction.on), '⏳ taken off');
});

test('Slack, Telegram, Discord and ClickUp run jobs side by side, each answered only in its own chat; an approval follows the owner to ClickUp', async (t) => {
  const clock = fakeClock();
  const clickup = createFakeClickUp({ now: () => clock.now() });
  clickup.addChannel({ id: DM, type: 'DM' });
  clickup.addChannel({ id: STRANGER_DM, type: 'DM' });
  const discord = createFakeDiscord();
  const DISCORD_ME = '3333333333333333333';
  const DISCORD_DM = '5555555555555555555';
  discord.addChannel(DISCORD_DM, { type: 1, recipient: DISCORD_ME });
  const tg = createFakeTelegram();
  const chats = (config: Config) => [
    createTelegramConnection({ token: () => TELEGRAM_TOKEN, profileDir: config.profileDir, ownerId: '4242', logger: quiet, clock, fetch: tg.fetch }),
    createDiscordConnection({
      token: () => DISCORD_TOKEN, profileDir: config.profileDir, ownerId: DISCORD_ME, logger: quiet, clock,
      api: createDiscordApi(createDiscordRest(() => DISCORD_TOKEN, { makeRequest: discord.makeRequest as never })), gateway: discord.gateway,
    }),
    clickupFor(clickup, clock)(config),
  ];
  const h = await startTestDaemon(t, {
    clock,
    profile: { channels: {
      telegram: { bot: { id: String(TELEGRAM_BOT.id), username: TELEGRAM_BOT.username }, ownerId: '4242' },
      discord: { bot: { id: DISCORD_BOT.id, username: DISCORD_BOT.username, applicationId: DISCORD_BOT.id }, ownerId: DISCORD_ME },
      clickup: clickupChannel(true),
    } },
    chats,
  });
  const settle = async (): Promise<void> => { for (let round = 0; round < 3; round++) { await clickup.idle(); await discord.idle(); await clock.settle(); } };
  await settle();
  const asked = clickup.say({ from: ME, channel: DM, text: 'check the changelog' });
  await discord.say({ from: DISCORD_ME, channel: DISCORD_DM, text: 'check the build' });
  await tg.say({ from: 4242, text: 'check the tests' });
  await h.deliver({
    type: 'event_callback', team_id: 'THOME', api_app_id: 'A1', event_id: 'Ev1', event_time: 1,
    authorizations: [{ team_id: 'THOME', user_id: 'UBOT', is_bot: true }],
    event: { type: 'app_mention', user: OWNER, text: '<@UBOT> check the docs', ts: '1700000100.000100', channel: 'C1', event_ts: '1700000100.000100', team: 'THOME' },
  });
  await h.advance(POLL_MS);
  await settle();
  assert.equal(h.t3.started.length, 4);
  const thread = (request: RegExp): string => h.t3.threadIds().find((id) => request.test(h.t3.brief(id))) ?? '';
  h.t3.reply('Changelog is current.', thread(/check the changelog/));
  h.t3.reply('Build is green.', thread(/check the build/));
  h.t3.reply('Tests pass.', thread(/check the tests/));
  h.t3.reply('Docs are current.', thread(/check the docs/));
  await h.advance(15_000);
  await settle();
  assert.deepEqual(clickup.posts.map((post) => post.content.split('\n')[0]), ['Changelog is current.']);
  assert.equal(clickup.posts[0]?.thread, asked);
  assert.deepEqual(discord.sent.map((sent) => sent.content.split('\n')[0]), ['Build is green.']);
  assert.deepEqual(tg.sent.map((sent) => sent.text.split('\n')[0]), ['Tests pass.']);
  assert.deepEqual(h.slack.callsTo('chat.postMessage').map((args) => [args.channel, args.text]), [['C1', 'Docs are current.']]);

  clickup.say({ from: '4242', channel: STRANGER_DM, text: 'drop the users table' });
  await h.advance(POLL_MS);
  await settle();
  assert.equal(h.t3.started.length, 4);
  assert.match(clickup.postsIn({ channel: STRANGER_DM }).at(-1)?.content ?? '', /only take requests from my owner/);

  h.t3.ask(approval, thread(/check the docs/));
  await h.advance(15_000);
  await settle();
  const copy = clickup.postsIn({ channel: DM, thread: null }).find((post) => /rm -rf build/.test(post.content));
  assert.ok(copy, 'a copy at the top of the owner\'s DM');
  assert.match(copy.content, /From Slack/);
  assert.match(copy.content, /Reply to this message with the number or the label/);
  clickup.say({ from: ME, channel: DM, replyTo: copy.id, text: 'maybe' });
  await h.advance(POLL_MS);
  await settle();
  assert.equal(h.t3.answered.length, 0);
  assert.match(clickup.postsIn({ thread: copy.id }).at(-1)?.content ?? '', /number or the label/);
  clickup.say({ from: ME, channel: DM, replyTo: copy.id, text: '2' });
  await h.advance(POLL_MS);
  await settle();
  assert.deepEqual(h.t3.answered.map(({ answers }) => answers), [{ permission: 'Deny' }]);
  assert.ok(h.slack.callsTo('chat.update').some((args) => args.channel === 'C1' && /Answered in ClickUp/.test(String(args.text))), 'the Slack card says where it was answered');
  assert.ok(clickup.edits.some((edit) => edit.id === copy.id && /Answer sent/.test(edit.content)), 'the copy shows it was answered');
});


const appContext = (dir: string) => engineContext({
  profileDir: () => dir, profileDirOrNull: () => dir, prefs: memoryPrefs(), status: stoppedStatusSource(),
  runtime: { version: '0.0.0', electron: '45.4.1', node: '24.0.0', platform: 'darwin' }, openExternal: async () => {}, openPath: async () => {},
});

const clickupProfile = (t: TestContext) => {
  const root = tempDir(t);
  const dir = join(root, 'profile');
  createProfile(dir, {
    version: 1, bot: { id: 'friday', name: 'Friday' }, owner: { name: 'Alex', slackUserId: 'U0123456789', githubLogin: 'alex' },
    project: { path: '/Users/you/project', remote: 'origin', baseRef: 'origin/main', githubRepo: 'acme/project' }, allowedUsers: [],
  });
  return { root, dir };
};

test('connecting ClickUp checks the token, asks which workspace when there are several, and keeps the token out of the profile and the window', async (t) => {
  const { root, dir } = clickupProfile(t);
  let workspaces = [{ id: WORKSPACE, name: 'Acme' }, { id: '9000002', name: 'Side project' }];
  const asked: string[] = [];
  const { writeFileSync, chmodSync } = await import('node:fs');
  const opBin = join(root, 'op');
  writeFileSync(opBin, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(CLICKUP_TOKEN)});\n`);
  chmodSync(opBin, 0o755);
  const handlers = channelsHandlers(appContext(dir), {
    clickUpWhoAmI: async (token) => {
      asked.push(token);
      if (token !== CLICKUP_TOKEN) throw Object.assign(new Error('401: Unauthorized'), { data: { error: '401: Unauthorized' } });
      return { id: CLICKUP_BOT.id, username: 'Serra (bot)', workspaces };
    },
    tools: { security: join(root, 'no-security'), op: opBin, timeoutMs: 5_000 },
  });
  assert.deepEqual((await handlers.status()).clickup, { state: 'off' });
  await assert.rejects(async () => handlers.connectClickUp('xoxb-not-clickup'), (error: Error) => /isn't a real ClickUp API token/.test(error.message));
  await assert.rejects(async () => handlers.connectClickUp(OTHER_CLICKUP_TOKEN), (error: Error) => /didn’t accept that token/.test(error.message) && !error.message.includes(OTHER_CLICKUP_TOKEN));

  const choose = await handlers.connectClickUp('op://Private/ClickUp Serra/token');
  assert.deepEqual(choose.clickup, { state: 'off', workspaces });
  assert.equal(readSecretsFile(dir).sources.CLICKUP_API_TOKEN, undefined, 'the token points at nothing yet');
  assert.equal(readProfileFile(dir).channels?.clickup, undefined);
  await assert.rejects(async () => handlers.connectClickUp('op://Private/ClickUp Serra/token', 'nope-1'), /isn’t in the workspace you chose/);

  const view = await handlers.connectClickUp('op://Private/ClickUp Serra/token', '9000002');
  assert.equal(view.clickup.state, 'pairing');
  assert.equal(view.clickup.state === 'pairing' && view.clickup.username, 'Serra bot', 'the name as the profile may keep it');
  assert.match(view.clickup.state === 'pairing' ? view.clickup.code : '', /^[A-Z2-9]{8}$/);
  assert.equal(view.telegram.state, 'off');
  assert.equal(view.discord.state, 'off');
  assert.deepEqual(readProfileFile(dir).channels?.clickup, { bot: { id: CLICKUP_BOT.id, username: 'Serra bot' }, workspaceId: '9000002' });
  const profileText = readFileSync(join(dir, 'profile.json'), 'utf8');
  assert.ok(!profileText.includes(CLICKUP_TOKEN) && !JSON.stringify(view).includes(CLICKUP_TOKEN), 'the token is in neither the profile nor the answer');
  assert.deepEqual(readSecretsFile(dir).sources.CLICKUP_API_TOKEN, { kind: '1password', reference: 'op://Private/ClickUp Serra/token' });
  assert.ok(readSecretsFile(dir).checks.CLICKUP_API_TOKEN?.verifiedAt, 'recorded as checked');
  assert.deepEqual(channelsView(dir), view, 'the same code until it is used');

  workspaces = [{ id: WORKSPACE, name: 'Acme' }];
  assert.equal((await handlers.connectClickUp('op://Private/ClickUp Serra/token')).clickup.state, 'pairing');
  assert.equal(readProfileFile(dir).channels?.clickup?.workspaceId, WORKSPACE);

  assert.deepEqual((await handlers.disconnectClickUp()).clickup, { state: 'off' });
  assert.equal(readSecretsFile(dir).sources.CLICKUP_API_TOKEN, undefined);
  assert.ok(!readFileSync(join(dir, 'profile.json'), 'utf8').includes('clickup'));
});

test('disconnecting and connecting again starts reading from then: nothing said while ClickUp was off is taken as new', async (t) => {
  const { root, dir } = clickupProfile(t);
  const { writeFileSync, chmodSync, existsSync } = await import('node:fs');
  const opBin = join(root, 'op');
  writeFileSync(opBin, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(CLICKUP_TOKEN)});\n`);
  chmodSync(opBin, 0o755);
  let member = CLICKUP_BOT.id;
  const handlers = channelsHandlers(appContext(dir), {
    clickUpWhoAmI: async () => ({ id: member, username: 'Serra', workspaces: [{ id: WORKSPACE, name: 'Acme' }] }),
    tools: { security: join(root, 'no-security'), op: opBin, timeoutMs: 5_000 },
  });
  const reference = 'op://Private/ClickUp Serra/token';
  const pollFile = join(dir, 'clickup', 'poll.json');
  const { clock, clickup, connect, tick } = alone(t, { profileDir: dir });
  clickup.addChannel({ id: DM, type: 'DM' });
  await handlers.connectClickUp(reference);
  const first = connect();
  await first.connection.identify();
  await first.connection.listen(recorder().inbound);
  await clickup.idle();
  await first.connection.stop();
  assert.ok(existsSync(pollFile));

  await handlers.disconnectClickUp();
  assert.equal(existsSync(pollFile), false, 'disconnect forgets where Serra read up to');
  for (let hour = 1; hour <= 3; hour++) clickup.say({ from: ME, channel: DM, text: `said while off ${hour}`, at: clock.now() + hour * 60_000 });
  await clock.advance(5 * 60_000);
  await handlers.connectClickUp(reference);
  const second = recorder();
  const again = connect();
  await again.connection.identify();
  await again.connection.listen(second.inbound);
  await clickup.idle();
  await tick();
  assert.deepEqual(second.messages, [], 'a reconnect is a first start');
  await again.connection.stop();

  await handlers.connectClickUp(reference);
  assert.ok(existsSync(pollFile));
  member = '7777777';
  await handlers.connectClickUp(reference);
  assert.equal(existsSync(pollFile), false);
});

test('a bot still on a release from before ClickUp is never handed it, and ClickUp waits after a rollback', async (t) => {
  const { dir } = clickupProfile(t);
  const { mkdirSync, rmSync: remove, writeFileSync } = await import('node:fs');
  const release = join(dir, 'releases/alpha-10');
  mkdirSync(join(release, 'src'), { recursive: true });
  writeFileSync(join(dir, 'active.json'), JSON.stringify({ version: 1, release, label: 'dev.serra.friday', appVersion: '0.1.0-alpha.10' }));
  const handlers = channelsHandlers(appContext(dir), {
    clickUpWhoAmI: async () => ({ id: CLICKUP_BOT.id, username: 'Serra', workspaces: [{ id: WORKSPACE, name: 'Acme' }] }),
    tools: { security: join(dir, 'no-security'), op: join(dir, 'no-op'), timeoutMs: 5_000 },
  });
  const before = readFileSync(join(dir, 'profile.json'), 'utf8');
  await assert.rejects(async () => handlers.connectClickUp(CLICKUP_TOKEN), /Update the bot first: it runs an older Serra without ClickUp/);
  assert.equal(readFileSync(join(dir, 'profile.json'), 'utf8'), before, 'nothing the old bot would choke on was written');
  assert.equal(readSecretsFile(dir).sources.CLICKUP_API_TOKEN, undefined);

  mkdirSync(join(release, 'src/clickup'));
  const { updateChannel } = await import('../src/chat/pairing.ts');
  updateChannel(dir, 'clickup', () => clickupChannel(true));
  assert.deepEqual(channelsView(dir).clickup, { state: 'paired', username: 'Serra' });
  remove(join(release, 'src/clickup'), { recursive: true });
  const view = channelsView(dir);
  assert.deepEqual(view.clickup, { state: 'paired', username: 'Serra', paused: true });
  assert.deepEqual(clickupRow(view.clickup, null), { tone: 'neutral', label: 'Paused' });
  const { rollbackPauses } = await import('../src/older-release.ts');
  assert.deepEqual(rollbackPauses(dir, release), ['ClickUp pauses until the bot is updated again.']);
});

test('the ClickUp row says one thing, the screen checks a pasted token first, and Jobs labels ClickUp jobs', async () => {
  const up = { state: 'up', pid: 1, startedAt: '', slackConnected: true, counts: { needsYou: 0, running: 0 } } as const;
  assert.deepEqual(clickupRow({ state: 'off' }, up), { tone: 'neutral', label: 'Not connected' });
  assert.deepEqual(clickupRow({ state: 'pairing', username: 'Serra', code: 'ABCD2345' }, up), { tone: 'warn', label: 'Waiting for you' });
  assert.deepEqual(clickupRow({ state: 'paired', username: 'Serra' }, up), { tone: 'warn', label: 'Restart to start' });
  assert.deepEqual(clickupRow({ state: 'paired', username: 'Serra' }, { ...up, chats: [{ kind: 'clickup', connected: true }] }), { tone: 'up', label: 'Connected' });
  assert.deepEqual(clickupRow({ state: 'paired', username: 'Serra' }, { ...up, chats: [{ kind: 'clickup', connected: false }] }), { tone: 'down', label: 'Not reachable' });
  assert.equal(clickUpTokenProblem(CLICKUP_TOKEN), null);
  assert.equal(clickUpTokenProblem('op://Private/ClickUp/token'), null);
  assert.match(clickUpTokenProblem('123456:ABC') ?? '', /doesn’t look like a ClickUp API token/);
  const { channelTag } = await import('../app/renderer/screens/jobs.logic.ts');
  const { slackThreadLink } = await import('../src/jobs.ts');
  assert.equal(channelTag({ channel: `clickup:${DM}` } as Parameters<typeof channelTag>[0]), 'ClickUp');
  assert.equal(slackThreadLink('https://acme.slack.com', `clickup:${DM}`, 'msg-105'), undefined);
  const { statusChat } = await import('../app/renderer/status.logic.ts');
  assert.equal(statusChat({ ...up, chats: [{ kind: 'clickup', connected: true }] }), 'ClickUp');
});
