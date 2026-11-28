import { rollback } from '../deploy.ts';
import type { Command } from '../manage.ts';

const command: Command = {
  summary: 'Switch the service back to the previous installation.',
  usage: ['pnpm bot rollback --profile /absolute/profile'],
  service: true,
  async run({ profileDir, log }) {
    // Says itself whether the earlier bot is back and connected, or stays stopped; fails when it isn't.
    await rollback(profileDir, { log });
  },
};
export default command;
