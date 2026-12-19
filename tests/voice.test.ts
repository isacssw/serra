// The voice bubble (app/main/voice): what it says out loud, how it ties replies to what was said, and a turn through
// the coordinator with a fake speech helper and a fake engine, as the pill sees it.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { VoiceView } from '../src/api.ts';
import type { RunChat } from '../src/agent/runs-view.ts';
import type { HelperCommand, HelperEvent } from '../app/main/voice/helper.ts';
import { createVoiceSession, type VoiceEngine } from '../app/main/voice/session.ts';
import { safeForSpeech, spokenLead } from '../app/main/voice/speech.logic.ts';
import { chatBackend, jobName, lines, parseUtterance, targetsFrom } from '../app/main/voice/voice.logic.ts';
import { baselineOf, newWatch, observe, type Line, type Watch } from '../app/main/voice/watch.logic.ts';
import { captionPieces, elapsed, hasResponse, hotkeyLabel, moodOf, pickerMove, PILL_GLASS, PILL_INK, PILL_RAISE, statusLine } from '../app/renderer/voice/pill.logic.ts';
import { AUTOMATIC, heldKeycaps, keycaps, needsBetterVoice, readShortcut, voiceRows } from '../app/renderer/screens/settings/voice-settings.logic.ts';
import { readPrefs } from '../app/main/prefs.ts';

// --- What is spoken -------------------------------------------------------------------------------------------------

test('a reply is spoken as its opening prose, never its code, paths or links', () => {
  const reply = [
    'Fixed the **expired session** bug. The login now refreshes the token before it runs out.',
    '',
    '## What changed',
    '- `src/auth/session.ts` checks expiry',
    '',
    '```ts',
    'const ok = true;',
    '```',
  ].join('\n');
  assert.equal(spokenLead(reply), 'Fixed the expired session bug. The login now refreshes the token before it runs out.');
});

test('a sentence with a path or a URL is dropped whole; a pull request is read as its number', () => {
  assert.equal(
    spokenLead('I changed app/main/voice/session.ts to fix it. Tests pass. Opened https://github.com/acme/project/pull/42 for review.'),
    'Tests pass. Opened pull request 42 for review.',
  );
  assert.equal(spokenLead('See https://example.com/docs for more.'), null);
  assert.equal(spokenLead('Run `pnpm test` again.'), 'Run pnpm test again.');
  assert.equal(spokenLead('Set `const x = require("y")` first.'), null);
});

test('a Markdown link is read as its words, a pull request link included', () => {
  assert.equal(
    spokenLead("Voice isn't in the Serra you have installed yet. It's in [PR #130](https://github.com/acme/project/pull/130), which is open.\n\nMore."),
    "Voice isn't in the Serra you have installed yet. It's in PR #130, which is open.",
  );
  assert.equal(spokenLead('The fix is in [the docs](https://example.com/docs).'), 'The fix is in the docs.');
});

test('a long reply is cut at a sentence end, and a single long sentence at a word', () => {
  const sentence = 'This sentence has exactly ten words in it for counting.';
  const lead = spokenLead(Array.from({ length: 6 }, () => sentence).join(' '));
  assert.equal(lead, Array.from({ length: 4 }, () => sentence).join(' '));
  const long = spokenLead(Array.from({ length: 60 }, (_, index) => `word${index}`).join(' '));
  assert.ok(long?.endsWith('…'));
  assert.equal(long?.split(' ').length, 40);
});

test('a sentence that still holds a secret after scrubbing is never spoken', () => {
  const scrub = (text: string): string => text.replace('xoxb-1111-2222-fixturevalue', '[hidden]');
  assert.equal(safeForSpeech('Done. The token is xoxb-1111-2222-fixturevalue now.', scrub), 'Done.');
  assert.equal(safeForSpeech('xoxb-1111-2222-fixturevalue', scrub), null);
});

// --- What was said ----------------------------------------------------------------------------------------------------

test('an utterance is a status question, a new job, a follow-up, or nothing', () => {
  assert.deepEqual(parseUtterance('   '), { kind: 'empty' });
  assert.deepEqual(parseUtterance("What's running?"), { kind: 'status', asks: 'running' });
  assert.deepEqual(parseUtterance('what needs me'), { kind: 'status', asks: 'needs-you' });
  assert.deepEqual(parseUtterance('New job: add dark mode to settings'), { kind: 'say', text: 'Add dark mode to settings', newJob: true });
  assert.deepEqual(parseUtterance('also cover the expired case'), { kind: 'say', text: 'also cover the expired case', newJob: false });
  assert.deepEqual(parseUtterance('new task'), { kind: 'empty' });
});

