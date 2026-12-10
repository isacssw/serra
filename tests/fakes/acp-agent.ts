// A scriptable ACP agent on stdio, for the ACP backend's tests: the real protocol through the official SDK, with the
// test playing the model. Each prompt turn (numbered across processes) waits for the test to write `turn-<n>` in FAKE_ACP_DIR, then streams that
// file's text as the reply. A prompt with `ASK:<kind>` first asks permission for a tool of that kind, and writes the
// answer to `permission-<n>`. A prompt with `TOOL:<id>` records a tool call that read meeting <id>. A cancel ends the
// running turn with `cancelled`. `FAIL:<kind>` fails the turn with that error kind, `CODEX_ERROR=<info>` as Codex's adapter
// does (its `codexErrorInfo`). `ELICIT` asks a form question like
// Claude Code's AskUserQuestion and writes the answer to `elicit-<n>`; `ELICIT_EVE` asks one the way eve does (one
// `answer` field titled with the question). `session/load` reopens a session (writes
// `load-<id>`). Images a prompt carries are written to `images-<n>` (their MIME types); `IMAGE_OUT` sends a PNG back.
// `STREAM` sends part of the reply and starts a tool before the turn's text is known; the tool fails when it ends.
// `TOOLNAME:<name>` with `ASK` names the tool in `_meta.claudeCode.toolName`, `OWN` in it the session's last server. Each session's `mcpServers` and `_meta` are
// written to `params-<id>` (`load-params-<id>` on a load).
// `OPTS:<kind>,<kind>` sets the permission choices `ASK` offers (default: allow_once and reject_once).
// FAKE_ACP_NO_IMAGES: the agent says it takes no images. FAKE_ACP_MODES=none: it has no modes, like eve.
// FAKE_ACP_NO_SET_MODE: it refuses every mode switch. FAKE_ACP_NO_LOAD: it can't reopen a session, like eve. `DROP`
// with `ASK`: the turn fails as eve's does when it loses its server, while the request is still open.
// eve on Vercel: each start writes `start-<n>` (its arguments, whether a bypass secret and any EVE_ setting reached it).
// FAKE_ACP_STDERR=<text>: prints it and exits at once, as eve does when it can't sign in or reach its URL.
// FAKE_ACP_VERSION: the version `initialize` reports. `FAIL_EVE:<status>` fails a turn as eve does (-32002, httpStatus).
// Run: node tests/fakes/acp-agent.ts
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';

const dir = process.env.FAKE_ACP_DIR ?? '';
/** Writes a file whole (a temp file, then a rename), so the test never reads it half written. */
const put = (file: string, text: string): void => { writeFileSync(`${file}.tmp`, text); renameSync(`${file}.tmp`, file); };
/** Counted in the folder, so turns and sessions are numbered across every agent process a test starts. */
const next = (name: string): number => {
  const file = join(dir, `count-${name}`);
  const value = (existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0) + 1;
  put(file, String(value));
  return value;
};
const cancelled = new Set<string>();
put(join(dir, `start-${next('start')}`), JSON.stringify({
  args: process.argv.slice(2), bypass: process.env.VERCEL_AUTOMATION_BYPASS_SECRET ?? null,
  eve: Object.keys(process.env).filter((key) => key.startsWith('EVE_')).sort(),
}));
if (process.env.FAKE_ACP_STDERR) {
  process.stderr.write(`${process.env.FAKE_ACP_STDERR}\n`);
  process.exit(1);
}
/** FAKE_ACP_MODES as JSON, like Claude Code's (starting in `auto`); `none`, like eve; a default and a read-only mode otherwise. */
const modes = (): acp.SessionModeState | undefined => {
  const raw = process.env.FAKE_ACP_MODES;
  if (raw === 'none') return undefined;
  return raw ? JSON.parse(raw) as acp.SessionModeState : { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'read-only', name: 'Read only' }] };
};

