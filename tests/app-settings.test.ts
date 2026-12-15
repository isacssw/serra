import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createBridge, type InvokeResult } from '../app/main/bridge.ts';
import { registerHandlers, type IpcRegistrar } from '../app/main/router.ts';
import { memoryPrefs } from '../app/main/prefs.ts';
import { stoppedStatusSource } from '../src/status-source.ts';
import {
  agentChoice, agentDraftChanged, agentMark, agentOptions, emptyAgentDraft, ORCA_EFFORT_OPTIONS, orcaEffortOptions,
  orcaModelDescription, orcaModelOptions, savedAgentDraft,
} from '../app/renderer/screens/settings/agent-backend.logic.ts';
import { isT3Task, taskRepliesLabel } from '../app/renderer/screens/newTask.logic.ts';
import {
  addPersonFieldMessage, addPersonProblem, appliesLabel, botForm, branchPatternForm, branchPreview, channelIdProblem, emptyTriggerRow,
  triggerSummary,
  formChanged, memberIdProblem, ownerForm, parseRepositories, parseTriggers, peopleRows, peopleToName, pendingRestart, projectForm,
  repositoryRows, reviewForm, sectionList, serviceLabelForm, t3BinForm, triggerRows, updatesForm, workerForm, type SectionForm,
} from '../app/renderer/screens/settings/settings.logic.ts';
import { loadConfig } from '../src/config.ts';
import { validateProfile, type BotStatus, type Profile, type ProfileSection } from '../src/contracts.ts';
import { createProfileReloader } from '../src/profile-reload.ts';
import { PROFILE_SECTIONS } from '../src/profile-settings.ts';
import { createHandlers, type AppContext } from './fakes/app-context.ts';

const OWNER = 'U0123456789';
const MEMBER = 'U0000000001';
const NEWCOMER = 'U0000000002';

const baseProfile = (allowedUsers: string[] = [MEMBER]): Profile => ({
  version: 1, bot: { id: 'friday', name: 'Friday' }, owner: { name: 'Alex', slackUserId: OWNER, githubLogin: 'alex' },
  project: { path: '/Users/you/project', remote: 'origin', baseRef: 'origin/main', githubRepo: 'acme/project' }, allowedUsers,
});

const fullProfile = (): Required<Profile> => ({
  ...baseProfile(),
  messageTriggers: [
    { channel: 'C0123456789', botId: 'B0123456789', instructions: 'Look into new alerts.' },
    { channel: 'C0123456789', userId: 'U0000000003', instructions: 'Answer questions.' },
    { channel: 'G0123456789', instructions: 'Summarise.' },
  ],
  review: { channel: 'C0123456780', repositories: ['acme/project', 'acme/docs'] },
  repositories: [{ name: 'docs', path: '/Users/you/docs', baseRef: 'origin/main', githubRepo: 'acme/docs' }, { name: 'infra', path: '/Users/you/infra', baseRef: 'origin/main' }],
  worker: { provider: 'example', model: 'example-model' },
  serviceLabel: 'dev.serra.friday',
  t3Bin: '/Users/you/.t3/bin/t3',
  branchPattern: '{id}/{slug}-{stamp}',
  updates: { source: '/Users/you/git/serra', ref: 'origin/main' },
  channels: { telegram: { bot: { id: '1111111', username: 'friday_serra_bot' }, ownerId: '2222222' } },
  knowledge: { pull: true, pullAboveChars: 8700 },
});

const forms: SectionForm[] = [botForm, ownerForm, reviewForm, serviceLabelForm, projectForm, workerForm, branchPatternForm, t3BinForm, updatesForm] as SectionForm[];

// --- field validation messages --------------------------------------------------------------------------------