test('Serra names a job by its request without the greeting, and the job you are talking to not at all', () => {
  assert.equal(jobName('Hey, I just want you to fix the login bug on staging.'), 'Fix the login bug on staging');
  assert.equal(jobName('Can you please add a dark mode toggle to the settings page'), 'Add a dark mode toggle');
  assert.equal(jobName('Serra, rename the deploy step'), 'Rename the deploy step');
  assert.equal(jobName('Hey'), 'that job');
  assert.equal(lines.sent(null), "Got it. I've passed that on.");
  assert.equal(lines.sent('Hey, I just want you to fix the login bug'), "Got it. I've passed that on to “Fix the login bug”.");
  assert.ok(!lines.permission(null).includes('“'));
});

test('asked who it is or what it can do, Serra answers from the profile without starting a job', () => {
  assert.deepEqual(parseUtterance('Who are you?'), { kind: 'about', asks: 'who' });
  assert.deepEqual(parseUtterance("Hey Serra, what's your name"), { kind: 'about', asks: 'who' });
  assert.deepEqual(parseUtterance('What can you do?'), { kind: 'about', asks: 'abilities' });
  for (const said of ['Who you are.', 'Can you tell me who you are?', 'Hey Serra, tell me about yourself', 'Who am I talking to?', 'Okay, who is this']) {
    assert.deepEqual(parseUtterance(said), { kind: 'about', asks: 'who' }, said);
  }
  assert.deepEqual(parseUtterance('Could you tell me what you can do?'), { kind: 'about', asks: 'abilities' });
  assert.equal(parseUtterance('Who are you going to ask about the deploy?').kind, 'say');
  assert.equal(lines.who({ bot: 'Atlas', owner: 'Sam Rivers' }).split('.')[0], "I'm Atlas, Sam's assistant");
  assert.equal(lines.who({ bot: null, owner: null }).split('.')[0], "I'm Serra, your assistant");
});

test('Serra’s lines turn over instead of repeating', () => {
  assert.notEqual(lines.starting(0), lines.starting(1));
  assert.equal(lines.starting(0), lines.starting(4));
  assert.notEqual(lines.sent(null, 0), lines.sent(null, 1));
});

test('the picker lists New job, then jobs that need you, then running, then done', () => {
  const targets = targetsFrom([
    { key: 'a', group: 'done', title: 'Old', lastActivityAt: '2026-01-01', chat: { threadId: 't-a', backend: 'acp' } },
    { key: 'b', group: 'running', title: 'Busy', lastActivityAt: '2026-01-02', chat: { threadId: 't-b', backend: 't3' } },
    { key: 'c', group: 'needs you', title: 'Stuck', lastActivityAt: '2026-01-01', chat: { threadId: 't-c', backend: 'acp' } },
    { key: 'd', group: 'running', title: 'No chat', lastActivityAt: '2026-01-03' },
  ]);
  assert.deepEqual(targets.map((target) => target.title), ['New job', 'Stuck', 'Busy', 'Old']);
  assert.deepEqual(targets.map((target) => target.status), [undefined, 'waiting', 'running', 'idle']);
  assert.equal(chatBackend('acp:claude'), 'acp');
  assert.equal(chatBackend(undefined), 't3');
});

// --- Replies, tied to what was said --------------------------------------------------------------------------------

const user = (text: string): Line => ({ role: 'user', text });
const bot = (text: string): Line => ({ role: 'assistant', text });

test('a new job completes on its first turn’s answer once the run is idle', () => {
  let watch: Watch = { ...newWatch([]), pending: [{ id: 's1', text: 'Fix login', first: true }] };
  let result = observe(watch, { status: 'running', lines: [user('Brief: Fix login'), bot('Working on it')] }, 'acp');
  assert.deepEqual(result.events, []);
  watch = result.watch;
  result = observe(watch, { status: 'idle', lines: [user('Brief: Fix login'), bot('Working on it'), bot('Fixed it.')] }, 'acp');
  assert.deepEqual(result.events, [{ kind: 'reply', id: 's1', text: 'Fixed it.' }]);
  assert.equal(result.watch.pending.length, 0);
});

