// Meetings (SERRA-62, SERRA-69), on the services in src/meeting-store.ts, src/meeting-settings.ts and
// src/meeting-runs.ts. Handlers only check input and call them. Approving, discarding and forgetting are the owner's,
// here in the app. `sources` reads files only (with the last Test's answers, kept by `testSource`); a model call happens
// only in `testSource`, on the owner's button.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { profileT3Bin } from '../cleanup.ts';
import { readProfileFile } from '../config.ts';
import { isRecord } from '../json-guards.ts';
import { errorMessage, shortError } from '../lib/errors.ts';
import { createMeetingStore, type MeetingReviewed } from '../meeting-store.ts';
import { MEETING_NOTICE, readMeetingSettings, writeMeetingSettings } from '../meeting-settings.ts';
import { createMeetingRuns, meetingRunner, runnerIdentity } from '../meeting-runs.ts';
import { saveSourceTest, sourceStatuses } from '../meeting-source-tests.ts';
import { PROVIDER_IDS, type MeetingProvider } from '../meeting-sources.ts';
import { needsNewerBot } from '../older-release.ts';
import { installedOrcaAgents, listOrcaModels, orcaStatus as probeOrcaStatus, ORCA_READ_TIMEOUT_MS, type OrcaCallOptions, type OrcaModel, type OrcaRunner } from '../orca.ts';
import { readT3Providers } from '../t3-providers.ts';
import {
  addCustomAcpAgent, agentBackendConfigError, agentBackendPath, agentChoices, ensureAgentBackendFile,
  capyView, eveView, normalizeCapyChoice, normalizeOrcaChoice, orcaView, readAgentBackend, removeCustomAcpAgent, writeAgentBackend, type AgentBackendView,
} from '../agent/acp-agents.ts';
import { capyStatus, forgetCapyKey, saveCapyKey, type CapyDeps } from '../agent/capy-connect.ts';
import { checkEve, connectEve, disconnectEve, eveInput, type EveDeps } from '../agent/eve-connect.ts';
import { EVE_AGENT_ID } from '../agent/eve-cloud.ts';
import { acpRunner, chosenAcpAgent, chosenBackend } from '../agent/select.ts';
import { toolSearchPath } from '../shell-path.ts';
import type { Handlers, OrcaRuntimeStatus } from '../api.ts';
import type { CoreContext } from './context.ts';

const id = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !/^[\w-]{1,40}$/.test(value)) throw new Error(`${what} is missing.`);
  return value;
};

const reviewedInput = (value: unknown): MeetingReviewed => {
  if (!isRecord(value) || typeof value.rendered !== 'string' || typeof value.evidence !== 'string' || (value.page !== null && typeof value.page !== 'string')) {
    throw new Error('Review the edit in the app before approving it.');
  }
  return { rendered: value.rendered, page: value.page, evidence: value.evidence };
};

const source = (value: unknown): MeetingProvider => {
  const found = PROVIDER_IDS.find((entry) => entry === value);
  if (!found) throw new Error('Pick Granola or Google Meet.');
  return found;
};

/** Tests swap the T3 runs, T3 settings reader and tool search PATH. */
export interface MeetingsHandlerOptions {
  runs?: typeof createMeetingRuns;
  readProviders?: typeof readT3Providers;
  searchPath?: () => Promise<string>;
  /** The Keychain, secret reader and ACP backend eve's Check runs on (tests: fakes). */
  eve?: EveDeps;
  /** Capy's API, Keychain and secret reader (tests: fakes). */
  capy?: CapyDeps;
  /** Injectable Orca CLI runner, default app bundle path, and platform for deterministic tests. */
  orcaExec?: OrcaRunner;
  orcaDefaultBin?: string;
  platform?: NodeJS.Platform;
}

