// New task (APP-25) and the knowledge interview (APP-26), on src/tasks.ts. Handlers only check what the window sent and call the service, which starts the
// T3 thread exactly as the daemon does for a Slack request. The profile's tokens are never read here: a task needs no
// Slack, and nothing from the config but the thread's details goes back to the window.
import { orcaView, readAgentBackend } from '../agent/acp-agents.ts';
import { capyBackendFor } from '../agent/capy-connect.ts';
import { createOrcaBackend } from '../agent/orca.ts';
import { toolSearchPath } from '../shell-path.ts';
import { requestRun } from '../status-socket.ts';
import { previewInterview, previewTask, startInterview, startTask, taskRequest, type StartedTask, type TaskDeps } from '../tasks.ts';
import type { Handlers } from '../api.ts';
import type { CoreContext } from './context.ts';

/** Tests swap the daemon. */
export interface TasksDaemon { run: typeof requestRun }

/** What the daemon started, as the window shows it. */
const startedFrom = (value: unknown): StartedTask => {
  const text = (field: unknown): string | undefined => (typeof field === 'string' ? field : undefined);
  const record = typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : {};
  const [threadId, title, branch, requester, createdAt] = ['threadId', 'title', 'branch', 'requester', 'createdAt'].map((key) => text(record[key]));
  if (!threadId || title === undefined || branch === undefined || requester === undefined || createdAt === undefined) throw new Error('The bot didn’t start the task. Try again.');
  const backend = text(record.backend);
  return { threadId, title, branch, requester, createdAt, ...(backend ? { backend } : {}) };
};

export const tasksHandlers = (context: CoreContext, deps: TaskDeps = {}, daemon: TasksDaemon = { run: requestRun }): Handlers<'tasks'> => {
  /** On an ACP agent the bot starts it: the agent lives in the bot's process, which follows it to the end. */
  const onAcp = (profileDir: string): boolean => readAgentBackend(profileDir).backend === 'acp';
  const depsFor = async (profileDir: string): Promise<TaskDeps> => {
    const settings = readAgentBackend(profileDir);
    if (deps.agent) return deps;
    if (settings.backend === 'capy') return { ...deps, agent: capyBackendFor(profileDir, deps.capy) };
    if (settings.backend !== 'orca') return deps;
    const path = await (deps.searchPath ?? toolSearchPath)();
    const view = await orcaView(settings, path, {
      ...(deps.orcaDefaultBin !== undefined ? { env: {}, defaultBin: deps.orcaDefaultBin } : {}),
      ...(deps.orcaExec ? { exec: deps.orcaExec } : {}),
      ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
    });
    if (!view.supported) throw new Error('Orca is only supported on macOS today.');
    const bin = view.bin;
    if (!bin) throw new Error("Serra can't find Orca's `orca` command. Install Orca and try again.");
    return {
      ...deps,
      agent: createOrcaBackend({
        bin,
        ...(settings.orca?.agent ? { agent: settings.orca.agent } : {}),
        ...(settings.orca?.model ? { model: settings.orca.model } : {}),
        ...(settings.orca?.effort ? { effort: settings.orca.effort } : {}),
        ...(settings.orca?.environment ? { environment: settings.orca.environment } : {}),
        ...(deps.orcaExec ? { exec: deps.orcaExec } : {}),
      }),
    };
  };
  // One start at a time, task or interview: a double click must not start two threads.
  let starting = false;
  const once = async <T>(start: () => Promise<T>): Promise<T> => {
    if (starting) throw new Error('A task is already starting.');
    starting = true;
    try {
      return await start();
    } finally {
      starting = false;
    }
  };
  return {
    preview: (request) => previewTask(context.profileDir(), request),
    start: async (request) => {
      const text = taskRequest(request);
      return once(async () => {
        const profileDir = context.profileDir();
        if (onAcp(profileDir)) return startedFrom(await daemon.run(profileDir, { op: 'task', request: text }));
        return startTask(profileDir, text, await depsFor(profileDir));
      });
    },
    previewInterview: () => previewInterview(context.profileDir(), deps.now?.()),
    startInterview: () => once(async () => {
      const profileDir = context.profileDir();
      if (onAcp(profileDir)) return startedFrom(await daemon.run(profileDir, { op: 'interview' }));
      return startInterview(profileDir, await depsFor(profileDir));
    }),
  };
};