test('a follow-up is answered only after its own line, not by an older answer', () => {
  const before = [user('First'), bot('Old answer')];
  const watch = { ...newWatch(baselineOf(before)), pending: [{ id: 's2', text: 'Also add tests' }] };
  // Idle again, but the follow-up isn't in the run yet: nothing to say.
  assert.deepEqual(observe(watch, { status: 'idle', lines: before }, 'acp').events, []);
  const after = observe(watch, { status: 'idle', lines: [...before, user('Also add tests'), bot('Added three tests.')] }, 'acp');
  assert.deepEqual(after.events, [{ kind: 'reply', id: 's2', text: 'Added three tests.' }]);
});

test('two sends finishing in one read: only the newest reply is read out', () => {
  const watch = { ...newWatch([user('Start'), bot('Ok')]), pending: [{ id: 'a', text: 'One more thing here' }, { id: 'b', text: 'And another thing too' }] };
  const { events } = observe(watch, {
    status: 'idle',
    lines: [user('Start'), bot('Ok'), user('One more thing here'), bot('Done one.'), user('And another thing too'), bot('Done two.')],
  }, 'acp');
  assert.deepEqual(events, [{ kind: 'replied', id: 'a' }, { kind: 'reply', id: 'b', text: 'Done two.' }]);
});

test('when the baseline rolled out of the window, the job gets one neutral line and the send stays pending', () => {
  const watch = { ...newWatch([user('gone'), bot('gone too')]), pending: [{ id: 'x', text: 'Check the deploy' }] };
  const snapshot = { status: 'idle' as const, lines: [user('Something else'), bot('Unrelated')] };
  const first = observe(watch, snapshot, 't3');
  assert.deepEqual(first.events, [{ kind: 'neutral', failed: false }]);
  assert.equal(first.watch.pending.length, 1);
  assert.deepEqual(observe(first.watch, snapshot, 't3').events, []);
});

test('a question is announced once: per ACP request, once per wait in T3 or Orca', () => {
  const watch = { ...newWatch([]), pending: [{ id: 'q', text: 'Deploy it', first: true }] };
  const waiting = { status: 'waiting' as const, lines: [user('Deploy it')], waiting: { requestId: 'r1' } };
  const once = observe(watch, waiting, 'acp');
  assert.deepEqual(once.events, [{ kind: 'waiting', requestId: 'r1' }]);
  assert.deepEqual(observe(once.watch, waiting, 'acp').events, []);
  const t3 = observe(watch, { status: 'waiting', lines: [user('Deploy it')] }, 't3');
  assert.deepEqual(t3.events, [{ kind: 'waiting-elsewhere' }]);
  assert.deepEqual(observe(t3.watch, { status: 'waiting', lines: [user('Deploy it')] }, 't3').events, []);
});

// --- The pill's words -------------------------------------------------------------------------------------------------

test('the pill shows shortcuts the Mac way and lights caption words as they are said', () => {
  assert.equal(hotkeyLabel('Alt+Space'), '⌥ Space');
  assert.equal(hotkeyLabel('Control+Alt+Space'), '⌃⌥ Space');
  assert.equal(hotkeyLabel(null), null);
  const pieces = captionPieces('Fixed the bug.', 7, true);
  assert.deepEqual(pieces.map((piece) => piece.state), ['said', 'said', 'now', 'ahead', 'ahead']);
  assert.ok(captionPieces('Fixed the bug.', 0, false).every((piece) => piece.state === 'said'));
  // As the helper reports it: the word's start plus its length, so the word ending there is the one being said.
  assert.deepEqual(captionPieces('Fixed the bug.', 5, true).map((piece) => piece.state), ['now', 'ahead', 'ahead', 'ahead', 'ahead']);
  assert.deepEqual(captionPieces('Fixed the bug.', 9, true).map((piece) => piece.state), ['said', 'said', 'now', 'ahead', 'ahead']);
  assert.ok(captionPieces('Fixed the bug.', 0, true).every((piece) => piece.state === 'ahead'));
  assert.equal(elapsed(0, 45_000), '45s');
  assert.equal(elapsed(0, 5 * 60_000), '5m');
  assert.equal(moodOf({ phase: 'idle', card: null, elsewhere: null, notice: null }), 'rest');
  assert.equal(moodOf({ phase: 'listening', card: null, elsewhere: null, notice: null }), 'listen');
});

