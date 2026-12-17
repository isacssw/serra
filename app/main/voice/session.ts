// The voice bubble's coordinator, in the main process: the one owner of what is heard, sent and said. The pill window is
// only a view of `VoiceView`; it can hide or reload without losing a turn. Words go to jobs through the same calls as
// Jobs › Chat (`tasks.start`, `jobs.reply`, `jobs.answer` for ACP). Replies are found by the watcher (watch.logic.ts)
// and spoken once, as their opening sentences (speech.logic.ts), with Serra's own fixed lines (voice.logic.ts).
import type { SerraApi, VoiceAction, VoiceCard, VoiceOption, VoiceTarget, VoiceView } from '../../../src/api.ts';
import type { RunChat } from '../../../src/agent/runs-view.ts';
import type { StartedTask } from '../../../src/tasks.ts';
import type { HelperCommand, HelperEvent, SpeechHelper } from './helper.ts';
import { safeForSpeech, spokenLead } from './speech.logic.ts';
import { chatBackend, jobName, lines, NEW_JOB, parseUtterance, RING_MS, STICKY_MS, targetsFrom, withJob, type Identity, type JobRow } from './voice.logic.ts';
import { baselineOf, newWatch, observe, type Line, type Snapshot, type Watch } from './watch.logic.ts';

type Run = { threadId: string; backend: 'acp' | 't3' | 'orca' };

/** What the coordinator needs from the engine: the calls Jobs › Chat and New task make. */
export interface VoiceEngine {
  start(text: string): Promise<Pick<StartedTask, 'threadId' | 'title' | 'backend' | 'link'>>;
  list(): Promise<JobRow[]>;
  chat(run: Run & { title?: string }): Promise<RunChat | null>;
  reply(run: Run, text: string): Promise<void>;
  answer(threadId: string, requestId: string, answers: Record<string, unknown>): Promise<void>;
  startBot(): Promise<void>;
  /** The bot's and the owner's names from the active profile, for "who are you". */
  identity(): Promise<Identity>;
}

interface VoiceHost {
  /** Shows the pill without taking focus from the app in front. */
  show(): void;
  hide(): void;
  /** Clicks reach the pill (true) or pass through its transparent window (false). */
  interactive(on: boolean): void;
  /** Focuses the pill so typing and keys reach it. */
  focus(): void;
  push(view: VoiceView): void;
  openJob(threadId: string): void;
  openLink(url: string): void;
  openSettings(what: 'microphone' | 'voices'): void;
}

export interface VoiceSessionDeps {
  engine: VoiceEngine;
  host: VoiceHost;
  /** Starts the speech helper, or null where it can't run: the bubble then takes text only. */
  helper: (onEvent: (event: HelperEvent) => void) => SpeechHelper | null;
  scrub: (text: string) => string;
  hotkey: string | null;
  /** The voice chosen in Settings, by id; null or absent: the best installed. */
  voiceId?: string | null;
  demo?: boolean;
  /** For a recorded utterance instead of the microphone (demos and tests). */
  utteranceFile?: string;
  now?: () => number;
  log?: (line: string) => void;
}

interface Watched {
  key: string;
  run: Run;
  title: string;
  watch: Watch;
  since: number;
  dueAt: number;
  reading: boolean;
  generation: number;
}

interface Say { id: string; text: string }

/** How often a watched job is read: like Jobs › Chat, sooner while a turn runs. */
const pollMs = (backend: Run['backend'], status: RunChat['status'] | null): number =>
  (backend === 't3' || backend === 'orca' ? 4000 : status === 'running' ? 800 : 2500);
const WATCH_LIMIT = 5;
const GIVE_UP_MS = 30 * 60_000;
const HIDE_AFTER_MS = 9000;

const snapshotOf = (chat: RunChat): Snapshot => ({
  status: chat.status,
  lines: chat.lines.flatMap((entry): Line[] => (entry.role === 'user' || entry.role === 'assistant' ? [{ role: entry.role, text: entry.text }] : [])),
  waiting: chat.waiting[0] ? { requestId: chat.waiting[0].requestId } : null,
});

