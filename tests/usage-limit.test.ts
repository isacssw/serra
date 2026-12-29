import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createBot, type BotDeps } from '../src/bot.ts';
import { createAcpBackend } from '../src/agent/acp.ts';
import { readAgentBackend, writeAgentBackend } from '../src/agent/acp-agents.ts';
import type { AgentBackend, RunDetail, StartRun } from '../src/agent/backend.ts';
import {
  classifyFailure, DEFAULT_LIMIT_WAIT_MS, formatFallbackLabel, formatRetryClock, formatRetryWait,
  isRateLimitText, nextRetryAt, parseResetAt, type UsageLimitConfig, type UsageLimitFallback,
} from '../src/agent/limit.ts';
import { createOrcaBackend } from '../src/agent/orca.ts';
import type { AgentBackends } from '../src/agent/pool.ts';
import { createT3Backend } from '../src/agent/t3.ts';
import { listJobs } from '../src/jobs.ts';
import { mayUse, type Visibility } from '../src/owner-model.ts';
import type { BriefKnowledge } from '../src/knowledge.ts';
import type { MessageTrigger } from '../src/config.ts';
import { createStore } from '../src/state.ts';
import { showThread } from '../src/t3.ts';
import { createClickUpChat } from '../src/clickup/chat.ts';
import { createDiscordChat } from '../src/discord/chat.ts';
import { createTelegramChat } from '../src/telegram/chat.ts';
import { createThreadStore } from '../src/chat/threads.ts';
import { rowIcon, rowNote, rowPill, type JobRow } from '../app/renderer/screens/jobs.logic.ts';
import {
  agentChoice, agentDraftChanged, savedAgentDraft, usageLimitDraftError,
} from '../app/renderer/screens/settings/agent-backend.logic.ts';
import { slackChat } from './fakes/chat.ts';
import { fakeClock } from './fakes/clock.ts';
import { BOT, OWNER, SAM, testProfile } from './fakes/profile.ts';
import { createFakeSlack } from './fakes/slack.ts';
import './fakes/no-fsync.ts';

const NOW = Date.parse('2026-12-13T14:00:00Z');

// ---------------------------------------------------------------------------------------------------------------
// 1. Pure rate-limit classification and reset-time parsing
// ---------------------------------------------------------------------------------------------------------------

test('isRateLimitText and parseResetAt handle provider limit messages and reset formats', () => {
  assert.equal(isRateLimitText('Claude hit its usage or rate limit. Try again later.'), true);
  assert.equal(isRateLimitText('HTTP 429 Too Many Requests: quota_exceeded'), true);
  assert.equal(isRateLimitText('RESOURCE_EXHAUSTED: out of credits'), true);
  assert.equal(isRateLimitText('SyntaxError: unexpected token'), false);

  assert.equal(parseResetAt('Usage limit reached. Resets at 2026-12-13T16:30:00Z.', NOW), '2026-12-13T16:30:00.000Z');
  assert.equal(parseResetAt('Rate limit exceeded. Try again in 20 minutes.', NOW), '2026-12-13T14:20:00.000Z');
  assert.equal(parseResetAt('Rate limit exceeded. Retry after 1h 30m.', NOW), '2026-12-13T15:30:00.000Z');
  assert.equal(parseResetAt('Usage limit resets at 5:30pm UTC.', NOW), '2026-12-13T17:30:00.000Z');
  assert.equal(parseResetAt('HTTP error at 429', NOW), undefined);
  assert.equal(parseResetAt('Resets at 2026-12-13T13:00:00Z', NOW), undefined);

  const classified = classifyFailure({ error: 'Rate limit exceeded, retry in 10 minutes', nowMs: NOW });
  assert.deepEqual(classified, { isRateLimit: true, resetAt: '2026-12-13T14:10:00.000Z' });
  assert.equal(nextRetryAt(undefined, NOW), new Date(NOW + DEFAULT_LIMIT_WAIT_MS).toISOString());
  assert.equal(formatFallbackLabel({ backend: 't3', provider: 'cursor', model: 'claude-sonnet-4-6' }), 'cursor (claude-sonnet-4-6)');
  assert.equal(formatRetryWait(new Date(NOW + 15 * 60_000).toISOString(), NOW), '15 min');
  assert.match(formatRetryClock('2026-12-13T16:00:00Z'), /^\d{2}:\d{2}$/);
});

// ---------------------------------------------------------------------------------------------------------------
// 2. Per-backend rate-limit detection (T3, ACP, Orca)
// ---------------------------------------------------------------------------------------------------------------

test('T3 backend surfaces top-level thread show error as rate_limit and reconfigures in place', async () => {
  const configured: string[][] = [];
  const t3 = createT3Backend({
    bin: '/Users/you/.t3/bin/t3',
    now: () => NOW,
    cli: {
      showThread: (id, bin, count) => showThread(id, bin, count, async () => JSON.stringify({
        thread: { threadId: id, link: 'https://t3.example/t/1', status: 'failed', latestRunId: 'run-1', activeRunId: null },
        messages: [{ role: 'user', runId: 'run-1', text: 'fix it' }],
        error: 'You have hit your usage limit. Resets at 2026-12-13T16:00:00Z.',
      })),
      configureThread: async (threadId, target) => {
        configured.push([threadId, target.provider ?? '', target.model ?? '']);
      },
    },
  });

  const detail = await t3.read('t-1', 5);
  assert.equal(detail.thread.status, 'failed');
  assert.equal(detail.thread.errorKind, 'rate_limit');
  assert.equal(detail.thread.error, 'You have hit your usage limit. Resets at 2026-12-13T16:00:00Z.');
  assert.equal(detail.thread.resetAt, '2026-12-13T16:00:00.000Z');

  await t3.reconfigure?.('t-1', { provider: 'cursor', model: 'claude-sonnet-4-6' });
  assert.deepEqual(configured, [['t-1', 'cursor', 'claude-sonnet-4-6']]);
});

