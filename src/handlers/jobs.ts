// Jobs screen (APP-12), on APP-7's read service and worktree cleanup. Only parses input and calls `src/`.
import { join } from 'node:path';
import { orcaView, readAgentBackend } from '../agent/acp-agents.ts';
import { capyBackendFor, type CapyDeps } from '../agent/capy-connect.ts';
import type { CapyBackend } from '../agent/capy.ts';
import { createOrcaBackend } from '../agent/orca.ts';
import { applyWorktreeCleanup, planWorktreeCleanup, profileT3Bin, runCommand, type Runner } from '../cleanup.ts';
import { listJobs, t3ThreadLookup, type ThreadInfo, type ThreadLookup } from '../jobs.ts';
import { orcaSearchPath, orcaWorktreesDir, type OrcaCallOptions, type OrcaRunner } from '../orca.ts';
import { slackWorkspace } from '../secrets.ts';
import { slackMentions, slackPlainText, type SlackNames } from '../slack-names.ts';
import { readState } from '../state.ts';
import { readTasks, t3TaskState } from '../tasks.ts';
import { acpChat, capyChat, capyRunState, capyThreadLookup, chatImage, orcaChat, orcaRunState, t3Chat } from '../agent/runs-view.ts';
import { createT3Backend } from '../agent/t3.ts';
import { showThread } from '../t3.ts';
import { isRecord } from '../json-guards.ts';
import { requestRun } from '../status-socket.ts';
import type { Handlers } from '../api.ts';
import { kindOf, SLACK } from '../chat/connection.ts';
import { readProfileFile } from '../config.ts';
import type { CoreContext } from './context.ts';
import { profileSlackNames, type ProfileNames, type SlackNamesDeps } from './slack-names.ts';

export interface JobsDeps {
  /** Runs `t3`, `git` and `gh`. Tests pass a fake. */
  run?: Runner;
  now?: () => Date;
  /** Only worktrees inside this folder are removed (default: `~/.t3/worktrees`). */
  worktreesRoot?: string;
  /** The Slack names cache shared with Settings › People (`profileSlackNames`). Made from `slackNames` when absent. */
  names?: ProfileNames;
  /** How that cache is made when `names` is absent. Tests pass a fake `ask` or a timeout. */
  slackNames?: SlackNamesDeps;
  /** The bot, for replies and answers to an ACP run. Tests pass a fake. */
  daemon?: typeof requestRun;
  /** Runs the Orca CLI. Default: `run` from `src/t3.ts`, which keeps stdout and honours timeout and stdin. */
  orcaRun?: OrcaRunner;
  /** Capy's API and key reader (tests: fakes). */
  capy?: CapyDeps;
}

const runThread = (value: unknown): string => {
  if (typeof value !== 'string' || !value || value.length > 200) throw new Error('That run is missing.');
  return value;
};

/** A run as the renderer names it: its thread and backend. */
const runOf = (value: unknown): { threadId: string; backend: 'acp' | 't3' | 'orca' | 'capy' } => {
  const run = isRecord(value) ? value : {};
  if (run.backend !== 'acp' && run.backend !== 't3' && run.backend !== 'orca' && run.backend !== 'capy') throw new Error('That run is missing.');
  return { threadId: runThread(run.threadId), backend: run.backend };
};

/** How long a thread without a PR is remembered before T3 is asked again: its worker may open one any minute. */
export const THREAD_RECHECK_MS = 30_000;

const cachedThreadLookup = (
  cache: Map<string, { info: ThreadInfo; until: number }>,
  prefix: string,
  lookup: ThreadLookup,
  now: () => number,
): ThreadLookup => async (threadId) => {
  const key = `${prefix}\0${threadId}`;
  const hit = cache.get(key);
  if (hit && hit.until > now()) return hit.info;
  const info = await lookup(threadId);
  if (info && (info.title || info.link)) cache.set(key, { info, until: info.pr ? Infinity : now() + THREAD_RECHECK_MS });
  // A backend not answering this time keeps what it said before.
  return info ?? hit?.info ?? null;
};