// --- A turn through the coordinator -----------------------------------------------------------------------------------

const chatOf = (threadId: string, status: RunChat['status'], entries: Line[], waiting: RunChat['waiting'] = []): RunChat => ({
  threadId, backend: 'acp', agentId: 'claude', agent: 'Claude', title: 'Fix the login bug', status, waiting, live: null,
  lines: entries.map((line) => ({ role: line.role, runId: 'r', text: line.text, at: '2026-12-15T09:00:00.000Z' })),
});

const harness = (t: TestContext, options: { chat?: (threadId: string) => RunChat | null; onReply?: (text: string) => void; muted?: boolean } = {}) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'setImmediate', 'Date'] });
  const commands: HelperCommand[] = [];
  const calls: string[] = [];
  let emit: (event: HelperEvent) => void = () => {};
  let view: VoiceView | null = null;
  const engine: VoiceEngine = {
    start: async (text) => { calls.push(`start:${text}`); return { threadId: 'thread-1', title: 'Fix the login bug', backend: 'acp:claude' }; },
    list: async () => [],
    chat: async (run) => options.chat?.(run.threadId) ?? null,
    reply: async (_run, text) => { calls.push(`reply:${text}`); options.onReply?.(text); },
    answer: async (threadId, requestId, answers) => { calls.push(`answer:${threadId}:${requestId}:${JSON.stringify(answers)}`); },
    startBot: async () => { calls.push('startBot'); },
    identity: async () => ({ bot: 'Atlas', owner: 'Sam Rivers' }),
  };
  const session = createVoiceSession({
    engine,
    hotkey: 'Alt+Space',
    scrub: (text) => text,
    log: () => {},
    helper: (onEvent) => { emit = onEvent; return { send: (command) => commands.push(command), close: () => {} }; },
    host: {
      show: () => {}, hide: () => {}, interactive: () => {}, focus: () => {},
      push: (next) => { view = next; }, openJob: () => {}, openLink: () => {}, openSettings: () => {},
    },
  });
  t.after(() => session.close());
  const settle = async (): Promise<void> => { for (let index = 0; index < 20; index += 1) await Promise.resolve(); };
  const tick = async (ms: number): Promise<void> => { t.mock.timers.tick(ms); await settle(); };
  return { session, commands, calls, emit: (event: HelperEvent) => emit(event), view: () => session.handlers.view(), pushed: () => view, tick, settle };
};

test('a spoken request becomes a new job after the review ring, and its answer is spoken once', async (t) => {
  let reply: Line[] = [user('Fix the login bug')];
  let status: RunChat['status'] = 'running';
  const voice = harness(t, { chat: (threadId) => chatOf(threadId, status, reply) });
  voice.session.toggle();
  await voice.tick(0);
  assert.equal(voice.view().phase, 'listening');
  assert.deepEqual(voice.commands.at(-1), { cmd: 'listen', session: 's1' });

  voice.emit({ type: 'partial', session: 's1', text: 'Fix the' });
  voice.emit({ type: 'final', session: 's1', text: 'Fix the login bug', reason: 'pause', finalizeMs: 40 });
  await voice.tick(0);
  assert.equal(voice.view().phase, 'review');
  assert.equal(voice.view().transcript, 'Fix the login bug');
  assert.deepEqual(voice.calls, [], 'nothing is sent while the ring runs');

  await voice.tick(2000);
  assert.deepEqual(voice.calls, ['start:Fix the login bug']);
  assert.deepEqual(voice.commands.at(-1), { cmd: 'speak', id: 'say-1', text: lines.starting() });
  assert.equal(voice.view().target.title, 'Fix the login bug', 'the new job becomes where the next words go');

  voice.emit({ type: 'spoken', id: 'say-1', how: 'done' });
  reply = [user('Fix the login bug'), bot('Fixed it. The token now refreshes before it expires.\n\n```ts\ncode\n```')];
  status = 'idle';
  await voice.tick(1000);
  const spoken = voice.commands.filter((command) => command.cmd === 'speak');
  assert.equal(spoken.length, 2);
  assert.deepEqual(spoken[1], { cmd: 'speak', id: 'say-2', text: 'Fixed it. The token now refreshes before it expires.' });
  assert.equal(voice.view().activity?.state, 'done');
  // Read again later: it is not said twice.
  await voice.tick(5000);
  assert.equal(voice.commands.filter((command) => command.cmd === 'speak').length, 2);
});