test('member and channel IDs say what a valid one looks like', () => {
  assert.equal(memberIdProblem(' U0123456789 '), null);
  assert.equal(memberIdProblem('W0123456789'), null);
  assert.equal(memberIdProblem(''), 'Enter a Slack member ID.');
  assert.match(memberIdProblem('u0123456789') ?? '', /start with U or W, like U0123456789/);
  assert.match(memberIdProblem('@alex') ?? '', /Not a Slack member ID/);
  assert.equal(channelIdProblem('C0123456789'), null);
  assert.match(channelIdProblem('#alerts') ?? '', /not #name/);
});

test('text field forms report problems by field', () => {
  assert.deepEqual(botForm.parse({ name: '', id: 'Friday Bot' }).errors, {
    name: 'Display name is required.',
    id: 'Start with a lowercase letter and use up to 48 lowercase letters, digits or hyphens.',
  });
  assert.deepEqual(ownerForm.parse({ name: 'Alex', slackUserId: 'alex', githubLogin: 'alex smith' }).errors, {
    slackUserId: 'Not a Slack member ID. Member IDs start with U or W, like U0123456789.',
    githubLogin: 'Use letters, digits, underscores and hyphens only.',
  });
  assert.deepEqual(projectForm.parse({ path: 'project', githubRepo: 'project', remote: '--upload-pack=x', baseRef: 'origin/main' }).errors, {
    path: 'Local path must be an absolute path, like /Users/you/project.',
    githubRepo: 'Use owner/name, like acme/project.',
    remote: "Remote can't start with a hyphen.",
  });
  assert.deepEqual(branchPatternForm.parse({ branchPattern: '{id}/{slug}' }).errors, { branchPattern: 'Include {slug} and {stamp}, so two jobs never share a branch.' });
  assert.deepEqual(t3BinForm.parse({ t3Bin: 't3' }).errors, { t3Bin: 'T3 command path must be an absolute path, like /Users/you/.t3/bin/t3.' });
  assert.deepEqual(botForm.parse({ name: 'Two\nlines', id: 'friday' }).errors, { name: 'Display name must be one line.' });
});

test('optional sections: empty fields remove the section, half-filled ones explain what is missing', () => {
  assert.deepEqual(reviewForm.parse({ channel: '', repositories: '' }), { value: undefined, errors: {} });
  assert.deepEqual(reviewForm.parse({ channel: 'C0123456789', repositories: '' }).errors, {
    repositories: 'Add at least one repository, or clear the channel to turn review posting off.',
  });
  assert.deepEqual(reviewForm.parse({ channel: 'C0123456789', repositories: 'acme/project, acme/docs\nacme/infra' }).value, {
    channel: 'C0123456789', repositories: ['acme/project', 'acme/docs', 'acme/infra'],
  });
  assert.deepEqual(workerForm.parse({ provider: '', model: '' }), { value: undefined, errors: {} });
  assert.deepEqual(workerForm.parse({ provider: '', model: 'example-model' }).value, { model: 'example-model' });
  assert.deepEqual(workerForm.parse({ provider: 'example', model: '' }).errors, { model: 'Model is required.' });
  assert.deepEqual(serviceLabelForm.parse({ serviceLabel: ' ' }), { value: undefined, errors: {} });
});

test('every form round-trips a full profile unchanged, and what it parses passes validateProfile', () => {
  const profile = fullProfile();
  for (const form of forms) {
    const { value, errors } = form.parse(form.toForm(profile));
    assert.deepEqual(errors, {}, form.section);
    assert.deepEqual(value, profile[form.section], form.section);
    assert.equal(formChanged(form, profile, form.toForm(profile)), false, form.section);
  }
  assert.deepEqual(parseRepositories(repositoryRows(profile)).value, profile.repositories);
  assert.deepEqual(parseTriggers(triggerRows(profile)).value, profile.messageTriggers);
});

test('a value the field checks accept is accepted by validateProfile too', () => {
  const profile: Record<string, unknown> = { ...baseProfile() };
  profile.review = reviewForm.parse({ channel: 'G0123456789', repositories: 'acme/project' }).value;
  profile.worker = workerForm.parse({ provider: '', model: 'example-model' }).value;
  profile.messageTriggers = parseTriggers([{ channel: 'C0123456789', source: 'any', sourceId: 'ignored', instructions: 'Look.' }]).value;
  profile.repositories = parseRepositories([{ name: 'docs', path: '/Users/you/docs', baseRef: 'origin/main', githubRepo: '' }]).value;
  assert.doesNotThrow(() => validateProfile(profile));
});

test('repository rows: problems are keyed by row and field, and no rows removes the section', () => {
  assert.deepEqual(parseRepositories([]), { value: undefined, errors: {} });
  const { errors } = parseRepositories([
    { name: 'docs', path: '/Users/you/docs', baseRef: 'origin/main', githubRepo: '' },
    { name: '', path: 'docs', baseRef: '-x', githubRepo: 'docs' },
  ]);
  assert.deepEqual(errors, {
    '1.name': 'Name is required.',
    '1.path': 'Path must be an absolute path, like /Users/you/project.',
    '1.baseRef': "Base ref can't start with a hyphen.",
    '1.githubRepo': 'Use owner/name, like acme/project.',
  });
});

test('trigger rows: source IDs, instructions and duplicates', () => {
  const { errors } = parseTriggers([
    { channel: 'C0123456789', source: 'bot', sourceId: 'U0123456789', instructions: 'Look.' },
    { channel: 'C0123456789', source: 'user', sourceId: 'B0123456789', instructions: ' ' },
    { channel: 'C0123456789', source: 'any', sourceId: '', instructions: 'Look.' },
    { channel: 'C0123456789', source: 'any', sourceId: '', instructions: 'Look again.' },
    { ...emptyTriggerRow(), sourceId: 'B0123456789', instructions: 'x'.repeat(10_001) },
  ]);
  assert.deepEqual(errors, {
    '0.sourceId': 'Not a Slack bot ID. Bot IDs start with B, like B0123456789.',
    '1.sourceId': 'Not a Slack member ID. Member IDs start with U or W, like U0123456789.',
    '1.instructions': 'Tell the worker what to do with these messages.',
    '3.channel': 'Another trigger already answers these messages in this channel.',
    '4.channel': 'Enter a Slack channel ID.',
    '4.instructions': 'Keep instructions under 10000 characters.',
  });
});

// --- people ---------------------------------------------------------------------------------------------------

test('people: the owner first with the stored name, others by member ID with no invented name', () => {
  assert.deepEqual(peopleRows(baseProfile([MEMBER, OWNER, MEMBER, NEWCOMER])), [
    { slackUserId: OWNER, access: 'owner', name: 'Alex' },
    { slackUserId: MEMBER, access: 'allowed', name: null },
    { slackUserId: NEWCOMER, access: 'allowed', name: null },
  ]);
});

test('people: allowed people show their Slack name once known; the owner keeps the profile name', () => {
  const profile = baseProfile([MEMBER, NEWCOMER]);
  assert.deepEqual(peopleToName(profile), [MEMBER, NEWCOMER], 'the owner is never looked up');
  assert.deepEqual(peopleRows(profile, { [OWNER]: 'Someone Else', [MEMBER]: 'Ada' }), [
    { slackUserId: OWNER, access: 'owner', name: 'Alex' },
    { slackUserId: MEMBER, access: 'allowed', name: 'Ada' },
    { slackUserId: NEWCOMER, access: 'allowed', name: null },
  ]);
  assert.equal(peopleRows(baseProfile(['toString']), {})[1]!.name, null, 'only names given for that ID');
});

test('add person: format, owner and duplicate messages; quiet while an ID is still being typed', () => {
  const profile = baseProfile();
  assert.equal(addPersonProblem(NEWCOMER, profile), null);
  assert.equal(addPersonProblem(MEMBER, profile), 'Already allowed.');
  assert.equal(addPersonProblem(OWNER, profile), 'That is the owner, who always has access.');
  assert.equal(addPersonFieldMessage('', profile), null);
  assert.equal(addPersonFieldMessage('U000', profile), null);
  assert.match(addPersonFieldMessage('alex', profile) ?? '', /Not a Slack member ID/);
  assert.equal(addPersonFieldMessage(` ${MEMBER} `, profile), 'Already allowed.');
});

// --- when changes apply ---------------------------------------------------------------------------------------

test('applies labels and the restart banner follow the daemon start time', () => {
  assert.equal(appliesLabel('now'), 'Applies now');
  assert.equal(appliesLabel('next job'), 'Applies on the next job');
  assert.equal(appliesLabel('after restart'), 'Applies after a restart');
  const up = (startedAt: string): BotStatus => ({ state: 'up', pid: 1, startedAt, slackConnected: true, counts: { needsYou: 0, running: 0 } });
  const saves = [
    { section: 'bot' as const, savedAt: '2026-11-19T09:00:00.000Z' },
    { section: 'worker' as const, savedAt: '2026-11-19T10:00:00.000Z' },
    { section: 'worker' as const, savedAt: '2026-11-19T10:05:00.000Z' },
  ];
  assert.deepEqual(pendingRestart(saves, up('2026-11-19T08:00:00.000Z')), ['bot', 'worker']);
  assert.deepEqual(pendingRestart(saves, up('2026-11-19T09:30:00.000Z')), ['worker']);
  assert.deepEqual(pendingRestart(saves, up('2026-11-19T11:00:00.000Z')), []);
  assert.deepEqual(pendingRestart(saves, { state: 'stopped' }), []);
  assert.deepEqual(pendingRestart(saves, null), ['bot', 'worker']);
  assert.equal(sectionList(['bot', 'worker', 'review']), 'Bot, Worker and Review channel');
});

// --- the bridge, on a real profile folder ---------------------------------------------------------------------

const tempProfile = (t: TestContext, profile: unknown = baseProfile()): string => {
  const directory = mkdtempSync(join(tmpdir(), 'serra-app-settings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'profile.json'), JSON.stringify(profile, null, 2) + '\n', { mode: 0o600 });
  return directory;
};

/** The window's `window.serra` over a fake ipcMain, with structured clone like Electron's IPC. */
const bridgeFor = (profileDir: string) => {
  const context: AppContext = {
    profileDir: () => profileDir, profileDirOrNull: () => profileDir, prefs: memoryPrefs(), status: stoppedStatusSource(),
    runtime: { version: '0.0.0', electron: '45.4.1', node: '24.0.0', platform: 'darwin' },
    openExternal: async () => {}, openPath: async () => {},
  };
  const handlers = new Map<string, Parameters<IpcRegistrar['handle']>[1]>();
  registerHandlers({ handle: (channel, listener) => { handlers.set(channel, listener); } }, createHandlers(context), () => true, () => {});
  return createBridge(
    async (channel, args): Promise<InvokeResult> =>
      structuredClone(await handlers.get(channel)!({ senderFrame: { url: 'file:///app' } }, ...structuredClone(args))),
    () => () => {},
  );
};

const fileText = (directory: string): string => readFileSync(join(directory, 'profile.json'), 'utf8');

test('settings.read and settings.sections give the profile and when every section applies', async (t) => {
  const bridge = bridgeFor(tempProfile(t));
  assert.equal((await bridge.settings.read()).owner.slackUserId, OWNER);
  const sections = await bridge.settings.sections();
  assert.deepEqual(Object.keys(sections).sort(), [...PROFILE_SECTIONS].sort());
  assert.equal(sections.allowedUsers.appliesWhen, 'now');
  assert.equal(sections.messageTriggers.appliesWhen, 'now');
  assert.equal(sections.worker.appliesWhen, 'after restart');
});

test('adding a person applies now, and the running daemon accepts them without a restart', async (t) => {
  const directory = tempProfile(t);
  const config = loadConfig({ profileDir: directory, env: {} });
  const reload = createProfileReloader(config);
  assert.equal(config.allowed.has(NEWCOMER), false);

  const bridge = bridgeFor(directory);
  const result = await bridge.settings.addPerson(` ${NEWCOMER} `);
  assert.equal(result.applies, 'now');
  assert.equal(result.changed, true);
  assert.deepEqual(result.profile.allowedUsers, [MEMBER, NEWCOMER]);

  // What the daemon's profile watcher does on the change event.
  assert.deepEqual(reload(), { status: 'applied', applied: ['allowedUsers'], restartNeeded: [] });
  assert.equal(config.allowed.has(NEWCOMER), true);

  assert.equal((await bridge.settings.addPerson(NEWCOMER)).changed, false);
  const removed = await bridge.settings.removePerson(NEWCOMER);
  assert.deepEqual(removed.profile.allowedUsers, [MEMBER]);
  reload();
  assert.equal(config.allowed.has(NEWCOMER), false);
});

test('the owner cannot be removed, and a bad member ID is refused, with the file untouched', async (t) => {
  const directory = tempProfile(t);
  const before = fileText(directory);
  const bridge = bridgeFor(directory);
  await assert.rejects(bridge.settings.removePerson(OWNER), /owner always has access/);
  await assert.rejects(bridge.settings.addPerson('alex'), /Not a Slack member ID/);
  await assert.rejects(bridge.settings.addPerson(42 as unknown as string), /must be text/);
  assert.equal(fileText(directory), before);
});

test('an invalid section value never reaches disk', async (t) => {
  const directory = tempProfile(t);
  const before = fileText(directory);
  const bridge = bridgeFor(directory);
  const invalid: [ProfileSection, unknown][] = [
    ['bot', { id: 'Not Valid', name: 'Friday' }],
    ['project', { ...baseProfile().project, path: 'relative' }],
    ['review', { channel: 'C0123456789', repositories: [] }],
    ['branchPattern', '{slug}-{stamp}/'],
    ['messageTriggers', [{ channel: 'C0123456789', botId: 'B0123456789', userId: OWNER, instructions: 'x' }]],
    ['owner', null],
  ];
  for (const [section, value] of invalid) await assert.rejects(bridge.settings.saveSection(section, value), Error, section);
  await assert.rejects(bridge.settings.saveSection('version' as ProfileSection, 2), /Unknown profile section: version/);
  assert.equal(fileText(directory), before);
});

test('saving a section reports when it applies; null removes an optional section', async (t) => {
  const directory = tempProfile(t, fullProfile());
  const bridge = bridgeFor(directory);
  const worker = await bridge.settings.saveSection('worker', { model: 'other-model' });
  assert.deepEqual({ applies: worker.applies, changed: worker.changed }, { applies: 'after restart', changed: true });
  assert.deepEqual(JSON.parse(fileText(directory)).worker, { model: 'other-model' });

  const same = await bridge.settings.saveSection('worker', { model: 'other-model' });
  assert.equal(same.changed, false);

  const removed = await bridge.settings.saveSection('review', null);
  assert.equal('review' in JSON.parse(fileText(directory)), false);
  assert.equal(removed.profile.review, undefined);

  const triggers = await bridge.settings.saveSection('messageTriggers', []);
  assert.equal(triggers.applies, 'now');
});

test('branch preview: names the branch a job would get, as src/branch.ts does, and the default for an empty pattern', () => {
  const now = new Date(2026, 10, 18, 12, 0, 0);
  const stamp = now.getTime().toString(36);
  assert.equal(branchPreview('', { id: 'friday', slug: 'fix-it', now }), `friday/fix-it-${stamp}`);
  assert.equal(branchPreview('TEAM-{DDMM}/{slug}-{stamp}', { id: 'friday', slug: 'fix-it', now }), `TEAM-1811/fix-it-${stamp}`);
  assert.equal(branchPreview('{MMDD}/{id}', { id: 'friday', slug: 'x', now }), '1118/friday');
});

test('trigger summary: who a trigger answers and its first instruction line, for the Alerts list', () => {
  assert.deepEqual(triggerSummary({ channel: 'C0123456789', source: 'bot', sourceId: 'B0123456789', instructions: '\nFind the cause.\nThen post.' }), { source: 'Bot', id: 'B0123456789', instructions: 'Find the cause.' });
  assert.equal(triggerSummary({ channel: 'C1', source: 'user', sourceId: '', instructions: '' }).id, '(no ID)');
  assert.deepEqual(triggerSummary({ channel: 'C1', source: 'any', sourceId: '', instructions: ' ' }), { source: 'Any message', id: '', instructions: 'No instructions' });
});

test('Orca in Settings › Worker: card placement, draft hydration, dirty check, and effort gated on model', () => {
  const agents = [
    { id: 'claude', name: 'Claude Code', command: 'claude', installed: true, custom: false },
  ];
  assert.equal(agentMark('orca'), 'orca');

  const whenMissing = agentOptions(agents, { installed: false });
  assert.deepEqual(whenMissing.slice(0, 3), [
    { value: 't3', name: 'T3 Code', detail: 'Default · any provider', mark: 't3', disabled: false, custom: false },
    { value: 'orca', name: 'Orca', detail: 'Not installed', mark: 'orca', disabled: true, custom: false },
    { value: 'acp:claude', name: 'Claude Code', detail: 'ACP', mark: 'claude', disabled: false, custom: false },
  ]);

  const whenInstalled = agentOptions(agents, { installed: true });
  assert.deepEqual(whenInstalled[1], {
    value: 'orca',
    name: 'Orca',
    detail: 'Workspaces · any provider',
    mark: 'orca',
    disabled: false,
    custom: false,
  });

  // On non-macOS hosts (`supported: false`), the Orca card is hidden instead of showing "Not installed".
  const hiddenOnLinux = agentOptions([], { installed: false, supported: false });
  assert.equal(hiddenOnLinux.some((option) => option.value === 'orca'), false);

  const savedOrca = savedAgentDraft({
    backend: 'orca',
    agent: null,
    models: {},
    orca: { agent: 'cursor', model: 'gpt-5', effort: 'high' },
  });
  assert.deepEqual(savedOrca, {
    ...emptyAgentDraft(),
    choice: 'orca',
    model: '',
    orcaAgent: 'cursor',
    orcaModel: 'gpt-5',
    orcaEffort: 'high',
    fallbackBackend: 'orca',
  });
  assert.equal(agentDraftChanged(savedOrca, { ...savedOrca, orcaAgent: ' cursor ', orcaModel: ' gpt-5 ', orcaEffort: ' high ' }), false);
  assert.equal(agentDraftChanged(savedOrca, { ...savedOrca, orcaAgent: 'claude' }), true);
  assert.equal(agentDraftChanged(savedOrca, { ...savedOrca, orcaEffort: 'medium' }), true);
  assert.equal(agentDraftChanged(savedOrca, { ...savedOrca, orcaModel: '' }), true);

  // When model is blank, effort is ignored in both dirty checks and the saved payload (--effort requires --model).
  const savedBlankModel = savedAgentDraft({
    backend: 'orca',
    agent: null,
    models: {},
    orca: { agent: 'claude', model: null, effort: null },
  });
  assert.equal(
    agentDraftChanged(savedBlankModel, { ...savedBlankModel, orcaModel: '   ', orcaEffort: 'high' }),
    false,
    'leftover effort without a model is not a real change',
  );
  assert.deepEqual(
    agentChoice({ ...emptyAgentDraft(), choice: 'orca', orcaAgent: ' claude ', orcaModel: '   ', orcaEffort: 'high' }),
    { backend: 'orca', orca: { agent: 'claude', model: null, effort: null }, usageLimit: { action: 'ask' } },
  );
  assert.deepEqual(
    agentChoice({ ...emptyAgentDraft(), choice: 'orca', orcaAgent: ' ', orcaModel: ' claude-sonnet-4-5 ', orcaEffort: ' xhigh ' }),
    { backend: 'orca', orca: { agent: null, model: 'claude-sonnet-4-5', effort: 'xhigh' }, usageLimit: { action: 'ask' } },
  );

  // Saved Orca values stay available when another backend is active, so picking Orca restores them.
  const savedT3WithOrca = savedAgentDraft({
    backend: 't3',
    agent: null,
    models: {},
    orca: { agent: 'codex', model: 'o3', effort: 'medium' },
  });
  assert.equal(savedT3WithOrca.choice, 't3');
  assert.equal(savedT3WithOrca.orcaAgent, 'codex');

  assert.deepEqual(ORCA_EFFORT_OPTIONS.map((option) => option.value), ['', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(orcaEffortOptions('high').map((option) => option.value), ['', 'low', 'medium', 'high', 'xhigh']);
  assert.equal(orcaEffortOptions('max').at(-1)?.value, 'max', 'preserves a custom effort from agent-backend.json');

  // The Model catalog: Orca's default first, then its models, and a saved id Orca no longer lists stays selectable.
  assert.deepEqual(orcaModelOptions([{ id: 'claude-sonnet-4-5' }, { id: 'claude-opus-4-1' }], ''), [
    { value: '', label: 'Default' },
    { value: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5' },
    { value: 'claude-opus-4-1', label: 'claude-opus-4-1' },
  ]);
  assert.deepEqual(orcaModelOptions([{ id: 'claude-sonnet-4-5' }], 'claude-sonnet-4-5').map((option) => option.value), ['', 'claude-sonnet-4-5']);
  assert.deepEqual(orcaModelOptions([{ id: 'claude-sonnet-4-5' }], 'my-custom-model').at(-1), {
    value: 'my-custom-model',
    label: 'my-custom-model',
    detail: 'Saved',
  });

  assert.equal(
    orcaModelDescription({ installed: true, running: true, reachable: true, version: '1.4.278', agents: [] }),
    'Orca v1.4.278 · Connected. Empty uses Orca’s defaults.',
  );
  assert.equal(
    orcaModelDescription({ installed: true, running: false, reachable: false, version: null, agents: [] }),
    'Open Orca to pick from installed agents. Empty uses Orca’s defaults.',
  );
  assert.equal(orcaModelDescription(null, true), 'Checking Orca… Empty uses Orca’s defaults.');

  assert.equal(isT3Task({}), true);
  assert.equal(isT3Task({ backend: 't3' }), true);
  assert.equal(isT3Task({ backend: 'orca' }), false);
  assert.equal(isT3Task({ backend: 'orca:claude' }), false);
  assert.equal(isT3Task({ backend: 'acp:claude' }), false);
  assert.equal(taskRepliesLabel('t3'), 'Replies in T3');
  assert.equal(taskRepliesLabel('orca'), 'Replies in Orca');
  assert.equal(taskRepliesLabel('acp'), 'Replies in Jobs');
});