/** A command and its arguments as one line, each part quoted when it has anything but plain characters. */
const commandLine = (command: string, args: readonly string[]): string =>
  [command, ...args].map((part) => (/^[\w./:=@%+,-]+$/.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`)).join(' ');

export const meetingsHandlers = (context: CoreContext, options: MeetingsHandlerOptions = {}): Handlers<'meetings'> => {
  const makeRuns = options.runs ?? createMeetingRuns;
  const readProviders = options.readProviders ?? readT3Providers;
  const searchPath = options.searchPath ?? toolSearchPath;
  const worker = () => readProfileFile(context.profileDir()).worker;
  // A new service per call: the profile folder can change while the app runs.
  const store = () => createMeetingStore({ knowledgeDir: join(context.profileDir(), 'knowledge') });
  const settings = () => ({ ...readMeetingSettings(context.profileDir()), notice: MEETING_NOTICE });
  /** The profile's agent changed: the switcher, Settings › Profiles and the menubar show it (eve's cloud mark). */
  const agentChanged = (): void => context.push?.('profiles', null);
  const viewOptions = {
    ...(options.orcaDefaultBin !== undefined ? { env: {}, defaultBin: options.orcaDefaultBin } : {}),
    ...(options.orcaExec ? { exec: options.orcaExec } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
  };
  const backendView = async (profileDir: string, path?: string): Promise<AgentBackendView> => {
    const current = readAgentBackend(profileDir);
    const resolvedPath = path ?? await searchPath();
    return {
      backend: current.backend, agent: current.agent,
      agents: agentChoices(current, resolvedPath), models: current.models,
      configPath: agentBackendPath(profileDir), configError: agentBackendConfigError(profileDir),
      eve: eveView(current.eve),
      orca: await orcaView(current, resolvedPath, viewOptions),
      capy: capyView(current.capy),
    };
  };
  return {
    settings,
    setEnabled: (enabled) => {
      if (typeof enabled !== 'boolean') throw new Error('Turn meeting capture on or off.');
      writeMeetingSettings(context.profileDir(), enabled);
      return settings();
    },
    sources: async () => {
      const t3Bin = profileT3Bin(context.profileDir());
      const chosen = worker();
      let agent: ReturnType<typeof chosenAcpAgent>;
      try { agent = chosenAcpAgent(context.profileDir()); } catch (error) {
        return { runner: { label: 'ACP agent', model: null, ready: false, detail: errorMessage(error) }, sources: sourceStatuses(context.profileDir(), { instance: 'acp:', model: null }) };
      }
      if (agent) return { runner: await acpRunner(agent), sources: sourceStatuses(context.profileDir(), { instance: `acp:${agent.id}`, model: null }) };
      const t3 = readProviders();
      return {
        runner: meetingRunner(chosen, t3, existsSync(t3Bin)),
        sources: sourceStatuses(context.profileDir(), runnerIdentity(chosen, t3)),
      };
    },
    testSource: (provider) => {
      const chosen = worker();
      const profileDir = context.profileDir();
      // The runner as the test starts, so a default changed mid-run can't claim this answer.
      let agent: ReturnType<typeof chosenAcpAgent>;
      try { agent = chosenAcpAgent(profileDir); } catch (error) { throw new Error(shortError(error)); }
      const runner = agent ? { instance: `acp:${agent.id}`, model: null } : runnerIdentity(chosen, readProviders());
      return makeRuns({
        t3Bin: profileT3Bin(profileDir),
        ...(chosen?.provider ? { provider: chosen.provider } : {}), ...(chosen?.model ? { model: chosen.model } : {}),
        ...(agent ? { backend: () => chosenBackend(profileDir, { t3Bin: profileT3Bin(profileDir) }) } : {}),
      }).checkSource(source(provider)).then((result) => saveSourceTest(profileDir, result, runner)).catch((error: unknown) => {
        // The screen gets a short reason; the full one (a command's output, paths) stays in the app's log.
        console.error(`[serra] meetings test failed: ${errorMessage(error)}`);
        throw new Error(shortError(error));
      });
    },
    agentBackend: async (): Promise<AgentBackendView> => backendView(context.profileDir()),
    setAgentBackend: async (choice): Promise<AgentBackendView> => {
      if (!isRecord(choice) || (choice.backend !== 't3' && choice.backend !== 'acp' && choice.backend !== 'orca' && choice.backend !== 'capy')) {
        throw new Error('Pick T3, Orca, Capy or an ACP agent.');
      }
      const profileDir = context.profileDir();
      if (choice.backend === 'capy') {
        needsNewerBot(profileDir, 'capy');
        const current = readAgentBackend(profileDir);
        if (!current.capy?.key) throw new Error('Add a Capy API key first.');
        // Only what the window may set: the key has its own call, which checks it with Capy first.
        const requested = isRecord(choice.capy) ? { project: choice.capy.project, model: choice.capy.model, dock: choice.capy.dock } : undefined;
        const merged = requested ? normalizeCapyChoice(current.capy, requested) : undefined;
        writeAgentBackend(profileDir, {
          backend: 'capy',
          ...(requested ? { capy: { project: merged?.project ?? null, model: merged?.model ?? null, dock: merged?.dock ?? null } } : {}),
        });
        agentChanged();
        return backendView(profileDir);
      }
      if (choice.backend === 'orca') {
        needsNewerBot(profileDir, 'orca');
        const path = await searchPath();
        const current = readAgentBackend(profileDir);
        // Both `bin` and `environment` are file-only, like a custom ACP agent's env: neither the window nor a paired
        // gateway client may point Serra at an arbitrary executable or redirect briefs to another Orca server.
        const requestedOrca = choice.orca !== undefined && isRecord(choice.orca)
          ? { ...choice.orca, bin: undefined, environment: undefined }
          : choice.orca;
        const mergedOrca = choice.orca !== undefined ? normalizeOrcaChoice(current.orca, requestedOrca) : current.orca;
        const { orca: _prev, ...rest } = current;
        const prospective = mergedOrca ? { ...rest, orca: mergedOrca } : rest;
        const checked = await orcaView(prospective, path, viewOptions);
        if (!checked.supported) throw new Error('Orca is only supported on macOS today.');
        if (!checked.installed) throw new Error('Orca isn’t installed on this Mac.');
        writeAgentBackend(profileDir, {
          backend: 'orca',
          ...(choice.orca !== undefined
            ? {
                orca: {
                  agent: mergedOrca?.agent ?? null,
                  model: mergedOrca?.model ?? null,
                  effort: mergedOrca?.effort ?? null,
                  bin: mergedOrca?.bin ?? null,
                  environment: mergedOrca?.environment ?? null,
                },
              }
            : {}),
        });
        agentChanged();
        return backendView(profileDir, path);
      }
      const agent = choice.backend === 'acp' ? id(choice.agent, 'ACP agent') : null;
      if (agent === EVE_AGENT_ID) needsNewerBot(profileDir, 'eve');
      const path = await searchPath();
      const current = readAgentBackend(profileDir);
      if (agent && !agentChoices(current, path).some((entry) => entry.id === agent && entry.installed)) throw new Error('That ACP agent isn’t installed on this Mac.');
      if (choice.model !== undefined && typeof choice.model !== 'string') throw new Error('That isn’t a model name.');
      writeAgentBackend(profileDir, { backend: choice.backend, agent, ...(typeof choice.model === 'string' ? { model: choice.model } : {}) });
      agentChanged();
      return backendView(profileDir, path);
    },
    orcaStatus: async (): Promise<OrcaRuntimeStatus> => {
      const profileDir = context.profileDir();
      const view = await orcaView(readAgentBackend(profileDir), await searchPath(), viewOptions);
      if (!view.installed || !view.bin) {
        return { installed: false, running: false, reachable: false, version: null, agents: [] };
      }
      const callOptions: OrcaCallOptions = {
        ...(view.environment ? { environment: view.environment } : {}),
        ...(options.orcaExec ? { exec: options.orcaExec } : {}),
      };
      try {
        const status = await probeOrcaStatus(view.bin, callOptions);
        const agents = status.reachable ? await installedOrcaAgents(view.bin, callOptions) : [];
        return {
          installed: true,
          running: status.running,
          reachable: status.reachable,
          version: status.appVersion,
          agents,
        };
      } catch (error) {
        return {
          installed: true,
          running: false,
          reachable: false,
          version: null,
          agents: [],
          error: shortError(error),
        };
      }
    },
    capyStatus: async () => capyStatus(context.profileDir(), options.capy),
    saveCapyKey: async (key) => {
      const profileDir = context.profileDir();
      needsNewerBot(profileDir, 'capy');
      return saveCapyKey(profileDir, key, options.capy);
    },
    forgetCapyKey: async (): Promise<AgentBackendView> => {
      const profileDir = context.profileDir();
      await forgetCapyKey(profileDir, options.capy?.store ? { store: options.capy.store } : {});
      // Without its key Capy can't start anything: new work goes back to T3, as when eve is disconnected.
      if (readAgentBackend(profileDir).backend === 'capy') { writeAgentBackend(profileDir, { backend: 't3' }); agentChanged(); }
      return backendView(profileDir);
    },
    orcaModels: async (agent?: string): Promise<OrcaModel[]> => {
      if (agent !== undefined && typeof agent !== 'string') throw new Error('Pick an Orca agent first.');
      const view = await orcaView(readAgentBackend(context.profileDir()), await searchPath(), viewOptions);
      if (!view.installed || !view.bin) return [];
      const callOptions: OrcaCallOptions = {
        ...(view.environment ? { environment: view.environment } : {}),
        ...(options.orcaExec ? { exec: options.orcaExec } : {}),
        timeoutMs: ORCA_READ_TIMEOUT_MS,
      };
      try {
        let chosen = (agent ?? '').trim() || view.agent || '';
        if (!chosen) {
          // "Orca default" in the picker: list what the agent Orca would launch offers.
          const installed = await installedOrcaAgents(view.bin, callOptions);
          chosen = installed.find((entry) => entry.default)?.id ?? installed[0]?.id ?? '';
        }
        if (!chosen) return [];
        return await listOrcaModels(chosen, view.bin, callOptions);
      } catch {
        // Orca may be closed, or the agent may list no models: the screen falls back to a typed model id.
        return [];
      }
    },
    addAcpAgent: async (input): Promise<AgentBackendView> => {
      if (!isRecord(input) || typeof input.name !== 'string' || typeof input.command !== 'string') {
        throw new Error('Enter a name and command for the ACP agent.');
      }
      if (input.id !== undefined && typeof input.id !== 'string') throw new Error('Invalid agent ID.');
      if (input.args !== undefined && (!Array.isArray(input.args) || input.args.some((arg) => typeof arg !== 'string'))) {
        throw new Error('Arguments must be a list of strings.');
      }
      const args = Array.isArray(input.args) ? input.args.filter((arg): arg is string => typeof arg === 'string' && arg.length > 0) : [];
      const profileDir = context.profileDir();
      // The window can't add a command Serra will run on its own say: the owner sees it, exactly, in a native dialog.
      const confirmed = await context.host.confirm?.({
        message: `Add ${input.name.trim()} as an ACP agent?`,
        detail: `Serra will run this command, with your access, when you pick it:\n\n${commandLine(input.command.trim(), args)}`,
        confirmLabel: 'Add agent',
      });
      if (confirmed !== true) throw new Error('Not added.');
      addCustomAcpAgent(profileDir, {
        ...(typeof input.id === 'string' ? { id: input.id } : {}),
        name: input.name,
        command: input.command,
        args,
      });
      return backendView(profileDir);
    },
    removeAcpAgent: async (agentId): Promise<AgentBackendView> => {
      const profileDir = context.profileDir();
      removeCustomAcpAgent(profileDir, id(agentId, 'ACP agent'));
      return backendView(profileDir);
    },
    // eve on Vercel: no profile is needed to check one (Add… › Profile checks before the profile exists).
    checkEve: async (input) => checkEve(context.profileDirOrNull(), eveInput(input), options.eve),
    connectEve: async (input): Promise<AgentBackendView> => {
      const profileDir = context.profileDir();
      needsNewerBot(profileDir, 'eve');
      await connectEve(profileDir, eveInput(input), options.eve);
      agentChanged();
      return backendView(profileDir);
    },
    disconnectEve: async (): Promise<AgentBackendView> => {
      const profileDir = context.profileDir();
      await disconnectEve(profileDir, options.eve);
      agentChanged();
      return backendView(profileDir);
    },
    openAgentBackendConfig: async () => {
      const file = ensureAgentBackendFile(context.profileDir());
      await context.host.openPath(file);
    },
    list: () => store().listMeetings(),
    history: () => store().history(),
    approve: (meeting, item, reviewed) => store().approve(id(meeting, 'Meeting'), id(item, 'Edit'), reviewedInput(reviewed)),
    discard: (meeting, item) => { store().discard(id(meeting, 'Meeting'), id(item, 'Edit')); },
    discardMeeting: (meeting) => { store().discardMeeting(id(meeting, 'Meeting')); },
    forget: (meeting) => store().forget(id(meeting, 'Meeting')),
  };
};