test('pressing the shortcut during the ring stops the send and opens the words for editing', async (t) => {
  const voice = harness(t);
  voice.session.toggle();
  voice.emit({ type: 'final', session: 's1', text: 'Delete the old branch', reason: 'pause', finalizeMs: 40 });
  await voice.tick(500);
  voice.session.toggle();
  await voice.tick(3000);
  assert.deepEqual(voice.calls, []);
  assert.equal(voice.view().typing, true);
  assert.equal(voice.view().draft, 'Delete the old branch');
});

test('a permission card is announced, and answered by a click', async (t) => {
  const waiting: RunChat['waiting'] = [{ requestId: 'req-1', questions: [{ id: 'permission', header: 'Permission', question: 'Push to origin?', options: [{ label: 'Allow once', description: '', value: 'allow' }, { label: 'Deny', description: '', value: 'deny' }] }] }];
  const voice = harness(t, { chat: (threadId) => chatOf(threadId, 'waiting', [user('Push the branch')], waiting) });
  voice.session.handlers.act({ kind: 'type' });
  voice.session.handlers.act({ kind: 'draft', text: 'Push the branch' });
  voice.session.handlers.act({ kind: 'send' });
  await voice.tick(0);
  voice.emit({ type: 'spoken', id: 'say-1', how: 'done' });
  await voice.tick(1000);
  const card = voice.view().card;
  assert.equal(card?.permission, true);
  assert.deepEqual(card?.options.map((option) => option.label), ['Allow once', 'Deny']);
  assert.equal(voice.commands.filter((command) => command.cmd === 'speak').at(-1)?.text, lines.permission(null));

  voice.session.handlers.act({ kind: 'answer', value: 'allow' });
  await voice.tick(0);
  assert.ok(voice.calls.includes('answer:thread-1:req-1:{"permission":"allow"}'));
  assert.equal(voice.view().card, null);
});

test('a follow-up to a job that is busy says it is queued', async (t) => {
  const busy = harness(t, { chat: (threadId) => chatOf(threadId, 'running', [user('Start'), bot('Working')]) });
  busy.session.handlers.act({ kind: 'type' });
  busy.session.handlers.act({ kind: 'draft', text: 'Fix the login bug' });
  busy.session.handlers.act({ kind: 'send' });
  await busy.tick(0);
  busy.emit({ type: 'spoken', id: 'say-1', how: 'done' });
  // The new job is now the target: the next words follow up on it.
  busy.session.handlers.act({ kind: 'type' });
  busy.session.handlers.act({ kind: 'draft', text: 'Also cover the expired case' });
  busy.session.handlers.act({ kind: 'send' });
  await busy.tick(0);
  assert.ok(busy.calls.includes('reply:Also cover the expired case'));
  assert.equal(busy.commands.filter((command) => command.cmd === 'speak').at(-1)?.text, lines.queued(null));
});

test('a follow-up’s answer is spoken even when the job hands out its live lines', async (t) => {
  // An in-process ACP run returns its own entries array, so the send grows the snapshot taken before it.
  const live = chatOf('thread-1', 'idle', [user('Fix the login bug'), bot('Fixed it.')]);
  const voice = harness(t, {
    chat: () => live,
    onReply: (text) => { live.status = 'running'; live.lines.push({ role: 'user', runId: 'r', text, at: '2026-12-15T09:01:00.000Z' }); },
  });
  // Short steps that stay inside the pill's hide delay: each one finishes what is being said and lets a read run.
  const said = async (): Promise<void> => {
    for (let index = 0; index < 3; index += 1) {
      const last = voice.commands.filter((command) => command.cmd === 'speak').at(-1);
      if (last?.cmd === 'speak') voice.emit({ type: 'spoken', id: last.id, how: 'done' });
      await voice.tick(900);
    }
  };
  voice.session.handlers.act({ kind: 'type' });
  voice.session.handlers.act({ kind: 'draft', text: 'Fix the login bug' });
  voice.session.handlers.act({ kind: 'send' });
  await said();
  voice.session.handlers.act({ kind: 'type' });
  voice.session.handlers.act({ kind: 'draft', text: 'Also cover the expired case' });
  voice.session.handlers.act({ kind: 'send' });
  await said();
  live.lines.push({ role: 'assistant', runId: 'r', text: 'Covered the expired case too.', at: '2026-12-15T09:02:00.000Z' });
  live.status = 'idle';
  await said();
  assert.equal(voice.commands.filter((command) => command.cmd === 'speak').at(-1)?.text, 'Covered the expired case too.');
});