/**
 * A thread lookup that remembers what T3 answered, per binary. The list reloads on every daemon event, so a thread
 * costs one `t3 thread show` per app run once T3 reports its PR, and one every `THREAD_RECHECK_MS` until then: title
 * and link don't change, but a PR appears once the worker opens it. Misses aren't remembered: T3 may be starting up.
 */
export const cachedLookup = (cache: Map<string, { info: ThreadInfo; until: number }>, t3Bin: string, run: Runner, now: () => number = Date.now): ThreadLookup =>
  cachedThreadLookup(cache, t3Bin, t3ThreadLookup(t3Bin, run), now);

const cleanupDays = (days: unknown): number | undefined => {
  if (days === undefined) return undefined;
  if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) throw new Error('days needs a number of days, like 3');
  return days;
};

type Row = Awaited<ReturnType<Handlers<'jobs'>['list']>>[number];

/**
 * Adds the Slack names already known to each row, and asks for the rest in the background. A row whose names aren't
 * known yet keeps its raw IDs; when they arrive, the `jobs` push makes the screen list again. The requester may be a
 * bot (an alert from an integration), named through `bots.info`. Title, question and error are Slack text (a T3
 * title is the request's first line), so their mrkdwn is shown as plain text, with mentions named too.
 */
const withNames = (rows: Row[], names: SlackNames, others: ReadonlyMap<string, string> = new Map()): Row[] => {
  const texts = rows.flatMap((row) => [row.title, row.ownerQuestion ?? '', row.error ?? '']).join('\n');
  const mentioned = slackMentions(texts);
  // Slack is asked only about its own IDs: a Telegram or Discord job's people and chat aren't Slack's to name.
  const slack = (id: string): boolean => kindOf(id) === SLACK;
  void names.request({
    users: [...rows.map((row) => row.requester).filter(slack), ...mentioned.users],
    channels: [...rows.map((row) => row.channel).filter(slack), ...mentioned.channels],
  });
  const plain = (text: string): string => slackPlainText(text, { user: names.userName, channel: names.channelName });
  return rows.map((row) => {
    const requesterName = slack(row.requester) ? names.userName(row.requester) : others.get(row.requester);
    const channelName = slack(row.channel) ? names.channelName(row.channel) : undefined;
    return {
      ...row,
      title: plain(row.title),
      ...(row.ownerQuestion ? { ownerQuestion: plain(row.ownerQuestion) } : {}),
      ...(row.error ? { error: plain(row.error) } : {}),
      ...(requesterName ? { requesterName } : {}),
      ...(channelName ? { channelName } : {}),
    };
  });
};

/** The owner by their Telegram, Discord and ClickUp IDs, when paired: the only person a job there comes from today. */
const channelNames = (profileDir: string): Map<string, string> => {
  try {
    const profile = readProfileFile(profileDir);
    const telegram = profile.channels?.telegram?.ownerId;
    const discord = profile.channels?.discord?.ownerId;
    const clickup = profile.channels?.clickup?.ownerId;
    return new Map([
      ...(telegram ? [[`telegram:${telegram}`, profile.owner.name] as const] : []),
      ...(discord ? [[`discord:${discord}`, profile.owner.name] as const] : []),
      ...(clickup ? [[`clickup:${clickup}`, profile.owner.name] as const] : []),
    ]);
  } catch { return new Map(); }
};

