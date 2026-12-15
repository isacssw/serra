// Simulated jobs for trying the voice bubble with `SERRA_VOICE_DEMO=1`: nothing reaches a real worker or repository.
// A new job "works" for a few seconds and replies the way a worker does (a plain lead, then detail and code). Asking it to
// push, deploy, merge or delete waits on a permission first, as an ACP run does, so the approval card can be tried.
import type { RunChat } from '../../../src/agent/runs-view.ts';
import type { TranscriptEntry } from '../../../src/agent/acp.ts';
import type { VoiceEngine } from './session.ts';
import type { JobRow } from './voice.logic.ts';

interface DemoJob {
  threadId: string;
  title: string;
  createdAt: string;
  lines: TranscriptEntry[];
  status: RunChat['status'];
  waiting: RunChat['waiting'];
  timer: NodeJS.Timeout | null;
}

const RISKY = /\b(push|deploy|merge|delete|release|publish)\b/i;

const titleOf = (text: string): string => {
  const all = text.replace(/[.!?]+$/, '').split(/\s+/).slice(0, 7);
  // Not ending on a small word: `Add a toggle to` reads as cut off.
  while (all.length > 2 && /^(?:a|an|the|to|of|for|and|in|on|with)$/i.test(all.at(-1) ?? '')) all.pop();
  const words = all.join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const PAST: Record<string, string> = {
  add: 'added', fix: 'fixed', update: 'updated', write: 'wrote', rename: 'renamed', remove: 'removed', make: 'made',
  change: 'changed', move: 'moved', clean: 'cleaned', refactor: 'refactored', check: 'checked', cover: 'covered', test: 'tested',
};

/** What was asked, said back in the past tense: `Add a toggle` → `added a toggle`. */
const didWhat = (text: string): string => {
  const subject = text.replace(/[.!?]+$/, '').replace(/^(?:please|can you|could you|also|and)\s+/i, '').trim();
  const [verb = '', ...rest] = subject.split(/\s+/);
  const past = PAST[verb.toLowerCase()];
  return past ? `${past} ${rest.join(' ')}` : `worked on ${subject.charAt(0).toLowerCase()}${subject.slice(1)}`;
};

const replyTo = (text: string, turn: number): string => {
  const lead = turn === 0
    ? `All done. I ${didWhat(text)}, ran the tests, and opened a pull request for review.`
    : `Done. I ${didWhat(text)} as well, and everything is still green.`;
  return `${lead}\n\n## What changed\n\n- \`src/settings/view.ts\`: the change itself\n- \`tests/settings.test.ts\`: a test for it\n\n\`\`\`ts\nexpect(screen.toggle).toBeVisible();\n\`\`\`\n\nPR: https://github.com/acme/project/pull/142`;
};

export const demoEngine = (): VoiceEngine => {
  const jobs = new Map<string, DemoJob>();
  let count = 0;
  const at = (): string => new Date().toISOString();

  const work = (job: DemoJob, text: string, turn: number): void => {
    job.status = 'running';
    job.timer = setTimeout(() => {
      if (RISKY.test(text) && !job.lines.some((line) => line.ask === 'permission')) {
        job.status = 'waiting';
        job.lines.push({ role: 'tool', runId: '', text: 'git push origin fix/login-redirect', at: at(), ask: 'permission' });
        job.waiting = [{ requestId: `req-${count}`, questions: [{ id: 'permission', header: 'Permission', question: 'Run: git push origin fix/login-redirect', options: [{ label: 'Allow once', description: '', value: 'allow_once' }, { label: 'Deny', description: '', value: 'reject_once' }] }] }];
        return;
      }
      job.lines.push({ role: 'assistant', runId: `run-${turn}`, text: replyTo(text, turn), at: at() });
      job.status = 'idle';
      job.timer = null;
    }, 4500 + Math.random() * 2500);
  };

  const chatOf = (job: DemoJob): RunChat => ({
    threadId: job.threadId, backend: 'acp', agentId: 'claude', agent: 'Claude Code (demo)', title: job.title, status: job.status,
    lines: job.lines, live: null, waiting: job.waiting,
  });

  return {
    start: async (text) => {
      count += 1;
      const job: DemoJob = { threadId: `demo-${count}`, title: titleOf(text), createdAt: at(), lines: [{ role: 'user', runId: 'run-0', text: `<request>${text}</request>`, at: at() }], status: 'running', waiting: [], timer: null };
      jobs.set(job.threadId, job);
      work(job, text, 0);
      return { threadId: job.threadId, title: job.title, backend: 'acp:claude' };
    },
    list: async () => [...jobs.values()].map((job): JobRow => ({
      key: `app:${job.threadId}`, title: job.title, lastActivityAt: job.lines.at(-1)?.at ?? job.createdAt,
      group: job.status === 'waiting' ? 'needs you' : job.status === 'running' ? 'running' : 'done',
      chat: { threadId: job.threadId, backend: 'acp' },
    })),
    chat: async (run) => { const job = jobs.get(run.threadId); return job ? chatOf(job) : null; },
    reply: async (run, text) => {
      const job = jobs.get(run.threadId);
      if (!job) throw new Error('That demo job is gone.');
      job.lines.push({ role: 'user', runId: `run-${job.lines.length}`, text, at: at() });
      work(job, text, job.lines.filter((line) => line.role === 'user').length - 1);
    },
    answer: async (threadId, _requestId, answers) => {
      const job = jobs.get(threadId);
      if (!job) return;
      const allowed = JSON.stringify(answers).includes('allow');
      job.waiting = [];
      const last = job.lines.findLast((line) => line.ask === 'permission');
      if (last) last.outcome = allowed ? 'allowed' : 'denied';
      job.status = 'running';
      job.timer = setTimeout(() => {
        job.lines.push({ role: 'assistant', runId: 'run-push', text: allowed ? 'Pushed. The branch is up to date and CI has started.' : 'Okay, I left it unpushed. The commit is ready on the branch when you want it.', at: at() });
        job.status = 'idle';
      }, 2500);
    },
    startBot: async () => {},
    identity: async () => ({ bot: 'Serra', owner: null }),
  };
};