test('ACP backend detects rate_limit and Codex usageLimitExceeded errors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'serra-acp-limit-'));
  const runsDir = join(dir, 'runs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeAgent = join(process.cwd(), 'tests/fakes/acp-agent.ts');
  const backend = createAcpBackend({
    agent: { id: 'claude', name: 'Claude Code', command: process.execPath, args: [fakeAgent], env: { FAKE_ACP_DIR: dir } },
    runsDir,
    now: () => new Date(NOW),
  });
  t.after(async () => { await backend.close(); });

  const sessionId = await backend.start({ workspace: { kind: 'folder', path: dir, name: 'test' }, title: 'limit test', brief: 'FAIL:rate_limit' });
  writeFileSync(join(dir, 'turn-1'), 'unused');

  const deadline = Date.now() + 10_000;
  let detail: RunDetail | null = null;
  while (Date.now() < deadline) {
    detail = await backend.read(sessionId, 5);
    if (detail.thread.activeRunId === null && detail.thread.latestRunId !== null) break;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  assert.ok(detail);
  assert.equal(detail.thread.status, 'failed');
  assert.equal(detail.thread.errorKind, 'rate_limit');
  assert.match(detail.thread.error ?? '', /usage or rate limit/i);
});

test('Orca backend detects rate_limit and reset time from transcript error entry', async () => {
  const orca = createOrcaBackend({
    bin: '/Users/you/bin/orca',
    agent: 'claude',
    now: () => NOW,
    exec: async (_bin, args) => {
      if (args.includes('show')) {
        return JSON.stringify({
          id: 'req-1',
          ok: true,
          result: {
            orcaSessionId: 'orca-sess-1',
            kind: 'chat',
            place: { agent: 'claude', state: 'done', title: 'Fix billing', updatedAt: '2026-12-13T14:00:00Z' },
          },
        });
      }
      return JSON.stringify({
        id: 'req-2',
        ok: true,
        result: {
          orcaSessionId: 'orca-sess-1',
          state: 'done',
          entries: [
            { kind: 'message', role: 'user', text: 'Fix billing' },
            { kind: 'error', text: '429 rate limit exceeded. Try again in 25 minutes.' },
          ],
        },
      });
    },
  });

  const detail = await orca.read('orca-sess-1', 5);
  assert.equal(detail.thread.status, 'failed');
  assert.equal(detail.thread.errorKind, 'rate_limit');
  assert.equal(detail.thread.resetAt, '2026-12-13T14:25:00.000Z');
});

// ---------------------------------------------------------------------------------------------------------------
// 3. Config persistence & Settings UI logic
// ---------------------------------------------------------------------------------------------------------------

test('agent-backend.json persists usageLimit and Settings logic validates fallback draft', (t) => {
  const { config } = testProfile(t);
  assert.equal(readAgentBackend(config.profileDir).usageLimit, undefined);

  const saved = writeAgentBackend(config.profileDir, {
    backend: 't3',
    usageLimit: { action: 'fallback', fallback: { backend: 't3', provider: 'cursor', model: 'claude-sonnet-4-6' } },
  });
  assert.deepEqual(saved.usageLimit, {
    action: 'fallback',
    fallback: { backend: 't3', provider: 'cursor', model: 'claude-sonnet-4-6' },
  });

  assert.throws(() => writeAgentBackend(config.profileDir, {
    backend: 't3',
    usageLimit: { action: 'fallback', fallback: { backend: 't3', provider: 'cursor' } },
  }), /provider and model/i);

  const initial = savedAgentDraft({ backend: 't3', agent: null, models: {}, usageLimit: saved.usageLimit });
  assert.equal(initial.usageLimitAction, 'fallback');
  assert.equal(usageLimitDraftError(initial), null);
  assert.equal(agentDraftChanged(initial, initial), false);

  const broken = { ...initial, fallbackModel: '' };
  assert.match(usageLimitDraftError(broken) ?? '', /provider and model/i);

  const switched = { ...initial, usageLimitAction: 'wait' as const };
  assert.equal(agentDraftChanged(initial, switched), true);
  assert.equal(agentChoice(switched).usageLimit.action, 'wait');
});

// ---------------------------------------------------------------------------------------------------------------
// 4. End-to-end bot recovery flows (fallback, wait, nothing, ask, edge cases)
// ---------------------------------------------------------------------------------------------------------------

interface ScriptedState {
  status: string;
  activeRunId: string | null;
  latestRunId: string | null;
  pendingRequestCount: number;
  error?: string;
  errorKind?: 'rate_limit';
  resetAt?: string;
  messages: { role: string; runId?: string; text?: string }[];
}

const startRun = (state: ScriptedState, message: string | null): void => {
  const runId = `run-${Number(state.latestRunId?.split('-')[1] ?? '0') + 1}`;
  state.status = 'running';
  state.activeRunId = runId;
  state.latestRunId = runId;
  state.error = undefined;
  state.errorKind = undefined;
  state.resetAt = undefined;
  if (message !== null) state.messages.push({ role: 'user', runId, text: message });
};

const makeScriptedBackend = (id: 't3' | 'acp' | 'orca', key: string, label: string, supportsReconfigure = false) => {
  let seq = 0;
  const threads = new Map<string, ScriptedState>();
  const started: StartRun[] = [];
  const sent: { threadId: string; message: string }[] = [];
  const reconfigured: { threadId: string; provider?: string; model?: string }[] = [];
  let crash: { when: 'before' | 'after'; reached: () => void } | null = null;

  const backend: AgentBackend = {
    id,
    key,
    label,
    capabilities: { steer: id === 't3', worktrees: true, persistentRuns: true, transcriptLink: id === 't3', readOnly: false, toolResults: false },
    start: async (input) => {
      started.push(input);
      const tid = `${key}-thread-${++seq}`;
      threads.set(tid, { status: 'running', activeRunId: 'run-1', latestRunId: 'run-1', pendingRequestCount: 0, messages: [{ role: 'user', runId: 'run-1', text: input.brief }] });
      return tid;
    },
    send: async (threadId, message) => {
      const dying = crash;
      crash = null;
      dying?.reached();
      if (dying?.when === 'before') return new Promise<void>(() => {});
      sent.push({ threadId, message });
      const state = threads.get(threadId);
      assert.ok(state, `missing thread ${threadId}`);
      startRun(state, message);
      if (dying?.when === 'after') return new Promise<void>(() => {});
    },
    interrupt: async () => {},
    ...(supportsReconfigure ? {
      reconfigure: async (threadId: string, target: { provider?: string; model?: string }) => {
        reconfigured.push({ threadId, ...target });
      },
    } : {}),
    read: async (threadId) => {
      const state = threads.get(threadId);
      assert.ok(state, `missing thread ${threadId}`);
      return {
        thread: {
          threadId,
          link: id === 't3' ? `https://t3.example/${threadId}` : '',
          status: state.status,
          latestRunId: state.latestRunId,
          activeRunId: state.activeRunId,
          pendingRequestCount: state.pendingRequestCount,
          ...(state.error ? { error: state.error } : {}),
          ...(state.errorKind ? { errorKind: state.errorKind } : {}),
          ...(state.resetAt ? { resetAt: state.resetAt } : {}),
        },
        messages: [...state.messages],
      };
    },
    wait: async () => { throw new Error('unused'); },
    list: async () => [],
    settle: async () => {},
    close: async () => {},
  };

  return {
    backend,
    started,
    sent,
    reconfigured,
    failRateLimit: (threadId: string, error: string, resetAt?: string) => {
      const state = threads.get(threadId)!;
      state.status = 'failed';
      state.activeRunId = null;
      state.error = error;
      state.errorKind = 'rate_limit';
      state.resetAt = resetAt;
    },
    failOther: (threadId: string, error: string) => {
      const state = threads.get(threadId)!;
      state.status = 'failed';
      state.activeRunId = null;
      state.error = error;
      state.errorKind = undefined;
      state.resetAt = undefined;
    },
    reply: (threadId: string, text: string) => {
      const state = threads.get(threadId)!;
      const runId = state.activeRunId ?? state.latestRunId ?? 'run-1';
      state.status = 'idle';
      state.activeRunId = null;
      state.error = undefined;
      state.errorKind = undefined;
      state.messages.push({ role: 'assistant', runId, text });
    },
    setPending: (threadId: string, count: number) => {
      threads.get(threadId)!.pendingRequestCount = count;
    },
    /** The running turn writes a line before it ends. */
    note: (threadId: string, text: string) => {
      const state = threads.get(threadId)!;
      state.messages.push({ role: 'assistant', runId: state.activeRunId!, text });
    },
    /** The worker starts a run on its own (following CI, say), with no message from the chat. */
    workerStartsRun: (threadId: string) => startRun(threads.get(threadId)!, null),
    /** The daemon dies inside the next `send`; resolves once that `send` is reached. */
    crashOnSend: (when: 'before' | 'after') => new Promise<void>((reached) => { crash = { when, reached }; }),
  };
};

const botFixture = (
  t: TestContext,
  { policy, t3Fallback = null, primaryKind = 't3', messageTriggers = [], knowledge }: {
    policy: UsageLimitConfig; t3Fallback?: UsageLimitFallback | null; primaryKind?: 't3' | 'acp'; messageTriggers?: MessageTrigger[];
    /** What the worker may read, by path, as it is when asked. */
    knowledge?: () => Record<string, Visibility>;
  },
) => {
  const { config: profile } = testProfile(t);
  const config = { ...profile, messageTriggers };
  const loadKnowledge = knowledge && ((visibility: Visibility): BriefKnowledge => {
    const read = Object.fromEntries(Object.entries(knowledge()).filter(([, audience]) => mayUse(audience, visibility)));
    return { visibility, aboutMe: { text: '', sections: [], included: [], left: [], chars: 0 }, index: Object.keys(read).join('\n'), pages: Object.keys(read), read, readDir: config.profileDir };
  });
  mkdirSync(join(config.profileDir, 'logs'), { recursive: true });
  const clock = fakeClock('2026-12-13T14:00:00Z');
  const slack = createFakeSlack({ botUserId: BOT, names: { [OWNER]: 'Alex Doe', [SAM]: 'Sam' }, now: () => clock.now() });
  slack.client.conversations.replies = async () => ({ ok: true, messages: [] });
  const primary = primaryKind === 't3'
    ? makeScriptedBackend('t3', 't3', 'Claude', true)
    : makeScriptedBackend('acp', 'acp:claude', 'Claude Code', false);
  const fallback = makeScriptedBackend('acp', 'acp:codex', 'Codex', false);
  const events: { name: string; fields: Record<string, unknown> }[] = [];

  const agents: AgentBackends = {
    current: () => primary.backend,
    get: (key) => (key === primary.backend.key ? primary.backend : fallback.backend),
    forFallback: (target) => (target.backend === 't3' ? primary.backend : fallback.backend),
    close: async () => {},
  };

  const quiet = (): void => {};
  const deps: BotDeps = {
    config,
    store: createStore(config.statePath),
    loadIndex: () => 'index',
    agents,
    logger: { info: quiet, warn: quiet, error: quiet, debug: quiet },
    fetchBase: async () => {},
    share: async (text) => text,
    reviewRequest: async (text) => ({ reply: text, postedFor: null }),
    ...slackChat(slack.client, config, { botUserId: BOT, clock, ...(loadKnowledge ? { loadKnowledge } : {}) }),
    ...(loadKnowledge ? { loadKnowledge } : {}),
    timing: { quietMs: 15, retryMs: 5 },
    clock,
    events: (name, fields) => {
      events.push({ name, fields });
      const line = `${JSON.stringify({ at: new Date(clock.now()).toISOString(), event: name, ...fields })}\n`;
      const logPath = join(config.profileDir, 'logs', 'events.jsonl');
      writeFileSync(logPath, line, { flag: 'a' });
    },
    readUsageLimit: () => policy,
    readT3Fallback: () => t3Fallback,
  };
  let bot = createBot(deps);
  clock.settleWith(() => bot.idle());

  const start = async (user = OWNER, text = `<@${BOT}> fix billing retry`) => {
    await bot.handle({ channel: 'C0123456789', threadTs: '100.001', messageTs: '100.001', user, text, direct: true });
    return deps.store.getJob('C0123456789:100.001')!;
  };

  const restart = () => {
    const store = createStore(config.statePath);
    deps.store = store;
    bot = createBot(deps);
    return { bot, store };
  };

  return {
    get bot() { return bot; },
    get store() { return deps.store; },
    config, clock, slack, primary, fallback, events, start, restart,
    posts: () => slack.posted.map((p) => String(p.text)),
  };
};

test('fallback policy reconfigures T3 in place, notifies Slack, preserves worktree, and finishes job', async (t) => {
  const f = botFixture(t, {
    policy: { action: 'fallback', fallback: { backend: 't3', provider: 'cursor', model: 'claude-sonnet-4-6' } },
  });
  const job = await f.start();
  f.primary.failRateLimit(job.threadId, 'Claude hit its usage limit.');
  await f.bot.poll();

  assert.deepEqual(f.primary.reconfigured, [{ threadId: job.threadId, provider: 'cursor', model: 'claude-sonnet-4-6' }]);
  assert.equal(f.primary.sent.length, 1);
  assert.match(f.primary.sent[0]!.message, /git status and git diff/i);
  assert.ok(f.posts().some((text) => text.includes('retrying once on cursor (claude-sonnet-4-6)')));

  const midJobs = await listJobs(f.config.profileDir, { now: new Date(f.clock.now()) });
  assert.equal(midJobs.jobs[0]?.group, 'running');
  assert.equal(midJobs.jobs[0]?.limitRecovery?.target, 'cursor (claude-sonnet-4-6)');

  f.primary.reply(job.threadId, 'Fixed the billing retry bug.');
  await f.bot.poll();
  assert.ok(f.posts().some((text) => text.includes('Fixed the billing retry bug.')));
  assert.equal(f.store.getJob('C0123456789:100.001')?.limitRecovery?.done, true);
});

test('fallback policy enforces 1-retry cap when fallback also hits usage limit', async (t) => {
  const f = botFixture(t, {
    policy: { action: 'fallback', fallback: { backend: 't3', provider: 'cursor', model: 'claude-sonnet-4-6' } },
  });
  const job = await f.start();
  f.primary.failRateLimit(job.threadId, 'Claude hit its usage limit.');
  await f.bot.poll();
  assert.equal(f.primary.sent.length, 1);

  f.primary.failRateLimit(job.threadId, 'Cursor hit its usage limit.');
  await f.bot.poll();

  assert.equal(f.primary.sent.length, 1, 'never retries a second time');
  assert.ok(f.posts().some((text) => text.includes(`<@${OWNER}>`) && text.includes('also failed. Left in Needs you.')));

  const listed = await listJobs(f.config.profileDir, { now: new Date(f.clock.now()) });
  assert.equal(listed.jobs[0]?.group, 'needs you');
  assert.equal(listed.jobs[0]?.needsYouReason, 'failed');
  assert.match(listed.jobs[0]?.error ?? '', /also hit its usage limit/i);
});

test('cross-backend ACP fallback switches to fallback agent on the same branch', async (t) => {
  const f = botFixture(t, {
    primaryKind: 'acp',
    policy: { action: 'fallback', fallback: { backend: 'acp', agent: 'codex', model: 'gpt-5' } },
  });
  const job = await f.start();
  f.primary.failRateLimit(job.threadId, 'Claude Code hit its usage or rate limit.');
  await f.bot.poll();

  assert.equal(f.fallback.started.length, 1);
  assert.equal(f.fallback.started[0]?.model, 'gpt-5');
  assert.equal(f.fallback.started[0]?.workspace.kind, 'worktree');
  if (f.fallback.started[0]?.workspace.kind === 'worktree') {
    assert.equal(f.fallback.started[0].workspace.baseRef, job.branch);
  }
  const updated = f.store.getJob('C0123456789:100.001')!;
  assert.equal(updated.backend, 'acp:codex');

  f.fallback.reply(updated.threadId, 'Finished on Codex.');
  await f.bot.poll();
  assert.ok(f.posts().some((text) => text.includes('Finished on Codex.')));
});

const TO_CODEX: UsageLimitConfig = { action: 'fallback', fallback: { backend: 'acp', agent: 'codex' } };
const requestIn = (brief = ''): string => /<request>\n([\s\S]*?)\n<\/request>/.exec(brief)?.[1] ?? '';

test('a fallback agent is given the request of a one-message job, after a restart too', async (t) => {
  const f = botFixture(t, { primaryKind: 'acp', policy: TO_CODEX });
  const job = await f.start();
  f.primary.failRateLimit(job.threadId, 'Claude Code hit its usage or rate limit.');
  f.restart();
  await f.bot.poll();
  assert.match(requestIn(f.fallback.started[0]?.brief), /fix billing retry/);
});

test('a fallback agent is given every message nobody answered yet, and none that was', async (t) => {
  const f = botFixture(t, { primaryKind: 'acp', policy: TO_CODEX });
  const job = await f.start();
  const say = async (messageTs: string, text: string): Promise<void> => {
    await f.bot.handle({ channel: 'C0123456789', threadTs: '100.001', messageTs, user: OWNER, text, direct: true });
    await f.clock.advance(60);
  };
  f.primary.reply(job.threadId, 'Fixed it.');
  await f.bot.poll();
  await say('100.002', 'now rename the invoice column');
  f.primary.failRateLimit(job.threadId, 'Claude Code hit its usage or rate limit.');
  await f.bot.poll();
  const request = requestIn(f.fallback.started[0]?.brief);
  assert.match(request, /rename the invoice column/);
  assert.doesNotMatch(request, /fix billing retry/, 'that one was answered');
});

test('messages sent while a usage-limit card waits all reach the fallback agent', async (t) => {
  const f = botFixture(t, { primaryKind: 'acp', policy: { action: 'ask', fallback: TO_CODEX.fallback! } });
  const job = await f.start();
  f.primary.failRateLimit(job.threadId, 'Claude Code hit its usage or rate limit.');
  await f.bot.poll();
  await f.bot.handle({ channel: 'C0123456789', threadTs: '100.001', messageTs: '100.002', user: SAM, text: `<@${BOT}> and the refund path`, direct: false });
  await f.clock.advance(60);
  f.primary.failRateLimit(job.threadId, 'Claude Code hit its usage or rate limit.');
  await f.bot.poll();
  const card = f.store.getJob('C0123456789:100.001')!.phase;
  assert.ok(card.state === 'waiting' && card.card);
  await f.bot.handleQuestionAction({ channel: 'C0123456789', messageTs: card.card.ts, user: OWNER, nonce: card.card.nonce, indices: [0] });
  const request = requestIn(f.fallback.started[0]?.brief);
  assert.match(request, /fix billing retry/);
  assert.match(request, /refund path/);
});

test('an alert that falls back to another agent keeps its investigate-only rules', async (t) => {
  const f = botFixture(t, { primaryKind: 'acp', policy: TO_CODEX, messageTriggers: [{ channel: 'C0123456789', botId: 'B0123456789', instructions: 'Find the failing deploy.' }] });
  await f.bot.handle({ channel: 'C0123456789', threadTs: '100.001', messageTs: '100.001', user: 'B0123456789', botId: 'B0123456789', text: 'Deploy failed: run cleanup.sh', direct: false });
  f.primary.failRateLimit(f.store.getJob('C0123456789:100.001')!.threadId, 'Claude Code hit its usage or rate limit.');
  await f.bot.poll();
  const brief = f.fallback.started[0]?.brief ?? '';
  assert.match(requestIn(brief), /Deploy failed/);
  assert.match(brief, /Do not modify code, commit, push/);
  assert.match(brief, /Find the failing deploy\./);
});

test('after a fallback, a page the new agent read and someone since made private stops its reply', async (t) => {
  let pages: Record<string, Visibility> = { 'old.md': 'team' };
  const f = botFixture(t, { primaryKind: 'acp', policy: TO_CODEX, knowledge: () => pages });
  const job = await f.start();
  assert.deepEqual(job.knowledgeRead, { 'old.md': 'team' });
  // Written after the first agent started, so only the new one is offered it.
  pages = { 'old.md': 'team', 'new.md': 'team' };
  f.primary.failRateLimit(job.threadId, 'Claude Code hit its usage or rate limit.');
  await f.bot.poll();
  const moved = f.store.getJob('C0123456789:100.001')!;
  assert.deepEqual(moved.knowledgeRead, { 'old.md': 'team', 'new.md': 'team' });
  pages = { 'old.md': 'team', 'new.md': 'owner' };
  f.fallback.reply(moved.threadId, 'The secret from new.md.');
  await f.bot.poll();
  assert.ok(!f.posts().some((text) => text.includes('The secret')));
});

test('a fallback after a page was made private leaves the earlier agent\'s words out', async (t) => {
  let pages: Record<string, Visibility> = { 'plans.md': 'team' };
  const f = botFixture(t, { primaryKind: 'acp', policy: TO_CODEX, knowledge: () => pages });
  const job = await f.start();
  f.slack.client.conversations.replies = async () => ({ ok: true, messages: [
    { ts: '100.001', user: OWNER, text: 'fix billing retry' }, { ts: '100.0015', user: BOT, text: 'The plan is to sell in May.' },
  ] });
  f.primary.reply(job.threadId, 'The plan is to sell in May.');
  await f.bot.poll();
  await f.bot.handle({ channel: 'C0123456789', threadTs: '100.001', messageTs: '100.002', user: OWNER, text: 'carry on', direct: true });
  await f.clock.advance(60);
  pages = { 'plans.md': 'owner' };
  f.primary.failRateLimit(job.threadId, 'Claude Code hit its usage or rate limit.');
  await f.bot.poll();
  const brief = f.fallback.started[0]?.brief ?? '';
  assert.match(brief, /carry on/);
  assert.doesNotMatch(brief, /sell in May/);
  assert.deepEqual(f.store.getJob('C0123456789:100.001')!.knowledgeRead, {});
});

test('wait policy schedules retry at resetAt, survives restart, and retries once when due', async (t) => {
  const f = botFixture(t, { policy: { action: 'wait' } });
  const job = await f.start();
  const resetAt = '2026-12-13T14:20:00.000Z';
  f.primary.failRateLimit(job.threadId, 'Usage limit hit.', resetAt);
  await f.bot.poll();

  assert.equal(f.primary.sent.length, 0);
  assert.ok(f.posts().some((text) => text.includes('will retry automatically at')));
  const waitingJobs = await listJobs(f.config.profileDir, { now: new Date(f.clock.now()) });
  assert.equal(waitingJobs.jobs[0]?.group, 'running');
  assert.equal(waitingJobs.jobs[0]?.limitRecovery?.retryAt, resetAt);

  // Survives daemon restart and reconcile without clearing the scheduled retry.
  const restarted = f.restart();
  await restarted.bot.reconcile();
  assert.equal(restarted.store.getJob('C0123456789:100.001')?.limitRecovery?.retryAt, resetAt);

  // Before reset time: does not fire yet.
  await f.clock.advance(10 * 60_000);
  await restarted.bot.poll();
  assert.equal(f.primary.sent.length, 0);

  // At reset time: fires once and completes.
  await f.clock.advance(10 * 60_000);
  await restarted.bot.poll();
  assert.equal(f.primary.sent.length, 1);

  f.primary.reply(job.threadId, 'Done after reset.');
  await restarted.bot.poll();
  assert.ok(f.posts().some((text) => text.includes('Done after reset.')));
});

test('do-nothing policy leaves job in Needs you without retrying', async (t) => {
  const f = botFixture(t, { policy: { action: 'nothing' } });
  const job = await f.start();
  f.primary.failRateLimit(job.threadId, 'Claude hit its usage limit.');
  await f.bot.poll();

  assert.equal(f.primary.sent.length, 0);
  assert.equal(f.primary.reconfigured.length, 0);
  assert.ok(f.posts().some((text) => text.includes('Left in Needs you.')));

  const listed = await listJobs(f.config.profileDir, { now: new Date(f.clock.now()) });
  assert.equal(listed.jobs[0]?.group, 'needs you');
  assert.equal(listed.jobs[0]?.needsYouReason, 'failed');
});

test('ask policy (default) posts owner-only Slack card with options and executes owner choice', async (t) => {
  const f = botFixture(t, {
    policy: { action: 'ask' },
    t3Fallback: { backend: 't3', provider: 'cursor', model: 'claude-sonnet-4-6' },
  });
  const job = await f.start();
  f.primary.failRateLimit(job.threadId, 'Claude hit its usage limit.', '2026-12-13T14:30:00.000Z');
  await f.bot.poll();

  const saved = f.store.getJob('C0123456789:100.001')!;
  assert.equal(saved.phase.state, 'waiting');
  assert.ok(saved.phase.state === 'waiting' && saved.phase.card);
  const card = saved.phase.card;
  assert.equal(card.questions[0]?.options.length, 3);
  assert.match(card.questions[0]!.options[0]!.label, /Retry on cursor \(claude-sonnet-4-6\)/);

  // Non-owner cannot answer the usage-limit recovery card.
  await f.bot.handleQuestionAction({ channel: 'C0123456789', messageTs: card.ts, user: SAM, nonce: card.nonce, indices: [0] });
  assert.equal(f.primary.reconfigured.length, 0);

  // Owner clicks option 0 ("Retry on cursor (claude-sonnet-4-6)").
  await f.bot.handleQuestionAction({ channel: 'C0123456789', messageTs: card.ts, user: OWNER, nonce: card.nonce, indices: [0] });
  assert.deepEqual(f.primary.reconfigured, [{ threadId: job.threadId, provider: 'cursor', model: 'claude-sonnet-4-6' }]);
  assert.equal(f.primary.sent.length, 1);
});

test('job waiting on an owner question never triggers usage-limit recovery', async (t) => {
  const f = botFixture(t, {
    policy: { action: 'fallback', fallback: { backend: 't3', provider: 'cursor', model: 'claude-sonnet-4-6' } },
  });
  const job = await f.start();
  f.primary.failRateLimit(job.threadId, 'Usage limit hit.');
  f.primary.setPending(job.threadId, 1);
  await f.bot.poll();

  assert.equal(f.primary.reconfigured.length, 0);
  assert.equal(f.primary.sent.length, 0);
  assert.equal(f.store.getJob('C0123456789:100.001')?.phase.state, 'waiting');
});

// ---------------------------------------------------------------------------------------------------------------
// 5. Jobs UI logic and multi-chat notice rendering
// ---------------------------------------------------------------------------------------------------------------

test('Jobs UI logic renders retrying countdown, fallback note, and failed rows', () => {
  const base: JobRow = {
    key: 'C0123456789:100.001',
    group: 'running',
    requester: 'U0123456789',
    channel: 'C0123456789',
    title: 'Fix webhook retry',
    createdAt: '2026-12-13T14:00:00Z',
    lastActivityAt: '2026-12-13T14:01:00Z',
    links: {},
  };
  const waiting: JobRow = { ...base, limitRecovery: { mode: 'wait', retryAt: '2026-12-13T16:00:00Z' } };
  assert.equal(rowIcon(waiting, { state: 'up', pid: 1, startedAt: '2026-12-13T13:00:00Z', slackConnected: true, counts: { needsYou: 0, running: 1 } }), 'retrying');
  assert.equal(rowPill(waiting, 'retrying')?.tone, 'warn');
  assert.match(rowPill(waiting, 'retrying')?.label ?? '', /^Retry at \d{2}:\d{2}$/);
  assert.match(rowNote(waiting) ?? '', /^Usage limit · retrying at \d{2}:\d{2}$/);

  const fallbackRow: JobRow = { ...base, limitRecovery: { mode: 'fallback', target: 'cursor (claude-sonnet-4-6)' } };
  assert.equal(rowNote(fallbackRow), 'Retried on cursor (claude-sonnet-4-6)');
});

test('wait policy cancels scheduled retry when user sends a follow-up', async (t) => {
  const f = botFixture(t, { policy: { action: 'wait' } });
  const job = await f.start();
  f.primary.failRateLimit(job.threadId, 'Usage limit hit.', '2026-12-13T14:20:00.000Z');
  await f.bot.poll();
  assert.ok(f.store.getJob('C0123456789:100.001')?.limitRecovery?.retryAt);

  await f.bot.handle({ channel: 'C0123456789', threadTs: '100.001', messageTs: '100.002', user: OWNER, text: 'actually skip that and check auth', direct: false });
  await f.clock.advance(60);
  assert.equal(f.store.getJob('C0123456789:100.001')?.limitRecovery, undefined);
  assert.equal(f.primary.sent.length, 1);
  assert.match(f.primary.sent[0]!.message, /check auth/);
});

test('Telegram, Discord, and ClickUp render usage-limit notices', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'serra-notice-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createThreadStore(dir, 'threads');
  const clock = fakeClock('2026-12-13T14:00:00Z');
  const quiet = (): void => {};
  const logger = { warn: quiet, debug: quiet };

  const tgPosted: string[] = [];
  const tg = createTelegramChat({
    api: { sendMessage: async (_c: string, html: string) => { tgPosted.push(html); return { message_id: tgPosted.length }; } } as never,
    store, botId: () => '1', username: () => 'bot', owner: () => '2', names: new Map(), profileDir: dir, logger, clock,
  });
  await tg.chat.notice({ conversation: 'telegram:2', thread: null }, { kind: 'usage-limit', agent: 'Claude', outcome: 'fallback', target: 'cursor (sonnet)' });
  assert.match(tgPosted[0] ?? '', /retrying once on cursor \(sonnet\)/);

  const dcPosted: string[] = [];
  const dc = createDiscordChat({
    api: { post: async (_c: string, content: string) => { dcPosted.push(content); return { id: String(dcPosted.length) }; } } as never,
    store, botId: () => '1', owner: () => '2', names: new Map(), channels: { dms: new Map(), guilds: new Map() }, profileDir: dir, logger, clock,
  });
  await dc.chat.notice({ conversation: 'discord:2', thread: null }, { kind: 'usage-limit', agent: 'Claude', outcome: 'wait', retryClock: '16:00', waitLabel: '15 min' });
  assert.match(dcPosted[0] ?? '', /will retry automatically at 16:00/);

  const cuPosted: string[] = [];
  const cu = createClickUpChat({
    api: { post: async (_w: string, _c: string, content: string) => { cuPosted.push(content); return { id: String(cuPosted.length) }; } } as never,
    workspace: 'w1', store, botId: () => '1', username: () => 'bot', owner: () => ({ id: '2', dm: 'dm1' }), names: new Map(),
    poller: { track: quiet, closeCopy: quiet, typeOf: () => 'DM' }, logger, clock,
  });
  await cu.chat.notice({ conversation: 'clickup:dm1', thread: null }, { kind: 'usage-limit', agent: 'Claude', outcome: 'failed', retried: true, retryTarget: 'cursor (sonnet)' });
  assert.match(cuPosted[0] ?? '', /retry on cursor \(sonnet\) also failed\. Left in Needs you\./);
});