export const jobsHandlers = (context: CoreContext, { run = runCommand, now = () => new Date(), worktreesRoot, names, slackNames = {}, daemon = requestRun, orcaRun, capy }: JobsDeps = {}): Handlers<'jobs'> => {
  // One Capy backend per profile while the app runs, so its transcripts are read on from where they were, not again.
  let capyHeld: { profileDir: string; backend: CapyBackend } | null = null;
  const capyFor = (profileDir: string): CapyBackend => {
    if (capyHeld?.profileDir !== profileDir) capyHeld = { profileDir, backend: capyBackendFor(profileDir, capy) };
    return capyHeld.backend;
  };
  const hasCapyRun = (profileDir: string): boolean => {
    try { if (Object.values(readState(join(profileDir, 'state.json')).jobs).some((job) => job.backend === 'capy')) return true; } catch { /* unreadable */ }
    try { if (readTasks(profileDir).some((task) => task.backend === 'capy')) return true; } catch { /* unreadable */ }
    return false;
  };
  /** The ACP backend a run is on, from its record. */
  const backendOf = (threadId: string): string => {
    const found = acpChat(context.profileDir(), threadId);
    if (!found) throw new Error('Serra has no record of that run.');
    return `acp:${found.agentId}`;
  };
  /** The profile's T3 behind Serra's agent layer, reading with `t3 thread show` (through `run`, so tests fake it). */
  const t3 = () => createT3Backend({
    bin: profileT3Bin(context.profileDir()),
    cli: { showThread: (threadId, bin, count) => showThread(threadId, bin, count, run) },
  });
  const orcaInnerAgent = (profileDir: string, threadId: string, fallback: string | null | undefined): string | undefined => {
    try {
      const fromJob = Object.values(readState(join(profileDir, 'state.json')).jobs)
        .find((job) => job.threadId === threadId && job.backend?.startsWith('orca:'))?.backend?.slice(5);
      if (fromJob) return fromJob;
    } catch { /* ignore unreadable state.json */ }
    try {
      const fromTask = readTasks(profileDir)
        .find((task) => task.threadId === threadId && task.backend?.startsWith('orca:'))?.backend?.slice(5);
      if (fromTask) return fromTask;
    } catch { /* ignore unreadable tasks.json */ }
    return fallback ?? undefined;
  };
  const hasOrcaRun = (profileDir: string): boolean => {
    try {
      if (Object.values(readState(join(profileDir, 'state.json')).jobs).some((job) => job.backend === 'orca' || job.backend?.startsWith('orca:'))) return true;
    } catch { /* ignore unreadable state.json */ }
    try {
      if (readTasks(profileDir).some((task) => task.backend === 'orca' || task.backend?.startsWith('orca:'))) return true;
    } catch { /* ignore unreadable tasks.json */ }
    return false;
  };
  const resolveOrcaBin = async (settings: ReturnType<typeof readAgentBackend>): Promise<string | undefined> => {
    const view = await orcaView(settings, orcaSearchPath(), orcaRun ? { exec: orcaRun } : undefined);
    // Tests injecting `deps.run` often configure a non-existent placeholder `orca.bin` path (e.g. `/Users/you/bin/orca`).
    return view.bin ?? (orcaRun ? settings.orca?.bin ?? undefined : undefined);
  };
  const threads = new Map<string, { info: ThreadInfo; until: number }>();
  const namesFor = names ?? profileSlackNames(context, slackNames);
  return {
    // Works from the files whether or not the daemon runs. Slack links use the workspace the last token check saved.
    list: async () => {
      const profileDir = context.profileDir();
      const slackUrl = slackWorkspace(profileDir)?.url;
      // A profile.json that doesn't load still lists the jobs, just without T3 titles and links.
      const t3Bin = (() => { try { return profileT3Bin(profileDir); } catch { return undefined; } })();
      const settings = readAgentBackend(profileDir);
      const orcaBin = settings.backend === 'orca' || hasOrcaRun(profileDir) ? await resolveOrcaBin(settings) : undefined;
      const orcaOptions: OrcaCallOptions = {
        ...(settings.orca?.environment ? { environment: settings.orca.environment } : {}),
        ...(orcaRun ? { exec: orcaRun } : {}),
        timeoutMs: 15_000,
      };
      // One `agent show` + `agent read` per thread for both its row state and its title/PR: the list never spawns twice.
      const orcaStates = new Map<string, ReturnType<typeof orcaRunState>>();
      const orcaStateOf = (threadId: string): ReturnType<typeof orcaRunState> => {
        if (!orcaBin) return Promise.resolve(null);
        const held = orcaStates.get(threadId);
        if (held) return held;
        const state = orcaRunState(orcaBin, threadId, orcaOptions);
        orcaStates.set(threadId, state);
        return state;
      };
      // Capy: one thread read and one transcript read per thread, for both its row state and its title/PR.
      const capyOn = settings.backend === 'capy' || hasCapyRun(profileDir);
      const capyStates = new Map<string, ReturnType<typeof capyRunState>>();
      const capyStateOf = (threadId: string): ReturnType<typeof capyRunState> => {
        const held = capyStates.get(threadId);
        if (held) return held;
        const state = capyRunState(capyFor(profileDir), threadId);
        capyStates.set(threadId, state);
        return state;
      };
      const { jobs } = await listJobs(profileDir, {
        now: now(),
        ...(slackUrl ? { slackUrl } : {}),
        // Tasks started in the app, and Slack jobs saved as running, are read from T3/Orca on every reload.
        ...(t3Bin ? { threads: cachedLookup(threads, t3Bin, run, () => now().getTime()), tasks: t3TaskState(t3Bin, run), runs: t3TaskState(t3Bin, run) } : {}),
        ...(orcaBin ? {
          orcaThreads: cachedThreadLookup(threads, `${orcaBin}\0${settings.orca?.environment ?? ''}`, async (threadId) => {
            const state = await orcaStateOf(threadId);
            if (!state) return null;
            return {
              ...(state.title ? { title: state.title } : {}),
              ...(state.pr ? { pr: state.pr } : {}),
            };
          }, () => now().getTime()),
          orcaRuns: orcaStateOf,
        } : {}),
        ...(capyOn ? { capyThreads: capyThreadLookup(capyStateOf), capyRuns: capyStateOf } : {}),
      });
      return withNames(jobs, namesFor(profileDir), channelNames(profileDir));
    },
    chat: async (value) => {
      const { threadId, backend } = runOf(value);
      const profileDir = context.profileDir();
      if (backend === 'acp') return acpChat(profileDir, threadId);
      const title = isRecord(value) && typeof value.title === 'string' ? value.title.slice(0, 300) : '';
      if (backend === 'orca') {
        const settings = readAgentBackend(profileDir);
        const orcaBin = await resolveOrcaBin(settings);
        const innerAgent = orcaInnerAgent(profileDir, threadId, settings.orca?.agent);
        const orca = createOrcaBackend({
          ...(orcaBin ? { bin: orcaBin } : {}),
          ...(innerAgent ? { agent: innerAgent } : {}),
          ...(settings.orca?.environment ? { environment: settings.orca.environment } : {}),
          ...(orcaRun ? { exec: orcaRun } : {}),
        });
        return orcaChat(orca, threadId, title, innerAgent ?? 'orca');
      }
      if (backend === 'capy') return capyChat(capyFor(profileDir), threadId, title);
      return t3Chat(t3(), threadId, title);
    },
    image: (path) => {
      if (typeof path !== 'string' || path.length >= 4096) return null;
      const profileDir = context.profileDir();
      const extra = readAgentBackend(profileDir).backend === 'orca' || hasOrcaRun(profileDir) ? [orcaWorktreesDir()] : [];
      return chatImage(profileDir, path, undefined, extra);
    },
    reply: async (value, message) => {
      const { threadId, backend } = runOf(value);
      if (typeof message !== 'string' || !message.trim() || message.length > 8_000) throw new Error('Write a reply.');
      await daemon(context.profileDir(), {
        op: 'send',
        backend: backend === 'acp' ? backendOf(threadId) : backend === 'orca' || backend === 'capy' ? backend : 't3',
        threadId,
        message: message.trim(),
      });
    },
    answer: async (threadId, requestId, answers) => {
      const id = runThread(threadId);
      if (typeof requestId !== 'string' || typeof answers !== 'object' || answers === null || Array.isArray(answers)) throw new Error('Pick an answer.');
      await daemon(context.profileDir(), { op: 'answer', backend: backendOf(id), threadId: id, requestId, answers });
    },
    // The dry run never removes anything. Apply runs every check again, so a worktree that changed since is kept.
    cleanupWorktrees: async (options) => {
      if (typeof options !== 'object' || options === null || typeof options.apply !== 'boolean') {
        throw new Error('cleanupWorktrees needs { apply: true | false }.');
      }
      const days = cleanupDays(options.days);
      const service = options.apply ? applyWorktreeCleanup : planWorktreeCleanup;
      const report = await service(context.profileDir(), {
        run, now: now(), ...(days === undefined ? {} : { days }), ...(worktreesRoot ? { worktreesRoot } : {}),
      });
      return report.verdicts;
    },
  };
};
