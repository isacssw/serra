/** ClickUp's IDs as the core keeps them: `clickup:<id>` for a channel or a member (`src/chat/connection.ts`). */
import { chatId, rawId } from '../chat/connection.ts';

export const CLICKUP = 'clickup';
export const clickupId = (raw: string): string => chatId(CLICKUP, raw);
export const clickupRaw = (id: string): string => rawId(CLICKUP, id);

/**
 * The reactions Serra puts on a person's message, by ClickUp's lower-case emoji names: seen and being worked on, and held
 * for an update (as 👀 and ⏳ on Slack). Assumption: ClickUp names emoji as Slack does; a name it doesn't take is a 400,
 * which Serra lets pass.
 */
export const REACTIONS = { seen: 'eyes', held: 'hourglass_flowing_sand' } as const;