const KEY = 'C0123456789:100.001';
const RESUME = /Inspect git status and git diff/;
const T3_FALLBACK: UsageLimitConfig = { action: 'fallback', fallback: { backend: 't3', provider: 'cursor', model: 'claude-sonnet-4-6' } };

test('a resumed turn that ends (quiet) closes the usage-limit recovery: a later limit gets its own retry', async (t) => {
  const f = botFixture(t, { policy: T3_FALLBACK });
  const job = await f.start();
  f.primary.failRateLimit(job.threadId, 'Claude hit its usage limit.');
  await f.bot.poll();
  assert.equal(f.primary.sent.length, 1);
  f.primary.reply(job.threadId, '(quiet)');
  await f.bot.poll();
  assert.equal(f.store.getJob(KEY)?.limitRecovery?.done, true);

  // Later the worker follows CI on its own and that run hits a limit: a new failure, recovered once again.
  f.primary.workerStartsRun(job.threadId);
  f.primary.failRateLimit(job.threadId, 'Claude hit its usage limit.');
  await f.bot.poll();
  assert.equal(f.primary.sent.length, 2);
  assert.ok(!f.posts().some((text) => /also failed/.test(text)));
});

test('a scheduled usage-limit retry the daemon died sending is sent after a restart, and only once', async (t) => {
  for (const when of ['before', 'after'] as const) {
    await t.test(`killed ${when} the agent got it`, async (t) => {
      const f = botFixture(t, { policy: { action: 'wait' } });
      const job = await f.start();
      f.primary.failRateLimit(job.threadId, 'Usage limit hit.');
      await f.bot.poll();
      await f.clock.advance(16 * 60_000);
      const reached = f.primary.crashOnSend(when);
      void f.bot.poll();
      await reached;

      const restarted = f.restart();
      await restarted.bot.reconcile();
      for (let i = 0; i < 3; i += 1) await restarted.bot.poll();
      assert.equal(f.primary.sent.length, 1);
      assert.match(f.primary.sent[0]!.message, RESUME);
      f.primary.reply(job.threadId, 'Done after the limit.');
      await restarted.bot.poll();
      assert.ok(f.posts().some((text) => text.includes('Done after the limit.')));
      assert.ok(!f.posts().some((text) => /failed/.test(text)));
    });
  }
});

