// Worker (APP-14): the agent new work runs on (T3, Orca or an ACP agent), its provider and model, how task branches are
// named (with a live example), and, under Advanced, the t3 command and the developer checkout Updates builds from.
import { useEffect, useRef, useState } from 'react';
import type { Profile } from '../../../../src/contracts.ts';
import type { OrcaRuntimeStatus } from '../../../../src/api.ts';
import type { T3Providers } from '../../../../src/t3-providers.ts';
import { serra } from '../../bridge.ts';
import { cx, Input, Select } from '../../ui/index.ts';
import { agentMark, orcaEffortOptions, orcaModelDescription, orcaModelOptions, USAGE_LIMIT_OPTIONS } from './agent-backend.logic.ts';
import { AddAgentCard, AgentGlyph, AgentPicker, ConfigFileButton, useAgentBackend, type AgentBackend } from './AgentBackend.tsx';
import { ConnectEveCard, EveStatus } from './EveAgent.tsx';
import { EVE_CLOUD_ID } from '../../setup/eve.logic.ts';
import { BRANCH_TOKENS, branchPatternForm, branchPreview, t3BinForm, updatesForm, workerForm } from './settings.logic.ts';
import { Advanced, FieldsCard, SaveError, SettingsPage, SettingsSection, useSectionForm, useSettings, type SettingsState } from './SettingsKit.tsx';

/** T3's providers, read once per visit; null while loading or when T3's settings can't be read. */
const useT3Providers = (): T3Providers | null | undefined => {
  const [providers, setProviders] = useState<T3Providers | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    const bridge = serra();
    if (!bridge) { setProviders(null); return; }
    bridge.settings.t3Providers().then((found) => { if (live) setProviders(found); }, () => { if (live) setProviders(null); });
    return () => { live = false; };
  }, []);
  return providers;
};

/** The provider picker: T3's default, then each provider instance with its mark. A typed id T3 lacks stays listed. */
const providerOptions = (list: T3Providers, current: string) => {
  const named = list.defaultInstance ? list.providers.find((provider) => provider.instanceId === list.defaultInstance)?.label : undefined;
  const options = [
    { value: '', label: named ? `T3 default (${named})` : 'T3 default', icon: <AgentGlyph mark="t3" size={14} /> },
    // Providers turned off in T3 can't run jobs: only the one already chosen stays listed.
    ...list.providers.filter((provider) => provider.enabled || provider.instanceId === current).map((provider) => ({
      value: provider.instanceId,
      label: provider.label,
      icon: <AgentGlyph mark={agentMark(provider.driver)} size={14} />,
      ...(provider.enabled ? {} : { detail: 'Off in T3' }),
    })),
  ];
  if (current && !list.providers.some((provider) => provider.instanceId === current)) {
    options.push({ value: current, label: current, icon: <AgentGlyph mark={agentMark(current)} size={14} />, detail: 'Not in T3' });
  }
  return options;
};

/** Orca's inner agent picker: Orca's default, then each installed inner agent. Preserves an already-saved agent ID. */
const orcaAgentOptions = (agents: OrcaRuntimeStatus['agents'], current: string) => {
  const defaultAgent = agents.find((agent) => agent.default);
  const options: { value: string; label: string; icon: ReturnType<typeof AgentGlyph>; detail?: string }[] = [
    {
      value: '',
      label: defaultAgent ? `Orca default (${defaultAgent.name})` : 'Orca default',
      icon: <AgentGlyph mark="orca" size={14} />,
    },
    ...agents.map((agent) => ({
      value: agent.id,
      label: agent.name,
      icon: <AgentGlyph mark={agentMark(agent.id)} size={14} />,
    })),
  ];
  if (current && !agents.some((agent) => agent.id === current)) {
    options.push({ value: current, label: current, icon: <AgentGlyph mark={agentMark(current)} size={14} />, detail: 'Saved' });
  }
  return options;
};

