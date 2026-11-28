// What a release built before a feature can't run of what a profile uses: alpha.9 before the bot moves on, or after a
// rollback. Read from the release's own code, so nothing goes by version numbers.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readAgentBackend } from './agent/acp-agents.ts';
import { EVE_AGENT_ID } from './agent/eve-cloud.ts';
import { readProfileFile } from './config.ts';

const CHATS = { telegram: 'Telegram', discord: 'Discord' } as const;

/** Whether the release has no `src/<part>`. False for a release that is gone or unreadable: nothing is known. */
export const releaseLacks = (release: string, part: string): boolean =>
  existsSync(join(release, 'src')) && !existsSync(join(release, 'src', part));

/** What stops working if the bot goes back to `release`, one short sentence each. Empty when nothing does. */
export const rollbackPauses = (directory: string, release: string): string[] => {
  const lines: string[] = [];
  try {
    const connected = readProfileFile(directory).channels ?? {};
    const names = (['telegram', 'discord'] as const).filter((chat) => connected[chat] && releaseLacks(release, chat)).map((chat) => CHATS[chat]);
    if (names.length) lines.push(`${names.join(' and ')} ${names.length > 1 ? 'pause' : 'pauses'} until the bot is updated again.`);
    const agent = readAgentBackend(directory);
    if (agent.backend === 'acp' && agent.agent === EVE_AGENT_ID && releaseLacks(release, 'agent/eve-cloud.ts')) lines.push('Jobs on eve won’t run until the bot is updated again.');
  } catch { /* a broken profile: rollback still runs, and says what happens */ }
  return lines;
};
