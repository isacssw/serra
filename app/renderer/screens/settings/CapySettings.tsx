// Capy in Settings › Worker, shown when Capy is picked: its API key (checked with Capy, then kept in the Keychain,
// never shown again), and the project, model and Dock new threads start with. The key saves at once, on its own
// button; the rest is part of the page's draft and saves with the save bar.
import { useState, type FormEvent } from 'react';
import { KeyRound } from 'lucide-react';
import { Button, Input, Select } from '../../ui/index.ts';
import type { AgentBackend } from './AgentBackend.tsx';
import { capyKeyLine, capyModelOptions, capyProjectOptions } from './agent-backend.logic.ts';
import { SettingsSection } from './SettingsKit.tsx';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const CapySection = ({ backend }: { backend: AgentBackend }) => {
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { view, draft, capyStatus, capyLoading, capyKeySaving } = backend;
  if (!view) return null;
  const hasKey = view.capy.key !== null;
  const projects = capyStatus?.projects ?? [];
  const models = capyStatus?.models ?? [];

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    try {
      await backend.saveCapyKey(key);
      setKey('');
    } catch (failure) { setError(message(failure)); }
  };

  return (
    <SettingsSection title="Capy" description="Capy runs each job as a thread in its own cloud machine (or on your Capy Dock), on a GitHub repo in a Capy project.">
      <div className="flex flex-col gap-4">
        <p className="flex items-center gap-1.5 text-xs text-muted" aria-live="polite">
          <KeyRound size={13} strokeWidth={1.75} aria-hidden />
          {capyKeyLine(view.capy.key, capyStatus, capyLoading)}
        </p>
        <form className="flex items-end gap-2" onSubmit={(event) => { void submit(event); }}>
          <Input
            id="worker-capy-key"
            className="flex-1"
            label={hasKey ? 'New API key' : 'API key'}
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="capy_… or op://vault/item/field"
            value={key}
            error={error ?? undefined}
            onChange={(event) => setKey(event.target.value)}
          />
          <Button type="submit" variant={hasKey ? undefined : 'primary'} disabled={capyKeySaving || !key.trim()}>
            {capyKeySaving ? 'Checking…' : 'Save key'}
          </Button>
          {hasKey && <Button variant="ghost" disabled={capyKeySaving} onClick={() => { void backend.forgetCapyKey(); }}>Remove</Button>}
        </form>
        <div className="grid gap-4 sm:grid-cols-2">
          {projects.length > 0
            ? (
              <Select
                id="worker-capy-project"
                label="Project"
                value={draft.capyProject}
                options={capyProjectOptions(projects, draft.capyProject)}
                onChange={(project) => backend.setCapy('capyProject', project)}
              />
            )
            : (
              <Input
                id="worker-capy-project"
                label="Project"
                spellCheck={false}
                placeholder="Match the job’s repository"
                hint={hasKey ? undefined : 'Save a key to list projects.'}
                value={draft.capyProject}
                onChange={(event) => backend.setCapy('capyProject', event.target.value)}
              />
            )}
          {models.length > 0
            ? (
              <Select
                id="worker-capy-model"
                label="Model"
                value={draft.capyModel}
                options={capyModelOptions(models, capyStatus?.defaultModel ?? null, draft.capyModel)}
                onChange={(model) => backend.setCapy('capyModel', model)}
              />
            )
            : (
              <Input
                id="worker-capy-model"
                label="Model"
                spellCheck={false}
                placeholder="Capy default"
                value={draft.capyModel}
                onChange={(event) => backend.setCapy('capyModel', event.target.value)}
              />
            )}
          <Input
            id="worker-capy-dock"
            label="Dock"
            spellCheck={false}
            placeholder="Capy’s cloud"
            hint="A Dock’s id runs threads on your own machine (capy dock)."
            value={draft.capyDock}
            onChange={(event) => backend.setCapy('capyDock', event.target.value)}
          />
        </div>
      </div>
    </SettingsSection>
  );
};