test('a job that finished without a word shows it, and says nothing', async (t) => {
  let entries: Line[] = [user('Tidy the README')];
  let status: RunChat['status'] = 'running';
  const voice = harness(t, { chat: (threadId) => chatOf(threadId, status, entries) });
  voice.session.handlers.act({ kind: 'type' });
  voice.session.handlers.act({ kind: 'draft', text: 'Tidy the README' });
  voice.session.handlers.act({ kind: 'send' });
  await voice.tick(0);
  voice.emit({ type: 'spoken', id: 'say-1', how: 'done' });
  entries = [user('Tidy the README'), bot('(quiet)')];
  status = 'idle';
  await voice.tick(1000);
  const spoken = voice.commands.filter((command) => command.cmd === 'speak').map((command) => (command.cmd === 'speak' ? command.text : ''));
  assert.deepEqual(spoken, [lines.starting()]);
  assert.equal(voice.view().caption?.text, lines.quietDone(null));
  assert.equal(voice.view().activity?.state, 'done');
});

test('"Who are you?" is answered on the spot, and no job is started', async (t) => {
  const voice = harness(t);
  voice.session.toggle();
  voice.emit({ type: 'final', session: 's1', text: 'Who are you?', reason: 'pause', finalizeMs: 40 });
  await voice.tick(3000);
  assert.deepEqual(voice.calls, []);
  assert.equal(voice.commands.filter((command) => command.cmd === 'speak').at(-1)?.text, lines.who({ bot: 'Atlas', owner: 'Sam Rivers' }));
});

test('muted, Serra’s words show as a caption and nothing is spoken', async (t) => {
  const voice = harness(t);
  voice.session.handlers.act({ kind: 'mute' });
  voice.session.toggle();
  voice.emit({ type: 'final', session: 's1', text: '', reason: 'pause', finalizeMs: 10 });
  await voice.tick(0);
  assert.equal(voice.commands.filter((command) => command.cmd === 'speak').length, 0);
  assert.equal(voice.view().caption?.text, lines.didntCatch());
});

// --- Settings › Voice ---------------------------------------------------------------------------------------------------

test('a key press becomes the shortcut only with ⌘, ⌃ or ⌥; Esc cancels and modifiers alone wait', () => {
  const press = (code: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) =>
    readShortcut({ key: '', code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });
  assert.deepEqual(press('Space', { altKey: true }), { kind: 'shortcut', accelerator: 'Alt+Space' });
  assert.deepEqual(press('KeyJ', { ctrlKey: true, shiftKey: true }), { kind: 'shortcut', accelerator: 'Control+Shift+J' });
  assert.deepEqual(press('F5'), { kind: 'shortcut', accelerator: 'F5' });
  assert.equal(press('KeyJ').kind, 'invalid');
  assert.equal(press('KeyJ', { shiftKey: true }).kind, 'invalid');
  assert.deepEqual(press('Escape'), { kind: 'cancel' });
  assert.deepEqual(press('AltLeft', { altKey: true }), { kind: 'waiting' });
  assert.deepEqual(keycaps('Control+Alt+Space'), ['⌃', '⌥', 'Space']);
});

test('the voice picker offers Automatic, then Premium, Enhanced and Standard voices with where each is from', () => {
  const voices = [
    { id: 'samantha', name: 'Samantha', language: 'en-US', quality: 'compact' as const },
    { id: 'zoe', name: 'Zoe (Premium)', language: 'en-US', quality: 'premium' as const },
    { id: 'daniel', name: 'Daniel (Enhanced)', language: 'en-GB', quality: 'enhanced' as const },
  ];
  const rows = voiceRows(voices, 'Zoe (Premium)');
  assert.deepEqual(rows.map((row) => [row.value, row.group ?? '', row.detail ?? '']), [
    [AUTOMATIC, '', 'the best installed: Zoe (Premium)'],
    ['zoe', 'Premium', 'US'],
    ['daniel', 'Enhanced', 'UK'],
    ['samantha', 'Standard', 'US'],
  ]);
  assert.equal(needsBetterVoice(voices), false);
  assert.equal(needsBetterVoice([voices[0]!]), true);
});