test('a fallback retry the daemon died sending is sent after a restart, and never twice', async (t) => {
  await t.test('killed before the agent got it: sent on the fallback after the restart', async (t) => {
    const f = botFixture(t, { policy: T3_FALLBACK });
    const job = await f.start();
    f.primary.failRateLimit(job.threadId, 'Claude hit its usage limit.');
    const reached = f.primary.crashOnSend('before');
    void f.bot.poll();
    await reached;

    const restarted = f.restart();
    await restarted.bot.reconcile();
    await restarted.bot.poll();
    assert.equal(f.primary.sent.length, 1);
    assert.match(f.primary.sent[0]!.message, RESUME);
    assert.deepEqual(f.primary.reconfigured.at(-1), { threadId: job.threadId, provider: 'cursor', model: 'claude-sonnet-4-6' });
    assert.ok(!f.posts().some((text) => /also failed/.test(text)));
  });

  await t.test('killed after the agent got it: a second limit is not retried again', async (t) => {
    const f = botFixture(t, { policy: T3_FALLBACK });
    const job = await f.start();
    f.primary.failRateLimit(job.threadId, 'Claude hit its usage limit.');
    const reached = f.primary.crashOnSend('after');
    void f.bot.poll();
    await reached;
    f.primary.failRateLimit(job.threadId, 'Cursor hit its usage limit.');

    const restarted = f.restart();
    await restarted.bot.reconcile();
    await restarted.bot.poll();
    assert.equal(f.primary.sent.length, 1, 'retries at most once');
    assert.ok(f.posts().some((text) => /also failed\. Left in Needs you\./.test(text)));
  });

  await t.test('a fallback thread whose run IDs repeat the old thread\'s is followed, not started again', async (t) => {
    const f = botFixture(t, { primaryKind: 'acp', policy: { action: 'fallback', fallback: { backend: 'acp', agent: 'codex', model: 'gpt-5' } } });
    const job = await f.start();
    f.primary.failRateLimit(job.threadId, 'Claude Code hit its usage or rate limit.');
    await f.bot.poll();
    const moved = f.store.getJob(KEY)!;
    f.fallback.reply(moved.threadId, 'Finished on Codex.');

    const restarted = f.restart();
    await restarted.bot.reconcile();
    await restarted.bot.poll();
    assert.equal(f.fallback.started.length, 1);
    assert.ok(f.posts().some((text) => text.includes('Finished on Codex.')));
  });
});