/** Provider and model: T3's when T3 runs jobs, Orca's inner agent/model/effort when Orca runs jobs, else the ACP agent's model. */
const ModelSection = ({ backend, profile, state, providers }: { backend: AgentBackend; profile: Profile; state: SettingsState; providers: T3Providers | null | undefined }) => {
  const editor = useSectionForm(workerForm, profile, state);
  const isOrca = backend.draft.choice === 'orca';
  const isAcp = backend.draft.choice.startsWith('acp:');
  const isT3 = backend.draft.choice === 't3';
  const agentName = isAcp ? backend.view?.agents.find((agent) => `acp:${agent.id}` === backend.draft.choice)?.name : undefined;
  // eve on Vercel has no model choice over ACP: its deployment picks the model.
  if (backend.draft.choice === `acp:${EVE_CLOUD_ID}`) return null;
  const orcaAgents = backend.orcaStatus?.agents ?? [];
  const hasOrcaModel = backend.draft.orcaModel.trim().length > 0;
  return (
    <SettingsSection
      title="Model"
      // The profile needs a model once a provider is picked (src/config.ts), so only "both empty" means T3's default.
      description={isOrca
        ? orcaModelDescription(backend.orcaStatus, backend.orcaLoading)
        : isAcp
          ? 'Empty uses the agent’s default.'
          : isT3 && editor.values.provider
            ? 'A provider needs a model.'
            : workerForm.description}
    >
      {isOrca ? (
        <div className="grid gap-4 sm:grid-cols-2">
          {orcaAgents.length > 0
            ? (
              <Select
                id="worker-orca-agent"
                label="Agent"
                value={backend.draft.orcaAgent}
                options={orcaAgentOptions(orcaAgents, backend.draft.orcaAgent)}
                onChange={(agent) => backend.setOrcaAgent(agent)}
              />
            )
            : (
              <Input
                label="Agent"
                placeholder="Default (e.g. cursor)"
                spellCheck={false}
                inputClassName="font-mono placeholder:font-sans"
                value={backend.draft.orcaAgent}
                onChange={(event) => backend.setOrcaAgent(event.target.value)}
              />
            )}
          {backend.orcaModels.length > 0
            ? (
              <Select
                id="worker-orca-model"
                label="Model"
                value={backend.draft.orcaModel}
                options={orcaModelOptions(backend.orcaModels, backend.draft.orcaModel)}
                hint={backend.orcaModelsLoading ? 'Refreshing Orca’s models…' : undefined}
                onChange={(model) => backend.setOrcaModel(model)}
              />
            )
            : (
              <Input
                label="Model"
                placeholder="Default"
                spellCheck={false}
                hint={backend.orcaModelsLoading ? 'Asking Orca for its models…' : undefined}
                value={backend.draft.orcaModel}
                onChange={(event) => backend.setOrcaModel(event.target.value)}
              />
            )}
          <Select
            id="worker-orca-effort"
            label="Effort"
            disabled={!hasOrcaModel}
            value={hasOrcaModel ? backend.draft.orcaEffort : ''}
            options={orcaEffortOptions(backend.draft.orcaEffort)}
            hint={hasOrcaModel ? undefined : 'Set a model to pick effort.'}
            onChange={(effort) => backend.setOrcaEffort(effort)}
          />
        </div>
      ) : isAcp ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            label={`${agentName ?? 'Agent'} model`}
            placeholder="Default"
            spellCheck={false}
            value={backend.draft.model}
            onChange={(event) => backend.setModel(event.target.value)}
          />
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          {providers
            ? (
              <Select
                id="worker-provider"
                label="Provider"
                value={editor.values.provider ?? ''}
                options={providerOptions(providers, editor.values.provider ?? '')}
                error={editor.errors.provider}
                onChange={(provider) => editor.set('provider', provider)}
              />
            )
            : <Input spellCheck={false} inputClassName="font-mono placeholder:font-sans" {...editor.field('provider')} placeholder={providers === undefined ? '' : 'claudeAgent'} />}
          <Input spellCheck={false} {...editor.field('model')} placeholder={editor.values.provider ? 'e.g. opus' : 'Default'} />
        </div>
      )}
      <SaveError message={editor.saveError} />
    </SettingsSection>
  );
};

const SAMPLE_SLUG = 'fix-billing-webhook';

/** The branch pattern, its placeholders as chips that insert at the caret, and the branch a job would get. */
const BranchSection = ({ profile, state }: { profile: Profile; state: SettingsState }) => {
  const editor = useSectionForm(branchPatternForm, profile, state);
  const [now] = useState(() => new Date());
  const input = useRef<HTMLInputElement>(null);
  const pattern = editor.values.branchPattern ?? '';
  const insert = (token: string): void => {
    const field = input.current;
    const start = field?.selectionStart ?? pattern.length;
    const end = field?.selectionEnd ?? pattern.length;
    editor.set('branchPattern', pattern.slice(0, start) + token + pattern.slice(end));
    requestAnimationFrame(() => { field?.focus(); field?.setSelectionRange(start + token.length, start + token.length); });
  };
  return (
    <SettingsSection title="Branches" description={branchPatternForm.description}>
      <div className="flex flex-col gap-2.5">
        <Input ref={input} spellCheck={false} inputClassName="font-mono" {...editor.field('branchPattern')} />
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Insert a placeholder">
          {BRANCH_TOKENS.map((token) => (
            <button
              key={token}
              type="button"
              onClick={() => insert(token)}
              className="h-6 rounded-md border border-line-control bg-raised px-1.5 font-mono text-[11px] text-muted transition-colors duration-150 hover:border-faint hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
            >
              {token}
            </button>
          ))}
        </div>
        <p className="min-w-0 truncate text-xs text-faint" aria-live="polite">
          Example: <span className="font-mono text-muted">{branchPreview(pattern, { id: profile.bot.id, slug: SAMPLE_SLUG, now })}</span>
        </p>
      </div>
      <SaveError message={editor.saveError} />
    </SettingsSection>
  );
};