test('the voice choices are kept in prefs, and a broken entry falls back to the defaults', () => {
  assert.deepEqual(readPrefs({ voice: { hotkey: 'Control+Shift+J', voiceId: 'zoe' } }).voice, { hotkey: 'Control+Shift+J', voiceId: 'zoe' });
  assert.deepEqual(readPrefs({ voice: 'loud' }).voice, { hotkey: null, voiceId: null });
  assert.deepEqual(readPrefs({}).voice, { hotkey: null, voiceId: null });
});

test('a voice chosen in Settings is used at once, and again whenever the speech helper restarts', async (t) => {
  const voice = harness(t);
  voice.emit({ type: 'ready', voice: 'Samantha', quality: 'compact', microphone: 'granted' });
  assert.deepEqual(voice.commands.at(-1), { cmd: 'voices' });
  voice.session.useVoice('zoe');
  assert.deepEqual(voice.commands.at(-1), { cmd: 'voice', id: 'zoe' });
  voice.emit({ type: 'voice', voice: 'Zoe (Premium)', id: 'zoe', quality: 'premium' });
  assert.deepEqual(voice.view().voice, { name: 'Zoe (Premium)', quality: 'premium' });
  voice.emit({ type: 'ready', voice: 'Samantha', quality: 'compact', microphone: 'granted' });
  assert.ok(voice.commands.slice(-2).some((command) => command.cmd === 'voice' && command.id === 'zoe'));
  voice.session.preview('daniel');
  const sample = voice.commands.at(-1);
  assert.ok(sample?.cmd === 'speak' && sample.voice === 'daniel' && sample.text === lines.sample());
});

test('a voice downloaded while Serra runs shows in the picker the next time Settings asks', async (t) => {
  const voice = harness(t);
  const samantha = { id: 'com.apple.voice.compact.en-US.Samantha', name: 'Samantha', language: 'en-US', quality: 'compact' as const };
  const ava = { id: 'com.apple.voice.enhanced.en-US.Ava', name: 'Ava (Enhanced)', language: 'en-US', quality: 'enhanced' as const };
  voice.emit({ type: 'ready', voice: 'Samantha', quality: 'compact', microphone: 'granted' });
  voice.emit({ type: 'voices', voices: [samantha] });
  const before = voice.commands.length;
  const asked = voice.session.voices();
  await voice.settle();
  assert.deepEqual(voice.commands.slice(before), [{ cmd: 'voices' }], 'Settings asks the helper for the list each time');
  voice.emit({ type: 'voices', voices: [ava, samantha] });
  assert.deepEqual((await asked).map((row) => row.name), ['Ava (Enhanced)', 'Samantha']);
});

test('a helper that goes quiet leaves the picker with the last list it gave', async (t) => {
  const voice = harness(t);
  const samantha = { id: 'com.apple.voice.compact.en-US.Samantha', name: 'Samantha', language: 'en-US', quality: 'compact' as const };
  voice.emit({ type: 'voices', voices: [samantha] });
  const asked = voice.session.voices();
  await voice.tick(3000);
  assert.deepEqual(await asked, [samantha]);
});

test('once the speech helper has given up, the picker keeps its last list without waiting', async (t) => {
  const voice = harness(t);
  const samantha = { id: 'com.apple.voice.compact.en-US.Samantha', name: 'Samantha', language: 'en-US', quality: 'compact' as const };
  voice.emit({ type: 'ready', voice: 'Samantha', quality: 'compact', microphone: 'granted' });
  voice.emit({ type: 'voices', voices: [samantha] });
  voice.emit({ type: 'gone' });
  const before = voice.commands.length;
  let listed: unknown = null;
  void voice.session.voices().then((list) => { listed = list; });
  await voice.settle();
  assert.deepEqual(listed, [samantha]);
  assert.equal(voice.commands.length, before);
});

test('when macOS reports new voices, an automatic choice picks again so a better download is used', (t) => {
  const voice = harness(t);
  voice.emit({ type: 'ready', voice: 'Samantha', quality: 'compact', microphone: 'granted' });
  const before = voice.commands.length;
  voice.emit({ type: 'voicesChanged' });
  assert.deepEqual(voice.commands.slice(before), [{ cmd: 'voice', id: null }]);
  voice.session.useVoice('zoe');
  const after = voice.commands.length;
  voice.emit({ type: 'voicesChanged' });
  assert.deepEqual(voice.commands.slice(after), [{ cmd: 'voice', id: 'zoe' }], 'a chosen voice is looked up again too, in case it was just installed');
});

