// New task (APP-25): the owner writes a request and the app starts an agent thread for it, with the bot's brief and
// knowledge, exactly as the daemon does for a Slack request. The job then shows in Jobs. Nobody posts the worker's
// replies to Slack, since the task never came from there.
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { ArrowUp, Boxes, Copy, Eye, GitBranch, Layers, ListChecks, LoaderCircle, MessageSquareText, RotateCw, User } from 'lucide-react';
import type { AgentBackendView } from '../../../src/agent/acp-agents.ts';
import type { StartedTask } from '../../../src/tasks.ts';
import { serra } from '../bridge.ts';
import { composerClass, composerInputClass, composerKbdClass, sendButtonClass } from '../ui/composer.ts';
import { Button, cx, useToast } from '../ui/index.ts';
import { ariaMod, mod } from '../shell/keys.ts';
import { announceTaskStart } from '../shell/events.ts';
import { useBotName } from '../setup/SetupState.tsx';
import { canStart, isT3Task, requestProblem, startedText, taskLink, taskRepliesLabel } from './newTask.logic.ts';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type Preview = { state: 'closed' } | { state: 'loading' } | { state: 'ready'; text: string; for: string } | { state: 'error'; message: string };

export const NewTask = () => {
  const navigate = useNavigate();
  const toast = useToast();
  const bot = useBotName();
  // Overview's "Tell it" opens here with the start of a "remember" request filled in, for the owner to finish.
  const [search] = useSearchParams();
  const [request, setRequest] = useState(() => search.get('text') ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<StartedTask | null>(null);
  const [preview, setPreview] = useState<Preview>({ state: 'closed' });
  const [backend, setBackend] = useState<AgentBackendView['backend']>('t3');
  const problem = requestProblem(request);

  useEffect(() => {
    const bridge = serra();
    if (!bridge) return undefined;
    let live = true;
    const load = (): void => {
      bridge.meetings.agentBackend().then((view) => { if (live) setBackend(view.backend); }, () => {});
    };
    load();
    const off = bridge.on.agentBackend(load);
    window.addEventListener('focus', load);
    return () => { live = false; off(); window.removeEventListener('focus', load); };
  }, []);

  const openLink = (url: string): void => {
    serra()?.app.openExternal(url).catch((failure: unknown) => toast({ message: message(failure), tone: 'error' }));
  };

  const start = (): void => {
    const bridge = serra();
    if (!bridge) { setError('Open this screen in the Serra app to start a task.'); return; }
    if (!canStart(request, busy)) return;
    setBusy(true);
    setError(null);
    announceTaskStart(() => bridge.tasks.start(request)).then(
      (task) => {
        setStarted(task);
        setRequest('');
        setPreview({ state: 'closed' });
        const link = isT3Task(task) ? taskLink(task) : undefined;
        toast({
          message: startedText(task),
          tone: 'success',
          ...(link ? { action: { label: 'Open in T3', onClick: () => openLink(link) } } : {}),
        });
      },
      (failure: unknown) => setError(message(failure)),
    ).finally(() => setBusy(false));
  };

  const showPreview = (): void => {
    const bridge = serra();
    if (!bridge) { setPreview({ state: 'error', message: 'Open this screen in the Serra app to preview the brief.' }); return; }
    const asked = request;
    setPreview({ state: 'loading' });
    bridge.tasks.preview(asked).then(
      (text) => setPreview({ state: 'ready', text, for: asked }),
      (failure: unknown) => setPreview({ state: 'error', message: message(failure) }),
    );
  };

  const copyBrief = (text: string): void => {
    navigator.clipboard.writeText(text).then(
      () => toast({ message: 'Brief copied', tone: 'success' }),
      (failure: unknown) => toast({ message: message(failure), tone: 'error' }),
    );
  };

  const startedLink = started ? taskLink(started) : undefined;
  const stalePreview = preview.state === 'ready' && preview.for !== request;

  return (
    <div data-screen-label="New task" className="mx-auto flex w-full max-w-[44rem] flex-col gap-6 px-8 pt-[16vh] pb-10">
      <header className="flex flex-col items-center text-center">
        <h1 className="text-[28px] leading-9 font-semibold tracking-[-0.022em]">What should {bot} do?</h1>
      </header>
      <section className="flex flex-col gap-3.5">
        <div className={cx('flex flex-col', composerClass({ invalid: problem !== null, filled: request.trim() !== '' }))}>
          <label htmlFor="new-task-request" className="sr-only">What should {bot} do?</label>
          <textarea
            id="new-task-request"
            autoFocus
            value={request}
            disabled={busy}
            onChange={(event) => { setRequest(event.target.value); setError(null); }}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); start(); }
            }}
            placeholder="Describe the task, like “Update the pricing page and open a PR”"
            aria-invalid={problem ? true : undefined}
            aria-describedby="new-task-note"
            className={cx('max-h-[40vh] min-h-[6rem] px-4 pt-3.5 text-[15px] leading-6', composerInputClass)}
          />
          <div className="flex items-center gap-2 px-2.5 pb-2.5">
            {request.trim() && <Button variant="ghost" size="sm" icon={preview.state === 'ready' ? <RotateCw size={13} strokeWidth={1.75} /> : <Eye size={14} strokeWidth={1.75} />} disabled={busy || !request.trim() || problem !== null} onClick={showPreview}>
              {preview.state === 'ready' ? 'Refresh brief' : 'Preview brief'}
            </Button>}
            <span className="ml-auto" />
            {request.trim() && <kbd className={composerKbdClass} aria-hidden>{mod}↩</kbd>}
            <button
              type="button"
              aria-label="Start task"
              aria-keyshortcuts={`${ariaMod}+Enter`}
              title={`Start task (${mod}↩)`}
              disabled={!canStart(request, busy)}
              onClick={start}
              className={sendButtonClass}
            >
              {busy ? <LoaderCircle size={15} className="animate-spin" /> : <ArrowUp size={16} strokeWidth={2.25} />}
            </button>
          </div>
        </div>
        <div id="new-task-note" className={cx('flex flex-wrap items-center justify-center gap-x-5 gap-y-1 px-3 text-xs [&>span]:whitespace-nowrap', problem ? 'text-down' : 'text-faint')}>
          {problem ?? (
            <>
              <span className="flex items-center gap-1.5"><User size={13} strokeWidth={1.75} aria-hidden /> You’re the requester</span>
              <span className="flex items-center gap-1.5">
                {backend === 'orca'
                  ? <Boxes size={13} strokeWidth={1.75} aria-hidden />
                  : backend === 'acp' || backend === 'capy'
                    ? <MessageSquareText size={13} strokeWidth={1.75} aria-hidden />
                    : <Layers size={13} strokeWidth={1.75} aria-hidden />}
                {' '}{taskRepliesLabel(backend)}
              </span>
              <span className="flex items-center gap-1.5"><GitBranch size={13} strokeWidth={1.75} aria-hidden /> Own worktree</span>
            </>
          )}
        </div>
        {error && <p role="alert" className="text-center text-[13px] text-down">{error}</p>}
      </section>

      {started && (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-panel px-4 py-3 shadow-card" aria-live="polite">
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="truncate text-[13px] font-medium">{startedText(started)}</p>
            <p className="text-xs text-muted">Track it in Jobs.</p>
          </div>
          <div className="flex gap-2">
            {isT3Task(started) && (
              <span title={startedLink ? 'Open the T3 thread' : "T3 didn't return a link for this thread yet"}>
                <Button size="sm" icon={<Layers size={14} />} disabled={!startedLink} onClick={() => { if (startedLink) openLink(startedLink); }}>T3</Button>
              </span>
            )}
            <Button size="sm" icon={<ListChecks size={14} />} onClick={() => void navigate('/jobs/running')}>Show in Jobs</Button>
          </div>
        </section>
      )}

      {preview.state !== 'closed' && (
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-[13px] font-semibold">Brief</h2>
            <span className="-mr-2.5 flex gap-0.5">
              {preview.state === 'ready' && <Button variant="ghost" size="sm" icon={<Copy size={13} aria-hidden />} onClick={() => copyBrief(preview.text)}>Copy</Button>}
              <Button variant="ghost" size="sm" onClick={() => setPreview({ state: 'closed' })}>Hide</Button>
            </span>
          </div>
          {preview.state === 'loading' && <p className="flex items-center gap-2 text-[13px] text-muted"><LoaderCircle size={14} className="animate-spin" /> Filling the brief…</p>}
          {preview.state === 'error' && <p role="alert" className="text-[13px] text-down">{preview.message}</p>}
          {preview.state === 'ready' && (
            <>
              {stalePreview && <p className="text-xs text-warn">Request changed. Refresh to update.</p>}
              <pre tabIndex={0} aria-label="Brief" className="max-h-80 overflow-auto rounded-xl border border-line bg-raised px-4 py-3 font-mono text-[11.5px] leading-[18px] whitespace-pre-wrap text-muted focus-visible:outline-2 focus-visible:outline-focus">{preview.text}</pre>
            </>
          )}
        </section>
      )}
    </div>
  );
};
