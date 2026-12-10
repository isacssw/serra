// What a release built before a feature can't run of what a profile uses: alpha.9 before the bot moves on, or after a
// rollback. Read from the release's own code, so nothing goes by version numbers.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readAgentBackend } from './agent/acp-agents.ts';
import { EVE_AGENT_ID } from './agent/eve-cloud.ts';
import { readProfileFile } from './config.ts';
import { isRecord, isString, readJsonOrNull } from './lib/guards.ts';
import { readState } from './state.ts';

const CHATS = { telegram: 'Telegram', discord: 'Discord', clickup: 'ClickUp' } as const;

/** Whether the release has no `src/<part>`. False for a release that is gone or unreadable: nothing is known. */
export const releaseLacks = (release: string, part: string): boolean =>
  existsSync(join(release, 'src')) && !existsSync(join(release, 'src', part));

/** The installed bot's release, from `active.json`, or null when nothing is installed. */
export const installedRelease = (directory: string): string | null => {
  const release = readJsonOrNull(join(directory, 'active.json'), isRecord)?.release;
  return isString(release) ? release : null;
};

/** The code a release needs to run eve on Vercel, Orca or Capy. */
const EVE_PART = 'agent/eve-cloud.ts';
const ORCA_PART = 'agent/orca.ts';
const CAPY_PART = 'agent/capy.ts';
const FEATURES = {
  telegram: ['telegram', 'Telegram'],
  discord: ['discord', 'Discord'],
  clickup: ['clickup', 'ClickUp'],
  eve: [EVE_PART, 'eve on Vercel'],
  orca: [ORCA_PART, 'Orca'],
  capy: [CAPY_PART, 'Capy'],
} as const;

/**
 * Refuses what the installed bot can't run: its active release has no code for it. A bot from before Telegram, Discord
 * and eve on Vercel (alpha.9) refuses a profile that names one of those chats, and fails every job on an eve agent it
 * doesn't know, so saving either while that bot still runs (the bot updates once no job is running) would break it. A
 * bot from before ClickUp (alpha.10) starts with ClickUp connected but can't serve it, so connecting waits for it too.
 * Nothing installed yet, or a release gone: nothing to protect.
 */
export const needsNewerBot = (directory: string, feature: keyof typeof FEATURES): void => {
  const release = installedRelease(directory);
  const [part, name] = FEATURES[feature];
  if (release === null || !releaseLacks(release, part)) return;
  throw new Error(`Update the bot first: it runs an older Serra without ${name}. It updates once no job is running, or press Update now in Settings › Updates.`);
};

/** What stops working if the bot goes back to `release`, one short sentence each. Empty when nothing does. */
export const rollbackPauses = (directory: string, release: string): string[] => {
  const lines: string[] = [];
  try {
    const connected = readProfileFile(directory).channels ?? {};
    const names = (['telegram', 'discord', 'clickup'] as const).filter((chat) => connected[chat] && releaseLacks(release, chat)).map((chat) => CHATS[chat]);
    const listed = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}` : names[0];
    if (listed) lines.push(`${listed} ${names.length > 1 ? 'pause' : 'pauses'} until the bot is updated again.`);
  } catch { /* a broken profile: rollback still runs, and says what happens */ }
  let warnedOrca = false;
  try {
    const agent = readAgentBackend(directory);
    if (agent.backend === 'acp' && agent.agent === EVE_AGENT_ID && releaseLacks(release, EVE_PART)) lines.push('Jobs on eve won’t run until the bot is updated again.');
    if (agent.backend === 'orca' && releaseLacks(release, ORCA_PART)) {
      lines.push('Jobs on Orca won’t run until the bot is updated again.');
      warnedOrca = true;
    }
    if (agent.backend === 'capy' && releaseLacks(release, CAPY_PART)) lines.push('New work runs on T3 until the bot is updated again.');
  } catch { /* a broken agent-backend.json: rollback still runs */ }
  if (!warnedOrca && releaseLacks(release, ORCA_PART)) {
    try {
      const hasOrcaJobs = Object.values(readState(join(directory, 'state.json')).jobs)
        .some((job) => job.backend === 'orca' || job.backend?.startsWith('orca:'));
      if (hasOrcaJobs) lines.push('Saved Orca threads can’t be followed until the bot is updated again.');
    } catch { /* a broken state.json: rollback still runs */ }
  }
  if (releaseLacks(release, CAPY_PART)) {
    try {
      const hasCapyJobs = Object.values(readState(join(directory, 'state.json')).jobs).some((job) => job.backend === 'capy');
      if (hasCapyJobs) lines.push('Saved Capy threads can’t be followed until the bot is updated again.');
    } catch { /* a broken state.json: rollback still runs */ }
  }
  return lines;
};
