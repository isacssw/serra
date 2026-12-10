import { createInterface } from 'node:readline';
import { isAbsolute } from 'node:path';
import { isRecord, parseJson } from '../json-guards.ts';
import { readText, searchText } from '../kb.ts';
import type { Command } from '../manage.ts';

/** The notes server's tools, as Claude Code names them: `mcp__<server>__kb_search` and `mcp__<server>__kb_read`. */
export const NOTES_TOOLS = [
  {
    name: 'kb_search',
    description: "Search the owner's notes. Plain words; returns the best matching section of up to 8 pages, with each page's name, dates and marks.",
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'kb_read',
    description: 'Open one whole page of the notes, by the page name kb_search printed.',
    inputSchema: { type: 'object', properties: { page: { type: 'string' } }, required: ['page'] },
    annotations: { readOnlyHint: true },
  },
] as const;

/** One JSON-RPC message in, the reply out (null for a notification). Only reads `dir`. */
export const notesServerReply = (dir: string, message: unknown): Record<string, unknown> | null => {
  if (!isRecord(message) || message.id === undefined) return null;
  const { id, method } = message;
  const params = isRecord(message.params) ? message.params : {};
  const result = (value: unknown) => ({ jsonrpc: '2.0', id, result: value });
  if (method === 'initialize') {
    return result({ protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1' } });
  }
  if (method === 'ping') return result({});
  if (method === 'tools/list') return result({ tools: NOTES_TOOLS });
  if (method === 'tools/call') {
    const input = isRecord(params.arguments) ? params.arguments : {};
    if (params.name !== 'kb_search' && params.name !== 'kb_read') return { jsonrpc: '2.0', id, error: { code: -32602, message: `No tool ${String(params.name)}` } };
    // A page that can't be read is the tool's failure, answered to this call, never the server's.
    try {
      const text = params.name === 'kb_search' ? searchText(dir, typeof input.query === 'string' ? input.query : '') : readText(dir, typeof input.page === 'string' ? input.page : '');
      return result({ content: [{ type: 'text', text }] });
    } catch (error) {
      return result({ content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true });
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `No method ${String(method)}` } };
};

const command: Command = {
  summary: "Search or read a worker's knowledge snapshot, or serve it to an agent as the read-only `notes` MCP server.",
  usage: [
    'pnpm bot kb search /absolute/snapshot words to look for',
    'pnpm bot kb read /absolute/snapshot owner/role.md',
    'pnpm bot kb mcp /absolute/snapshot',
  ],
  profile: false,
  async run({ args, log }) {
    const [, action, dir, ...rest] = args;
    if (!dir || !isAbsolute(dir)) throw new Error('kb needs the absolute path of a knowledge snapshot, like: pnpm bot kb search /absolute/snapshot words');
    if (action === 'search') return log(searchText(dir, rest.join(' ')));
    if (action === 'read') return log(readText(dir, rest.join(' ')));
    if (action !== 'mcp') throw new Error(`Unknown kb action: ${String(action)}. Use search, read or mcp.`);
    const lines = createInterface({ input: process.stdin });
    for await (const line of lines) {
      const reply = notesServerReply(dir, parseJson(line));
      if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
    }
  },
};
export default command;