/** How Serra recovers when the worker hits a usage or rate limit. */
const UsageLimitSection = ({ backend, providers }: { backend: AgentBackend; providers: T3Providers | null | undefined }) => {
  const { draft } = backend;
  const activeIsT3 = draft.choice === 't3';
  const activeIsOrca = draft.choice === 'orca';
  const activeAcpId = draft.choice.startsWith('acp:') ? draft.choice.slice(4) : null;
  const orcaAgents = backend.orcaStatus?.agents ?? [];
  const acpChoices = (backend.view?.agents ?? []).filter((agent) => agent.installed && agent.id !== activeAcpId);
  const fallbackProviders = providers
    ? providers.providers
      .filter((provider) => provider.enabled || provider.instanceId === draft.fallbackProvider)
      .map((provider) => ({
        value: provider.instanceId,
        label: provider.label,
        icon: <AgentGlyph mark={agentMark(provider.driver)} size={14} />,
      }))
    : [];
  const acpFallbackOptions = [
    { value: '', label: 'Pick a fallback agent' },
    ...acpChoices.map((agent) => ({
      value: `acp:${agent.id}`,
      label: agent.name,
      icon: <AgentGlyph mark={agentMark(agent.id)} size={14} />,
    })),
    { value: 't3', label: 'T3 Code', icon: <AgentGlyph mark="t3" size={14} /> },
  ];
  const acpFallbackValue = draft.fallbackBackend === 't3' ? 't3' : draft.fallbackAgent ? `acp:${draft.fallbackAgent}` : '';

  return (
    <SettingsSection title="Usage limit" description="When the agent hits a usage or rate limit mid-job.">
      <div className="flex flex-col gap-3">
        <div role="radiogroup" aria-label="Usage limit recovery" className="flex flex-col gap-2">
          {USAGE_LIMIT_OPTIONS.map((option) => {
            const checked = draft.usageLimitAction === option.value;
            return (
              <div key={option.value} className="flex flex-col gap-2">
                <button
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  data-usage-limit={option.value}
                  onClick={() => backend.setUsageLimitAction(option.value)}
                  className={cx(
                    'flex w-full items-start gap-3 rounded-xl border px-3 py-2.5 text-left transition-[border-color,background-color,box-shadow] duration-150',
                    'focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring',
                    checked
                      ? 'border-ink bg-raised shadow-field'
                      : 'border-line-control bg-panel shadow-field hover:border-faint hover:bg-raised',
                  )}
                >
                  <span aria-hidden className={cx(
                    'mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border transition-colors duration-150',
                    checked ? 'border-ink bg-ink' : 'border-line-control',
                  )}>
                    {checked && <span className="size-1.5 rounded-full bg-canvas" />}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-[13px] leading-5 font-medium text-ink">{option.title}</span>
                    <span className="text-xs leading-4 text-faint">{option.description}</span>
                  </span>
                </button>

                {option.value === 'fallback' && checked && (
                  <div className="flex flex-col gap-2.5 rounded-xl border border-line bg-raised/60 p-3">
                    {activeIsT3 ? (
                      <div className="grid gap-3 sm:grid-cols-2">
                        {providers && fallbackProviders.length > 0 ? (
                          <Select
                            id="usage-limit-fallback-provider"
                            label="Fallback provider"
                            value={draft.fallbackProvider}
                            options={[{ value: '', label: 'Pick a provider' }, ...fallbackProviders]}
                            onChange={(provider) => {
                              backend.setFallbackBackend('t3');
                              backend.setFallbackProvider(provider);
                            }}
                          />
                        ) : (
                          <Input
                            id="usage-limit-fallback-provider"
                            label="Fallback provider"
                            placeholder="e.g. cursor"
                            spellCheck={false}
                            inputClassName="font-mono placeholder:font-sans"
                            value={draft.fallbackProvider}
                            onChange={(event) => {
                              backend.setFallbackBackend('t3');
                              backend.setFallbackProvider(event.target.value);
                            }}
                          />
                        )}
                        <Input
                          id="usage-limit-fallback-model"
                          label="Fallback model"
                          placeholder="e.g. claude-sonnet-4-6"
                          spellCheck={false}
                          value={draft.fallbackModel}
                          onChange={(event) => {
                            backend.setFallbackBackend('t3');
                            backend.setFallbackModel(event.target.value);
                          }}
                        />
                      </div>
                    ) : activeIsOrca ? (
                      <div className="grid gap-3 sm:grid-cols-2">
                        {orcaAgents.length > 0 ? (
                          <Select
                            id="usage-limit-fallback-orca-agent"
                            label="Fallback agent"
                            value={draft.fallbackAgent}
                            options={orcaAgentOptions(orcaAgents, draft.fallbackAgent)}
                            onChange={(agent) => {
                              backend.setFallbackBackend('orca');
                              backend.setFallbackAgent(agent);
                            }}
                          />
                        ) : (
                          <Input
                            id="usage-limit-fallback-orca-agent"
                            label="Fallback agent"
                            placeholder="e.g. cursor"
                            spellCheck={false}
                            inputClassName="font-mono placeholder:font-sans"
                            value={draft.fallbackAgent}
                            onChange={(event) => {
                              backend.setFallbackBackend('orca');
                              backend.setFallbackAgent(event.target.value);
                            }}
                          />
                        )}
                        <Input
                          id="usage-limit-fallback-model"
                          label="Fallback model"
                          placeholder="e.g. claude-sonnet-4-6"
                          spellCheck={false}
                          value={draft.fallbackModel}
                          onChange={(event) => {
                            backend.setFallbackBackend('orca');
                            backend.setFallbackModel(event.target.value);
                          }}
                        />
                      </div>
                    ) : (
                      <div className="grid gap-3 sm:grid-cols-2">
                        <Select
                          id="usage-limit-fallback-acp-agent"
                          label="Fallback agent"
                          value={acpFallbackValue}
                          options={acpFallbackOptions}
                          onChange={(value) => {
                            if (value === 't3') {
                              backend.setFallbackBackend('t3');
                              backend.setFallbackAgent('');
                            } else if (value.startsWith('acp:')) {
                              backend.setFallbackBackend('acp');
                              backend.setFallbackAgent(value.slice(4));
                            } else {
                              backend.setFallbackBackend('acp');
                              backend.setFallbackAgent('');
                            }
                          }}
                        />
                        <Input
                          id="usage-limit-fallback-model"
                          label="Fallback model"
                          placeholder="Default"
                          spellCheck={false}
                          value={draft.fallbackModel}
                          onChange={(event) => backend.setFallbackModel(event.target.value)}
                        />
                      </div>
                    )}
                    <p className="text-xs text-faint">Serra retries once per turn. On T3, leaving Model empty lets T3 apply its own fallback on new threads while this recovers mid-run limits.</p>
                    {backend.usageLimitError && <p role="alert" className="text-xs text-down">{backend.usageLimitError}</p>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </SettingsSection>
  );
};

/** The page's sections. The agent draft lives here, inside the page, so it reaches the page's save bar. */
const WorkerSections = ({ profile, state }: { profile: Profile; state: SettingsState }) => {
  const backend = useAgentBackend();
  const providers = useT3Providers();
  const isAcp = backend.draft.choice.startsWith('acp:');
  const isOrca = backend.draft.choice === 'orca';
  return (
    <>
      <SettingsSection title="Agent" description="Runs every new job.">
        <AgentPicker backend={backend}><AddAgentCard backend={backend} /><ConnectEveCard backend={backend} /></AgentPicker>
        <EveStatus backend={backend} />
        {isAcp && <p className="text-xs text-faint">ACP agents can't be steered mid-turn.</p>}
        {isOrca && <p className="text-xs text-faint">Orca runs queue follow-ups until the turn finishes.</p>}
      </SettingsSection>
      <ModelSection backend={backend} profile={profile} state={state} providers={providers} />
      <UsageLimitSection backend={backend} providers={providers} />
      <BranchSection profile={profile} state={state} />
      <Advanced summary="T3 command, developer checkout, agents file">
        <FieldsCard form={t3BinForm} profile={profile} state={state} columns={1} />
        <FieldsCard form={updatesForm} profile={profile} state={state} title="Developer checkout" />
        <SettingsSection title="Agents file" description="Agents with their own environment.">
          <div><ConfigFileButton backend={backend} /></div>
        </SettingsSection>
      </Advanced>
    </>
  );
};

export const Worker = () => {
  const state = useSettings();
  return (
    <SettingsPage title="Worker" subtitle="What runs jobs, tasks and the weekly review." state={state}>
      {(profile) => <WorkerSections profile={profile} state={state} />}
    </SettingsPage>
  );
};