// The bubble floats over any app; its glass is least dark at the top edge, over a white window. Its greys are read there.
type Rgba = [number, number, number, number];
const parseRgba = (css: string): Rgba => {
  const parts = /rgba?\(([^)]+)\)/.exec(css)?.[1]?.split(',').map(Number) ?? [];
  assert.ok(parts.length >= 3, `can't read ${css}`);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
};
const overColour = ([r, g, b, a]: Rgba, [br, bg, bb]: Rgba): Rgba => [r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a), 1];
const lightness = ([r, g, b]: Rgba): number => {
  const channel = (value: number): number => { const v = value / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
};
const contrastOn = (text: Rgba, back: Rgba): number => {
  const [high, low] = [lightness(overColour(text, back)), lightness(back)].sort((x, y) => y - x);
  return ((high ?? 0) + 0.05) / ((low ?? 0) + 0.05);
};

test('every word in the voice bubble reads at AA, even over a white window', () => {
  const glass = overColour(parseRgba(PILL_GLASS.top), [255, 255, 255, 1]);
  const control = overColour([255, 255, 255, PILL_RAISE], glass);
  const rows: [string, string, Rgba][] = [
    ['what was heard', PILL_INK.ink, glass],
    ['a second line on a control', PILL_INK.soft, control],
    ['a hint, time or target on a control', PILL_INK.faint, control],
    ['words the voice hasn’t reached', PILL_INK.ahead, glass],
  ];
  for (const [what, ink, back] of rows) {
    const ratio = contrastOn(parseRgba(ink), back);
    assert.ok(ratio >= 4.5, `${what} reads at ${ratio.toFixed(2)}:1`);
  }
  // Still a step between them: said words stand out from those ahead, and hints from second lines.
  assert.ok(parseRgba(PILL_INK.ahead)[3] < parseRgba(PILL_INK.faint)[3] && parseRgba(PILL_INK.faint)[3] < parseRgba(PILL_INK.soft)[3]);
});

test('the bubble shows a card only when there is an answer, a question, a job or a notice', () => {
  const none = { activity: null, caption: null, card: null, elsewhere: null, notice: null };
  assert.equal(hasResponse(none), false);
  assert.equal(hasResponse({ ...none, notice: { text: 'Voice needs macOS 26.', tone: 'warn' } }), true);
  assert.equal(hasResponse({ ...none, caption: { id: 'c1', text: 'Done.', upTo: 0, speaking: false } }), true);
});

test('the job picker moves with the arrow keys, wrapping, and jumps with Home and End', () => {
  assert.equal(pickerMove(0, 'ArrowDown', 3), 1);
  assert.equal(pickerMove(2, 'ArrowDown', 3), 0);
  assert.equal(pickerMove(0, 'ArrowUp', 3), 2);
  assert.equal(pickerMove(1, 'Home', 3), 0);
  assert.equal(pickerMove(0, 'End', 3), 2);
  assert.equal(pickerMove(0, 'a', 3), null);
  assert.equal(pickerMove(0, 'ArrowDown', 0), null);
});

test('the capsule names where the words go as the picker does, and says when they are on their way', () => {
  const view = { ring: null, typing: false, available: true };
  const job = { id: 'b', kind: 'job' as const, title: 'Ship the billing fix' };
  const fresh = { id: 'new', kind: 'new' as const, title: 'New job' };
  assert.equal(statusLine({ ...view, phase: 'idle', target: fresh }), 'New job');
  assert.equal(statusLine({ ...view, phase: 'speaking', target: job }), 'Ship the billing fix');
  assert.equal(statusLine({ ...view, phase: 'review', target: fresh }), 'Sending to a new job');
  assert.equal(statusLine({ ...view, phase: 'idle', typing: true, target: job }), 'Ship the billing fix · Return to send');
});

test('the shortcut recorder shows the modifiers being held, in the Mac\'s order', () => {
  assert.deepEqual(heldKeycaps({ metaKey: true, ctrlKey: false, altKey: true, shiftKey: true }), ['⌥', '⇧', '⌘']);
  assert.deepEqual(heldKeycaps({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }), []);
});
