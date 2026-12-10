import { orcaView, readAgentBackend } from '../agent/acp-agents.ts';
import { capyBackendFor } from '../agent/capy-connect.ts';
import { capyRunState, capyThreadLookup, orcaTaskState, orcaThreadLookup } from '../agent/runs-view.ts';
import { profileT3Bin } from '../cleanup.ts';
import { formatJobs, listJobs, t3ThreadLookup } from '../jobs.ts';
import type { Command } from '../manage.ts';
import { orcaSearchPath } from '../orca.ts';
import { t3TaskState } from '../tasks.ts';

const command: Command = {
  summary: 'List jobs: needs you, running, done today. Reads state.json, tasks.json and logs/events.jsonl, never writes them.',
  usage: ['pnpm bot jobs --profile /absolute/profile [--channel C0123456789] [--all] [--slack-url https://acme.slack.com] [--json]'],
  async run({ option, flag, profileDir, log }) {
    const doneTodayOnly = !flag('--all');
    const channel = option('--channel');
    const slackUrl = option('--slack-url');
    if (slackUrl && !/^https:\/\/[\w.-]+\/?$/.test(slackUrl)) throw new Error('--slack-url needs the workspace URL, like https://acme.slack.com');
    // T3, Orca and Capy add each thread's title and link. A broken profile still lists the jobs, just without them.
    const t3Bin = (() => { try { return profileT3Bin(profileDir); } catch { return undefined; } })();
    const settings = readAgentBackend(profileDir);
    const orcaBin = (await orcaView(settings, orcaSearchPath())).bin ?? undefined;
    const orcaOptions = settings.orca?.environment ? { environment: settings.orca.environment } : undefined;
    // Capy only when it has a key: one backend for both lookups, so each thread is read once.
    const capy = settings.capy?.key ? capyBackendFor(profileDir) : null;
    const capyStates = new Map<string, ReturnType<typeof capyRunState>>();
    const capyState = (threadId: string): ReturnType<typeof capyRunState> => {
      if (!capy) return Promise.resolve(null);
      const held = capyStates.get(threadId) ?? capyRunState(capy, threadId);
      capyStates.set(threadId, held);
      return held;
    };
    const listing = await listJobs(profileDir, {
      doneTodayOnly,
      ...(channel ? { channel } : {}),
      ...(slackUrl ? { slackUrl } : {}),
      ...(t3Bin ? { threads: t3ThreadLookup(t3Bin), tasks: t3TaskState(t3Bin), runs: t3TaskState(t3Bin) } : {}),
      ...(orcaBin ? { orcaThreads: orcaThreadLookup(orcaBin, orcaOptions), orcaRuns: orcaTaskState(orcaBin, orcaOptions) } : {}),
      ...(capy ? { capyThreads: capyThreadLookup(capyState), capyRuns: capyState } : {}),
    });
    log(flag('--json') ? JSON.stringify(listing, null, 2) : formatJobs(listing, { doneTodayOnly }));
  },
};
export default command;