/** What the bot records for a run that wrote nothing. */
const QUIET = /^\s*\(quiet\)\s*$/i;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface VoiceSession {
  /** The bubble's own calls, answered in this process, so every call returns at once. Settings' are start.ts's. */
  handlers: Pick<SerraApi['voice'], 'view' | 'act' | 'hover'>;
  /** The English voices installed now, asked of the speech helper each time; the last list when it doesn't answer. */
  voices(): Promise<VoiceOption[]>;
  /** Speaks with `id` from now on (null: the best installed). */
  useVoice(id: string | null): void;
  /** A short sample in `id`'s voice (null: the one in use). */
  preview(id: string | null): void;
  /** The shortcut changed in Settings: the bubble shows the new one. */
  hotkeyChanged(hotkey: string | null): void;
  /** The global hotkey. */
  toggle(): void;
  /** Another profile is in use: whatever was under way for the old one is dropped. */
  profileChanged(): void;
  close(): void;
}

export const createVoiceSession = (deps: VoiceSessionDeps): VoiceSession => {
  const { engine, host, scrub } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console.error;

  const view: VoiceView = {
    shown: false, phase: 'idle', target: NEW_JOB, targets: [NEW_JOB], transcript: '', level: 0, ring: null, caption: null,
    activity: null, card: null, elsewhere: null, notice: null, typing: false, draft: '', muted: false, hotkey: deps.hotkey,
    voice: null, available: false, cue: null, demo: deps.demo === true,
  };
  let generation = 0;
  let session = 0;
  let sticky: { target: VoiceTarget; until: number } | null = null;
  let ringTimer: NodeJS.Timeout | null = null;
  let hideTimer: NodeJS.Timeout | null = null;
  let hovered = false;
  /** Settings › Voice: the voice chosen (null: the best installed) and the helper's list of voices. */
  let chosenVoice = deps.voiceId ?? null;
  let voiceList: VoiceOption[] = [];
  const voiceWaiters: ((list: VoiceOption[]) => void)[] = [];
  let pushQueued = false;
  const watched = new Map<string, Watched>();
  const queue: Say[] = [];
  let speaking: Say | null = null;
  let says = 0;

  const push = (): void => {
    if (pushQueued) return;
    pushQueued = true;
    setImmediate(() => { pushQueued = false; host.push({ ...view }); });
  };
  const update = (patch: Partial<VoiceView>): void => { Object.assign(view, patch); push(); };
  const cue = (kind: NonNullable<VoiceView['cue']>['kind']): void => update({ cue: { kind, at: now() } });

  const helper = deps.helper((event) => onHelper(event));
  view.available = helper !== null;
  const send = (command: HelperCommand): void => { helper?.send(command); };

  // --- Showing and hiding ---------------------------------------------------------------------------------------

  const show = (): void => {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    if (!view.shown) { update({ shown: true }); void refreshTargets(); }
    host.show();
  };
  const busy = (): boolean => view.phase !== 'idle' || view.typing || view.card !== null || speaking !== null || queue.length > 0;
  /** Hides the pill a little after the last thing it had to show, unless the pointer is on it. */
  const hideLater = (): void => {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (hovered || busy()) return;
      update({ shown: false, caption: null, notice: null, elsewhere: null });
      hovered = false; host.hide();
    }, HIDE_AFTER_MS);
  };
  const settle = (): void => { if (!busy()) hideLater(); };

  // --- Targets ----------------------------------------------------------------------------------------------------

  const currentTarget = (): VoiceTarget => (sticky && sticky.until > now() ? sticky.target : NEW_JOB);
  const refreshTargets = async (): Promise<void> => {
    try {
      const listed = targetsFrom(await engine.list());
      const target = currentTarget();
      const known = target.kind === 'job' && !listed.some((entry) => entry.id === target.id) ? [listed[0] ?? NEW_JOB, target, ...listed.slice(1)] : listed;
      update({ targets: known, target: known.find((entry) => entry.id === target.id) ?? target });
    } catch (error) { log(`[serra] voice: could not list jobs: ${message(error)}`); }
  };
  /** How many times each line was said, so its wording turns over. */
  const said = new Map<string, number>();
  const turn = (line: string): number => { const n = said.get(line) ?? 0; said.set(line, n + 1); return n; };

  /** Null for the job you are talking to (Serra says "it"), else its title, so the line names it. */
  const nameFor = (title: string): string | null =>
    ((view.target.kind === 'job' && view.target.title === title) || view.activity?.job === title ? null : title);
  const stick = (target: VoiceTarget): void => {
    sticky = target.kind === 'job' ? { target, until: now() + STICKY_MS } : null;
    update({ target });
  };

  // --- Speaking ---------------------------------------------------------------------------------------------------

  const say = (text: string): void => {
    const safe = safeForSpeech(text, scrub);
    if (!safe) return;
    says += 1;
    queue.push({ id: `say-${says}`, text: safe });
    speakNext();
  };
  const speakNext = (): void => {
    if (speaking || !queue.length) return;
    // Half-duplex: nothing is said while the mic is open or a send is under review.
    if (view.phase === 'listening' || view.phase === 'thinking' || view.phase === 'review') return;
    const next = queue.shift();
    if (!next) return;
    show();
    if (view.muted || !helper) {
      update({ caption: { id: next.id, text: next.text, upTo: next.text.length, speaking: false } });
      settle();
      speakNext();
      return;
    }
    speaking = next;
    update({ phase: 'speaking', caption: { id: next.id, text: next.text, upTo: 0, speaking: true } });
    send({ cmd: 'speak', id: next.id, text: next.text });
  };
  const hush = (): void => {
    queue.length = 0;
    if (speaking) send({ cmd: 'hush' });
  };

  // --- Listening --------------------------------------------------------------------------------------------------

  const clearRing = (): void => { if (ringTimer) { clearTimeout(ringTimer); ringTimer = null; } };

  const listen = (): void => {
    show();
    clearRing();
    hush();
    if (!helper) { update({ typing: true, notice: { text: 'Voice needs macOS 26. Type instead.', tone: 'info' } }); host.focus(); return; }
    session += 1;
    update({ phase: 'listening', transcript: '', level: 0, ring: null, typing: false, draft: '', notice: null, card: view.card, target: currentTarget() });
    cue('listen');
    send({ cmd: 'listen', session: `s${session}`, ...(deps.utteranceFile ? { file: deps.utteranceFile } : {}) });
  };
  const stopListening = (): void => {
    if (view.phase !== 'listening') return;
    update({ phase: 'thinking', level: 0 });
    send({ cmd: 'stop' });
  };
  const cancel = (): void => {
    clearRing();
    if (view.phase === 'listening' || view.phase === 'thinking') send({ cmd: 'cancel' });
    if (view.phase === 'speaking') hush();
    update({ phase: 'idle', transcript: '', ring: null, typing: false, draft: '', level: 0 });
    settle();
  };

  const toggle = (): void => {
    switch (view.phase) {
      case 'idle': listen(); return;
      case 'listening': stopListening(); return;
      case 'thinking': return;
      case 'review': edit(); return;
      case 'speaking': hush(); listen(); return;
      case 'sending': return;
    }
  };

  /** The review ring stops and the words become editable; the pill takes the keyboard. */
  const edit = (): void => {
    clearRing();
    update({ phase: 'idle', ring: null, typing: true, draft: view.transcript });
    host.interactive(true);
    host.focus();
  };

  const heard = (text: string): void => {
    const utterance = parseUtterance(text);
    if (utterance.kind === 'empty') { update({ phase: 'idle', transcript: '' }); cue('end'); say(lines.didntCatch(turn('didntCatch'))); return; }
    if (utterance.kind === 'status') { update({ phase: 'idle', transcript: text }); cue('end'); void answerStatus(utterance.asks); return; }
    if (utterance.kind === 'about') { update({ phase: 'idle', transcript: text }); cue('end'); void answerAbout(utterance.asks); return; }
    if (utterance.newJob) stick(NEW_JOB);
    update({ phase: 'review', transcript: utterance.text, ring: { startedAt: now(), ms: RING_MS } });
    cue('end');
    const at = generation;
    ringTimer = setTimeout(() => { ringTimer = null; if (at === generation && view.phase === 'review') void dispatch(view.transcript); }, RING_MS);
  };

  /** Who Serra is, read once per profile. */
  let identity: Promise<Identity> | null = null;
  const answerAbout = async (asks: 'who' | 'abilities'): Promise<void> => {
    if (asks === 'abilities') { say(lines.abilities()); return; }
    identity ??= engine.identity().catch((): Identity => ({ bot: null, owner: null }));
    const at = generation;
    const me = await identity;
    if (at === generation) say(lines.who(me));
  };

  const answerStatus = async (asks: 'needs-you' | 'running'): Promise<void> => {
    try {
      const jobs = await engine.list();
      const titles = jobs.filter((job) => job.group === (asks === 'needs-you' ? 'needs you' : 'running')).map((job) => job.title);
      say(asks === 'needs-you' ? lines.needsYouCount(titles) : lines.runningCount(titles));
    } catch (error) { update({ notice: { text: message(error), tone: 'error' } }); }
  };

  // --- Sending ----------------------------------------------------------------------------------------------------

  const dispatch = async (raw: string): Promise<void> => {
    const text = raw.trim();
    if (!text) { update({ phase: 'idle', typing: false }); settle(); return; }
    const at = generation;
    const target = view.target;
    update({ phase: 'sending', ring: null, typing: false, draft: '', transcript: text });
    try {
      if (target.kind === 'new' || !target.threadId || !target.backend) {
        const started = await engine.start(text);
        if (at !== generation) return;
        const run: Run = { threadId: started.threadId, backend: chatBackend(started.backend) };
        // A new job's title is the request as said: the bubble shows and says it by its name.
        const job: VoiceTarget = { id: run.threadId, kind: 'job', title: jobName(started.title), threadId: run.threadId, backend: run.backend, status: 'running' };
        stick(job);
        watch(run, job.title, [], { id: `send-${now()}`, text, first: true });
        update({ phase: 'idle', activity: { job: job.title, state: 'starting', since: now() } });
        say(lines.starting(turn('starting')));
        void refreshTargets();
      } else {
        const run: Run = { threadId: target.threadId, backend: target.backend };
        const before = await engine.chat({ ...run, title: target.title });
        if (at !== generation) return;
        if (before?.replyBlocked) throw new Error(before.replyBlocked === 'Answer in T3' || before.replyBlocked === 'Answer in Orca' ? `${target.title} is waiting for you in ${before.replyBlocked.slice(10)}.` : before.replyBlocked);
        // Copied before sending: an in-process chat may hand out its live line array, which the send then grows.
        const baseline = baselineOf(before ? snapshotOf(before).lines : []);
        const busyRun = before?.status === 'running';
        await engine.reply(run, text);
        if (at !== generation) return;
        watch(run, target.title, baseline, { id: `send-${now()}`, text });
        stick(target);
        update({ phase: 'idle', activity: { job: target.title, state: 'working', since: now() } });
        say(busyRun ? lines.queued(nameFor(target.title)) : lines.sent(nameFor(target.title), turn('sent')));
      }
    } catch (error) {
      if (at !== generation) return;
      const text = message(error);
      const stopped = /start (?:serra|the bot)/i.test(text);
      update({ phase: 'idle', typing: true, draft: raw, notice: { text: stopped ? 'Serra is stopped. Start it, then send again.' : text, tone: 'error', ...(stopped ? { action: 'start-bot' as const } : {}) } });
      if (stopped) say(lines.startBot());
    }
  };

  // --- Watching replies -------------------------------------------------------------------------------------------

  const watch = (run: Run, title: string, baseline: Line[], pending: Watch['pending'][number]): void => {
    const key = `${run.backend}:${run.threadId}`;
    const existing = watched.get(key);
    if (existing) {
      existing.watch = { ...existing.watch, pending: [...existing.watch.pending, pending] };
      existing.dueAt = now() + 400;
      return;
    }
    if (watched.size >= WATCH_LIMIT) {
      const oldest = [...watched.values()].sort((a, b) => a.since - b.since)[0];
      if (oldest) watched.delete(oldest.key);
    }
    watched.set(key, { key, run, title, watch: { ...newWatch(baseline), pending: [pending] }, since: now(), dueAt: now() + 600, reading: false, generation });
  };

  const cardFrom = (chat: RunChat, title: string): VoiceCard | null => {
    const request = chat.waiting[0];
    const question = request?.questions[0];
    if (!request || !question) return null;
    return {
      threadId: chat.threadId, requestId: request.requestId, questionId: question.id, job: title, header: question.header,
      question: question.question, permission: question.id === 'permission' || /permission/i.test(question.header),
      multiSelect: question.multiSelect === true,
      options: question.options.map((option) => ({ label: option.label, value: option.value ?? option.label })),
    };
  };

  const read = async (entry: Watched): Promise<void> => {
    entry.reading = true;
    let status: RunChat['status'] | null = null;
    try {
      const chat = await engine.chat({ ...entry.run, title: entry.title });
      if (entry.generation !== generation || watched.get(entry.key) !== entry || !chat) return;
      status = chat.status;
      const { watch: next, events } = observe(entry.watch, snapshotOf(chat), entry.run.backend);
      entry.watch = next;
      const shown = view.activity?.job ?? null;
      if (view.activity?.job === entry.title && (chat.status === 'running' || chat.status === 'waiting') && view.activity.state !== 'working' && view.activity.state !== 'waiting') {
        update({ activity: { job: entry.title, state: chat.status === 'waiting' ? 'waiting' : 'working', since: view.activity.since } });
      }
      for (const event of events) {
        switch (event.kind) {
          case 'reply': {
            // The bot's mark for a run that wrote nothing: shown, never read out.
            if (QUIET.test(event.text)) {
              const quiet = lines.quietDone(shown === entry.title ? null : entry.title);
              update({ activity: { job: entry.title, state: 'done', since: now() }, caption: { id: `quiet-${now()}`, text: quiet, upTo: quiet.length, speaking: false } });
              show();
              settle();
              break;
            }
            const lead = spokenLead(event.text);
            update({ activity: { job: entry.title, state: 'done', since: now() } });
            cue('done');
            say(lead ? withJob(entry.title, lead, shown) : lines.replied(shown === entry.title ? null : entry.title));
            break;
          }
          case 'replied': update({ activity: { job: entry.title, state: 'done', since: now() } }); say(lines.replied(nameFor(entry.title))); break;
          case 'failed': update({ activity: { job: entry.title, state: 'failed', since: now() } }); say(lines.failed(nameFor(entry.title))); break;
          case 'neutral': say(event.failed ? lines.failed(nameFor(entry.title)) : lines.replied(nameFor(entry.title))); break;
          case 'waiting': {
            const card = cardFrom(chat, entry.title);
            update({ card, activity: { job: entry.title, state: 'waiting', since: now() } });
            cue('attention');
            show();
            say(card?.permission ? lines.permission(shown === entry.title ? null : entry.title) : lines.needsYou(shown === entry.title ? null : entry.title));
            break;
          }
          case 'waiting-elsewhere': {
            const where = entry.run.backend === 'orca' ? 'Orca' : 'T3';
            update({ elsewhere: { job: entry.title, where, link: chat.link ?? null }, activity: { job: entry.title, state: 'waiting', since: now() } });
            cue('attention');
            show();
            say(lines.waitingIn(shown === entry.title ? null : entry.title, where));
            break;
          }
        }
      }
      if (chat.status !== 'waiting' && view.card?.threadId === chat.threadId) update({ card: null });
      if (chat.status !== 'waiting' && view.elsewhere?.job === entry.title) update({ elsewhere: null });
      if (!entry.watch.pending.length && chat.status !== 'waiting') watched.delete(entry.key);
      else if (now() - entry.since > GIVE_UP_MS) {
        watched.delete(entry.key);
        const still = lines.noReply(nameFor(entry.title));
        update({ caption: { id: `quiet-${now()}`, text: still, upTo: still.length, speaking: false } });
      }
    } catch (error) {
      log(`[serra] voice: could not read ${entry.title}: ${message(error)}`);
    } finally {
      entry.reading = false;
      entry.dueAt = now() + pollMs(entry.run.backend, status);
    }
  };
  const ticker = setInterval(() => {
    for (const entry of watched.values()) if (!entry.reading && entry.dueAt <= now()) void read(entry);
  }, 200);

  // --- Helper events ----------------------------------------------------------------------------------------------

  function onHelper(event: HelperEvent): void {
    const current = `s${session}`;
    switch (event.type) {
      case 'ready':
        update({ voice: { name: event.voice, quality: event.quality }, available: true });
        // A helper (re)started speaks with the voice chosen in Settings, and lists the voices for it.
        if (chosenVoice) send({ cmd: 'voice', id: chosenVoice });
        send({ cmd: 'voices' });
        return;
      case 'voices':
        voiceList = event.voices;
        for (const waiter of voiceWaiters.splice(0)) waiter(voiceList);
        return;
      case 'voice':
        update({ voice: { name: event.voice, quality: event.quality } });
        return;
      case 'voicesChanged':
        // The voice chosen (or the best one, for automatic) may only now be installed: look it up again.
        send({ cmd: 'voice', id: chosenVoice });
        return;
      case 'permission':
        if (event.microphone === 'denied') update({ notice: { text: 'Serra can’t use the microphone.', tone: 'error', action: 'microphone' } });
        return;
      case 'listening': return;
      case 'level': if (event.session === current && view.phase === 'listening') update({ level: event.level }); return;
      case 'partial': if (event.session === current && view.phase === 'listening') update({ transcript: event.text }); return;
      case 'final':
        if (event.session !== current || (view.phase !== 'listening' && view.phase !== 'thinking')) return;
        log(`[serra] voice: heard ${event.text.length} chars (${event.reason}, finalized in ${event.finalizeMs} ms)`);
        heard(event.text);
        return;
      case 'cancelled': return;
      case 'speaking': return;
      case 'word':
        if (speaking?.id === event.id && view.caption?.id === event.id) update({ caption: { ...view.caption, upTo: event.start + event.length } });
        return;
      case 'spoken':
        if (speaking?.id !== event.id) return;
        speaking = null;
        if (view.caption?.id === event.id) update({ caption: { ...view.caption, upTo: view.caption.text.length, speaking: false } });
        if (view.phase === 'speaking') update({ phase: 'idle' });
        speakNext();
        settle();
        return;
      case 'error':
        log(`[serra] voice helper: ${event.code}: ${event.message}`);
        if (event.code === 'restart') return;
        if (event.session && event.session !== current) return;
        if (event.code === 'mic-denied') update({ phase: 'idle', typing: true, notice: { text: 'Serra can’t use the microphone.', tone: 'error', action: 'microphone' } });
        else if (view.phase === 'listening' || view.phase === 'thinking') update({ phase: 'idle', typing: true, notice: { text: 'Voice stopped. Type instead, or try again.', tone: 'warn' } });
        return;
      case 'gone':
        update({ available: false, phase: 'idle', typing: true, notice: { text: 'Voice is unavailable right now. Type instead.', tone: 'warn' } });
        return;
    }
  }

  // --- Actions from the pill ----------------------------------------------------------------------------------------

  const act = (action: VoiceAction): void => {
    switch (action.kind) {
      case 'toggle': toggle(); return;
      case 'stop': stopListening(); return;
      case 'cancel': cancel(); return;
      case 'edit': if (view.phase === 'review') edit(); return;
      case 'type': clearRing(); if (view.phase === 'listening' || view.phase === 'thinking') send({ cmd: 'cancel' }); update({ phase: 'idle', typing: true, draft: view.draft || '' }); host.interactive(true); host.focus(); return;
      case 'draft': update({ draft: action.text.slice(0, 8000) }); return;
      case 'send': {
        if (view.phase === 'review') { clearRing(); void dispatch(view.transcript); return; }
        if (!view.typing) return;
        const utterance = parseUtterance(view.draft);
        if (utterance.kind === 'status') { update({ typing: false, draft: '' }); void answerStatus(utterance.asks); return; }
        if (utterance.kind === 'about') { update({ typing: false, draft: '' }); void answerAbout(utterance.asks); return; }
        if (utterance.kind === 'say' && utterance.newJob) stick(NEW_JOB);
        void dispatch(utterance.kind === 'say' ? utterance.text : view.draft);
        return;
      }
      case 'target': {
        const target = view.targets.find((entry) => entry.id === action.id);
        if (target) stick(target);
        return;
      }
      case 'answer': {
        const card = view.card;
        if (!card) return;
        update({ card: null, activity: { job: card.job, state: 'working', since: now() } });
        engine.answer(card.threadId, card.requestId, { [card.questionId]: card.multiSelect ? [action.value] : action.value }).catch((error: unknown) => {
          update({ notice: { text: message(error), tone: 'error' } });
        });
        return;
      }
      case 'open': {
        const threadId = view.card?.threadId ?? (view.target.kind === 'job' ? view.target.threadId : undefined);
        if (view.elsewhere?.link) host.openLink(view.elsewhere.link);
        else if (threadId) host.openJob(threadId);
        return;
      }
      case 'mute': update({ muted: !view.muted }); if (!view.muted) return; hush(); return;
      case 'hush': hush(); return;
      case 'dismiss': cancel(); hush(); update({ shown: false, caption: null, notice: null, elsewhere: null }); hovered = false; host.hide(); return;
      case 'fix':
        if (action.what === 'start-bot') { update({ notice: { text: 'Starting Serra…', tone: 'info' } }); engine.startBot().then(() => update({ notice: null }), (error: unknown) => update({ notice: { text: message(error), tone: 'error' } })); return; }
        host.openSettings(action.what);
        return;
    }
  };

  return {
    voices: async () => {
      // A helper that gave up won't answer: keep the last list rather than make Settings wait.
      if (!helper || (!view.available && voiceList.length)) return voiceList;
      return await new Promise<VoiceOption[]>((resolve) => {
        const done = (list: VoiceOption[]): void => { clearTimeout(timer); resolve(list); };
        const timer = setTimeout(() => { const at = voiceWaiters.indexOf(done); if (at >= 0) voiceWaiters.splice(at, 1); resolve(voiceList); }, 3000);
        voiceWaiters.push(done);
        send({ cmd: 'voices' });
      });
    },
    useVoice: (id) => { chosenVoice = id; send({ cmd: 'voice', id }); },
    preview: (id) => {
      if (speaking || view.phase === 'listening') return;
      send({ cmd: 'speak', id: `preview-${now()}`, text: lines.sample(), ...(id ? { voice: id } : {}) });
    },
    hotkeyChanged: (hotkey) => update({ hotkey }),
    handlers: {
      view: () => ({ ...view }),
      act,
      hover: (inside) => {
        hovered = inside === true;
        host.interactive(hovered || view.typing);
        if (hovered && hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
        if (!hovered) settle();
      },
    },
    toggle,
    profileChanged: () => {
      generation += 1;
      identity = null;
      clearRing();
      if (view.phase === 'listening' || view.phase === 'thinking') send({ cmd: 'cancel' });
      hush();
      watched.clear();
      sticky = null;
      const midTurn = view.phase !== 'idle' || view.typing;
      update({ phase: 'idle', transcript: '', ring: null, typing: false, draft: '', card: null, elsewhere: null, activity: null, target: NEW_JOB, targets: [NEW_JOB], notice: midTurn ? { text: 'Profile changed. Say it again.', tone: 'info' } : null });
      // The picker is read again when the bubble next shows.
      if (view.shown) void refreshTargets();
    },
    close: () => {
      clearInterval(ticker);
      clearRing();
      if (hideTimer) clearTimeout(hideTimer);
      helper?.close();
    },
  };
};