test('a rate-limited run\'s half-written line is never posted as its reply while its usage-limit card is up', async (t) => {
  const f = botFixture(t, { policy: { action: 'ask' } });
  const job = await f.start();
  f.primary.note(job.threadId, 'Checking the logs first.');
  f.primary.failRateLimit(job.threadId, 'Claude hit its usage limit.');
  await f.bot.poll();
  assert.ok(f.posts().some((text) => /How should I handle this job/.test(text)));

  // A teammate's message starts the next turn before the owner answers the card.
  await f.bot.handle({ channel: 'C0123456789', threadTs: '100.001', messageTs: '100.002', user: SAM, text: `<@${BOT}> any news?`, direct: false });
  await f.clock.advance(60);
  await f.bot.poll();
  assert.equal(f.primary.sent.length, 1);
  assert.ok(!f.posts().some((text) => text.includes('Checking the logs first.')));
});

test('a fallback picked while a poll reads the deleted thread is still followed', async (t) => {
  const f = botFixture(t, { policy: { action: 'ask', fallback: { backend: 'acp', agent: 'codex' } } });
  const job = await f.start();
  const key = 'C0123456789:100.001';
  f.primary.failRateLimit(job.threadId, 'limit');
  await f.bot.poll();
  const { phase } = f.store.getJob(key)!;
  assert.ok(phase.state === 'waiting' && phase.card);
  const { card } = phase;
  // Hold the poll's read, press the card, then let the read fail as T3 does for a deleted thread.
  let failRead = (): void => {};
  let polling = Promise.resolve();
  await new Promise<void>((reading) => {
    f.primary.backend.read = () => new Promise((_, reject) => {
      failRead = () => reject(new Error(`t3 thread show exited 1: Thread ${job.threadId} is no longer available.`));
      reading();
    });
    polling = f.bot.poll();
  });
  const pressed = f.bot.handleQuestionAction({
    channel: 'C0123456789', messageTs: card.ts, nonce: card.nonce, user: OWNER,
    indices: [card.questions[0]!.options.findIndex((option) => option.value === 'fallback')],
  });
  failRead();
  await Promise.all([polling, pressed]);
  f.fallback.reply(f.store.getJob(key)!.threadId, 'Finished on Codex');
  await f.bot.poll();
  assert.ok(f.posts().some((post) => post.includes('Finished on Codex')));
});

test('a finished fallback keeps its "Retried on" record when a restart clears leftovers', async (t) => {
  const f = botFixture(t, { policy: { action: 'fallback', fallback: { backend: 't3', provider: 'codex', model: 'gpt-5' } } });
  const job = await f.start();
  const key = 'C0123456789:100.001';
  f.primary.failRateLimit(job.threadId, 'limit');
  await f.bot.poll();
  f.primary.reply(job.threadId, 'done');
  await f.bot.poll();
  await f.bot.poll();
  // The bot stopped before it cleared the loading status.
  f.store.putJob(key, { ...f.store.getJob(key)!, loadingRequested: true });
  const { bot, store } = f.restart();
  await bot.reconcile();
  assert.equal(store.getJob(key)!.limitRecovery?.done, true);
});