const waitFor = async (file: string, sessionId: string): Promise<string | null> => {
  for (;;) {
    if (cancelled.has(sessionId)) return null;
    if (existsSync(file)) return readFileSync(file, 'utf8');
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
};

/** Each session's last MCP server's name, for `TOOLNAME:mcp__OWN__…`. */
const ownServer = new Map<string, string>();

const app = acp.agent({ name: 'fake-acp' })
  .onRequest(acp.methods.agent.initialize, () => ({ protocolVersion: acp.PROTOCOL_VERSION, ...(process.env.FAKE_ACP_VERSION ? { agentInfo: { name: 'eve', version: process.env.FAKE_ACP_VERSION } } : {}), agentCapabilities: { loadSession: !process.env.FAKE_ACP_NO_LOAD, promptCapabilities: { image: !process.env.FAKE_ACP_NO_IMAGES } } }))
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    const session = next('session');
    put(join(dir, `session-${session}`), params.cwd);
    put(join(dir, `params-session-${session}`), JSON.stringify({ mcpServers: params.mcpServers, _meta: params._meta ?? null }));
    put(join(dir, `process-cwd-${session}`), process.cwd());
    ownServer.set(`session-${session}`, params.mcpServers.at(-1)?.name ?? '');
    return { sessionId: `session-${session}`, modes: modes() };
  })
  .onRequest(acp.methods.agent.session.load, ({ params }) => {
    put(join(dir, `load-${params.sessionId}`), params.cwd);
    put(join(dir, `load-params-${params.sessionId}`), JSON.stringify({ mcpServers: params.mcpServers, _meta: params._meta ?? null }));
    return { modes: modes() };
  })
  .onRequest(acp.methods.agent.session.setMode, ({ params }) => {
    if (process.env.FAKE_ACP_NO_SET_MODE) throw acp.RequestError.internalError(undefined, 'no mode switch');
    put(join(dir, `mode-${params.sessionId}`), params.modeId);
    return {};
  })
  .onNotification(acp.methods.agent.session.cancel, ({ params }) => { cancelled.add(params.sessionId); })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    const turn = next('turn');
    cancelled.delete(params.sessionId);
    const text = params.prompt.map((block) => (block.type === 'text' ? block.text : '')).join('');
    const images = params.prompt.flatMap((block) => (block.type === 'image' ? [block.mimeType] : []));
    if (images.length) put(join(dir, `images-${turn}`), images.join(','));
    if (text.includes('IMAGE_OUT')) {
      // A 1×1 PNG.
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
      await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: png, mimeType: 'image/png' } } });
    }
    // FAIL:<kind> fails the turn the way Claude Code's adapter does, with its error kind and raw text that quotes the brief.
    const fail = /FAIL:(\w+)/.exec(text)?.[1];
    if (fail) throw acp.RequestError.internalError({ errorKind: fail }, `SECRET-TRANSCRIPT ${text.slice(0, 40)}`);
    const eveFail = /FAIL_EVE:(\d+)/.exec(text)?.[1];
    if (eveFail) throw new acp.RequestError(-32002, `SECRET-TRANSCRIPT ${text.slice(0, 40)}`, { httpStatus: Number(eveFail) });
    const codexFail = /CODEX_ERROR=(\w+)/.exec(text)?.[1];
    if (codexFail) throw acp.RequestError.internalError({ message: `SECRET-TRANSCRIPT ${text.slice(0, 40)}`, codexErrorInfo: codexFail });
    const ask = /ASK:(\w+)/.exec(text)?.[1];
    if (ask) {
      // Option ids: `yes`/`no` for the once kinds, `always-yes`/`always-no` for the always ones.
      const ids: Record<string, string> = { allow_once: 'yes', reject_once: 'no', allow_always: 'always-yes', reject_always: 'always-no' };
      const kinds = (/OPTS:([\w,]+)/.exec(text)?.[1] ?? 'allow_once,reject_once').split(',') as acp.PermissionOptionKind[];
      const asking = client.request(acp.methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: `ask-${turn}`, title: ask === 'restart' ? 'restart_service' : `a ${ask} tool`, kind: (ask === 'restart' ? 'other' : ask) as acp.ToolKind,
          // TOOLNAME:<name> names the tool as Claude Code's adapter does, like `mcp__serra_notes_<id>__kb_search`.
          ...(/TOOLNAME:(\w+)/.test(text)
            ? { _meta: { claudeCode: { toolName: /TOOLNAME:(\w+)/.exec(text)![1]!.replace('OWN', ownServer.get(params.sessionId) ?? '') } } } : {}),
        },
        options: kinds.map((kind): acp.PermissionOption => ({ optionId: ids[kind] ?? kind, name: kind, kind })),
      });
      if (text.includes('DROP')) {
        asking.then((late) => put(join(dir, `permission-${turn}`), late.outcome.outcome === 'selected' ? late.outcome.optionId : 'cancelled'), () => {});
        await new Promise((resolve) => { setTimeout(resolve, 200); });
        throw acp.RequestError.internalError({ errorKind: 'transport_lost' }, 'lost the server');
      }
      const answer = await asking;
      put(join(dir, `permission-${turn}`), answer.outcome.outcome === 'selected' ? answer.outcome.optionId : 'cancelled');
    }
    if (/\bELICIT\b/.test(text)) {
      const answer = await client.request(acp.methods.client.elicitation.create, {
        sessionId: params.sessionId, mode: 'form', message: 'Which colour?',
        requestedSchema: { type: 'object', properties: {
          question_0: { type: 'string', title: 'Colour', oneOf: [{ const: 'Red', title: 'Red', description: 'warm' }, { const: 'Blue', title: 'Blue' }] },
          question_0_custom: { type: 'string', title: 'Other' },
        } },
      } as acp.CreateElicitationRequest);
      put(join(dir, `elicit-${turn}`), JSON.stringify(answer));
    }
    if (text.includes('ELICIT_EVE')) {
      const answer = await client.request(acp.methods.client.elicitation.create, {
        sessionId: params.sessionId, mode: 'form', message: 'Which colour?',
        requestedSchema: { type: 'object', required: ['answer'], properties: {
          answer: { type: 'string', title: 'Which colour?', oneOf: [{ const: 'red', title: 'Red' }, { const: 'blue', title: 'Blue' }] },
        } },
      } as acp.CreateElicitationRequest);
      put(join(dir, `elicit-eve-${turn}`), JSON.stringify(answer));
    }
    const tool = /TOOL:([\w-]+)/.exec(text)?.[1] ?? /meeting with ID "([\w-]+)"/.exec(text)?.[1];
    if (tool) {
      await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: `tool-${turn}`, title: 'get_meeting_transcript', kind: 'other', status: 'in_progress', rawInput: { meeting_id: tool } } });
      await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: `tool-${turn}`, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Ana: Hi\nBo: Hello' } }] } });
    }
    // STREAM: part of the reply and a tool still running arrive before the turn's text is known; the tool ends with it.
    const streams = text.includes('STREAM');
    if (streams) {
      await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working on it. ' } } });
      await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: `slow-${turn}`, title: 'pnpm test', kind: 'execute', status: 'in_progress' } });
    }
    const reply = await waitFor(join(dir, `turn-${turn}`), params.sessionId);
    if (streams) await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: `slow-${turn}`, status: 'failed' } });
    if (reply === null) return { stopReason: 'cancelled' as const };
    for (const part of [reply.slice(0, 2), reply.slice(2)]) {
      if (part) await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } } });
    }
    return { stopReason: 'end_turn' as const };
  });

app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
