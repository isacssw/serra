// `serra`: set up and manage Serra from a shell, built for agents (docs/cli.md). Every command takes --json, nothing
// asks a question, exit codes are stable (`EXIT`) and every error says how to fix it. Tokens come only from stdin or
// an environment variable; no output carries one. The Mac app ships this file bundled (app/out/cli/serra.mjs) and
// Settings › Command line installs a `serra` that runs it; on Linux `scripts/install.sh` points `serra` at main.ts.
import { defaultProfileRoot } from '../config.ts';
import { restartBot } from '../bot-service.ts';
import { runCli as runBotCommand } from '../manage.ts';
import { scrub } from '../secrets.ts';
import { isSetupIncomplete } from '../setup-incomplete.ts';
import { COMMANDS, CliError, EXIT, EXIT_FOR, PASSTHROUGH, REFUSED, type CommandSpec, type Outcome } from './commands.ts';
import { cliEngine, resolveProfileDir, serraVersion, type CliEngine } from './engine.ts';

export interface SerraIo {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Whether stdin is a terminal: then nothing is read from it. */
  stdinIsTTY: boolean;
  readStdin(): Promise<string>;
  env: NodeJS.ProcessEnv;
  platform: string;
  /** The profiles folder. */
  root: string;
  /** The engine for a profile folder (tests hand in one with fakes). */
  engine?: (profileDir: string | null) => CliEngine;
  restartService?: (profileDir: string) => Promise<void>;
  /** The `pnpm bot` commands `serra` passes on (`PASSTHROUGH`). */
  botCommand?: (args: string[], log: (text: string) => void, error: (text: string) => void) => Promise<number>;
}

const GLOBAL_FLAGS = {
  json: { value: false, help: 'Print one JSON object on stdout: {"ok":true,...} or {"ok":false,"error":{"code","message","fix"}}.' },
  profile: { value: true, help: 'The profile to act on (its folder or bot name, or a path). Default: the one in use.' },
  help: { value: false, help: 'This help, or a command’s own with `serra <command> --help`.' },
} as const;

const EXIT_LINES = [
  `  ${EXIT.ok}  done`,
  `  ${EXIT.failed}  failed: Serra or the chat refused it (the error says why)`,
  `  ${EXIT.usage}  usage: an unknown command or flag, or a bad value`,
  `  ${EXIT.needsUser}  needs a person: a step only the owner can do (\`next\` lists it)`,
  `  ${EXIT.noProfile}  no profile: set up a bot, or pick one with \`serra profile use\``,
  `  ${EXIT.notRunning}  the bot isn’t running`,
  `  ${EXIT.refused}  refused: the serra command doesn’t do that (the error says where to)`,
];

const usageOf = (spec: CommandSpec): string => `serra ${spec.path.join(' ')}${spec.args ? ` ${spec.args}` : ''}`;

const helpText = (): string => {
  const width = Math.max(...COMMANDS.map((spec) => usageOf(spec).length)) - 'serra '.length;
  return [
    'serra: set up and manage your Serra bot from the command line.',
    'Built for agents: every command takes --json, nothing asks a question, exit codes are stable, and each error says how to fix it.',
    '',
    'Usage: serra <command> [options]',
    '',
    'Commands:',
    ...COMMANDS.map((spec) => `  ${usageOf(spec).slice('serra '.length).padEnd(width)}  ${spec.summary}`),
    '',
    'Options for every command:',
    '  --json             Print one JSON object on stdout: {"ok":true,...} or {"ok":false,"error":{"code","message","fix"}}.',
    '  --profile <name>   The profile to act on (its folder or bot name, or a path). Default: the one in use.',
    '  -h, --help         Help for a command: serra channel add --help',
    '',
    'Tokens: never in a command’s arguments, where shell history keeps them. Pipe them on stdin with --token-stdin',
    '(pbpaste | serra channel add telegram --token-stdin, or < a file), or set the environment variable the command names.',
    'Serra keeps them in the Keychain on a Mac and in the profile’s .env on Linux, and never prints them.',
    '',
    'The owner does these in the Serra app, never through this command: approving or discarding knowledge and',
    'answering approvals, editing the brief or policy, and removing a profile or a channel.',
    '',
    'Exit codes:',
    ...EXIT_LINES,
    '',
    `Also, for the service: serra ${PASSTHROUGH.filter((name) => name !== 'server').join('|')} (each takes --help).`,
    '`serra start` returns at once; `serra status` says when the bot is running. On a Linux server: serra server.',
    '',
    'Example: connect a Telegram bot and check it works',
    '  serra status                                         # the bot, its profile, channels and agent',
    '  serra channel add telegram                           # exits 3 and lists the steps: make the bot in @BotFather',
    '  pbpaste | serra channel add telegram --token-stdin   # the token from @BotFather, on stdin',
    '  # the owner opens the pairing link `next` shows, in Telegram',
    '  serra channel test telegram                          # the bot sends the owner a test message (exit 3 until paired, 5 if the bot is stopped)',
    '',
    `serra ${serraVersion()}. More: docs/cli.md in the Serra repository.`,
  ].join('\n');
};

const commandHelp = (spec: CommandSpec): string => {
  const flags = Object.entries({ ...spec.flags, ...GLOBAL_FLAGS });
  const width = Math.max(...flags.map(([name, flag]) => `--${name}${flag.value ? ' <value>' : ''}`.length));
  return [
    `Usage: ${usageOf(spec)} [options]`,
    '',
    spec.summary,
    ...(spec.details?.length ? ['', ...spec.details] : []),
    '',
    'Options:',
    ...flags.map(([name, flag]) => `  ${`--${name}${flag.value ? ' <value>' : ''}`.padEnd(width)}  ${flag.help}`),
    ...(spec.examples?.length ? ['', 'Examples:', ...spec.examples.map((example) => `  ${example}`)] : []),
    '',
    'Exit codes:',
    ...EXIT_LINES,
  ].join('\n');
};

const groupHelp = (group: string): string => {
  const specs = COMMANDS.filter((spec) => spec.path[0] === group);
  const width = Math.max(...specs.map((spec) => usageOf(spec).length));
  return [`Usage: serra ${group} <command> [options]`, '', ...specs.map((spec) => `  ${usageOf(spec).padEnd(width)}  ${spec.summary}`), '', `Help for one: serra ${group} ${specs[0]!.path[1]} --help`].join('\n');
};

/** A flag name that asks for a secret as an argument. Refused before anything runs, and its value is never shown. */
const SECRET_FLAG = /token|secret|password|passwd|api-?key|credential/i;

/** `pnpm bot` commands a Linux server still has, for its owner, that `serra` refuses. */
const SERVER_ONLY = ['proposals', 'settings', 'people', 'cleanup', 'task', 'interview'];

const TOKEN_IN_ARGS = new CliError('usage', 'One of the arguments looks like a token. Tokens never go in a command’s arguments.',
  'Pipe it on stdin with --token-stdin, or set the environment variable the command’s help names. Treat that token as exposed and make a new one.');

interface Parsed { words: string[]; flags: Map<string, string | true> }

const parseArgs = (argv: readonly string[], known: (name: string) => { value: boolean } | undefined): Parsed => {
  const words: string[] = [];
  const flags = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--') { words.push(...argv.slice(index + 1)); break; }
    if (arg === '-h') { flags.set('help', true); continue; }
    if (!arg.startsWith('--') || arg === '--') { words.push(arg); continue; }
    const equals = arg.indexOf('=');
    const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);
    if (SECRET_FLAG.test(name) && name !== 'token-stdin') {
      throw new CliError('usage', `--${name} isn’t accepted: tokens never go in a command’s arguments, where shell history and other programs can read them.`,
        'Pipe the token on stdin with --token-stdin, or set the environment variable the command’s help names. If you already typed it, treat it as exposed and make a new one.');
    }
    const spec = known(name);
    if (!spec) throw new CliError('usage', `Unknown option --${name}.`, 'Run the command with --help to see its options.');
    if (!spec.value) { if (inline !== undefined) throw new CliError('usage', `--${name} takes no value.`, 'Run the command with --help.'); flags.set(name, true); continue; }
    const value = inline ?? argv[index + 1];
    if (value === undefined || (inline === undefined && value.startsWith('--'))) throw new CliError('usage', `--${name} needs a value.`, 'Run the command with --help.');
    if (inline === undefined) index++;
    flags.set(name, value);
  }
  return { words, flags };
};

/** True when `words` starts with `path`. */
const startsWith = (words: readonly string[], path: readonly string[]): boolean => path.every((word, index) => words[index]?.toLowerCase() === word);

/** What a command's failure looks like to its caller, from any error. Messages are scrubbed before they print. */
const asCliError = (error: unknown): CliError => {
  if (error instanceof CliError) return error;
  if (isSetupIncomplete(error)) return new CliError('no_profile', 'Serra has no profile in use.', 'Set up a bot in the Serra app, or pick one: `serra profile list`, then `serra profile use <name>`.');
  return new CliError('failed', error instanceof Error ? error.message : String(error), 'Check `serra status`, then try again.');
};

/** Runs `serra` with `argv` and returns its exit code. Prints through `io` only. */
export const runSerra = async (argv: readonly string[], io: SerraIo): Promise<number> => {
  const secrets: string[] = [];
  const clean = (text: string): string => scrub(text, secrets);
  let json = argv.includes('--json');
  let commandName = '';
  const fail = (error: CliError): number => {
    const code = EXIT_FOR[error.code];
    if (json) io.stdout(clean(JSON.stringify({ ok: false, command: commandName || null, error: { code: error.code, message: error.message, fix: error.fix }, ...error.data })) + '\n');
    else {
      io.stderr(clean(`serra: ${error.message}\nFix: ${error.fix}\n`));
      const next = error.data.next;
      if (Array.isArray(next) && next.length) io.stderr(clean(`Next:\n${next.map((step, index) => `  ${index + 1}. ${String(step)}`).join('\n')}\n`));
    }
    return code;
  };

  // Beside the app (a Mac, or a Linux desktop whose `serra` the app installed) rather than on a server with no app.
  const desktop = io.platform === 'darwin' || io.env.SERRA_DESKTOP === '1';
  // Words before the first flag pick the command.
  const leading = argv.filter((arg, index) => !arg.startsWith('-') && argv[index - 1] !== '--profile');
  const refused = REFUSED.find((entry) => startsWith(leading, entry.path) && !COMMANDS.some((spec) => startsWith(leading, spec.path)));
  if (refused) {
    commandName = refused.path.join(' ');
    const onServer = !desktop && refused.path.length === 1 && SERVER_ONLY.includes(refused.path[0]!)
      ? ` On a server with no app, the owner runs \`pnpm bot ${refused.path[0]}\` in Serra’s folder.` : '';
    return fail(new CliError('refused', `\`serra ${commandName}\` isn’t something the serra command does.`, `${refused.why}${onServer}`));
  }

  const passthrough = PASSTHROUGH.find((name) => leading[0] === name);
  if (passthrough) {
    commandName = passthrough;
    if (passthrough === 'server' && io.platform === 'darwin') {
      return fail(new CliError('refused', '`serra server` is for a Linux server, not this Mac.',
        'Run it on the server, where ./scripts/install.sh put `serra`. To use a server from this Mac, add it in the Serra app.'));
    }
    if (passthrough === 'server' && desktop) {
      return fail(new CliError('refused', '`serra server` is for a Linux server, not a computer that runs the Serra app.',
        'Run it on the server, where ./scripts/install.sh put `serra`. To use a server from here, add it in the Serra app.'));
    }
    const at = argv.findIndex((arg) => arg === '--profile');
    if (at !== -1 && (argv[at + 1] === undefined || argv[at + 1]!.startsWith('-'))) return fail(new CliError('usage', '--profile needs a name.', 'Run `serra profile list` for the names.'));
    if (argv.some((arg) => arg.startsWith('--json='))) return fail(new CliError('usage', '--json takes no value.', 'Use --json on its own.'));
    const tokenFlag = argv.find((arg) => arg.startsWith('--') && arg !== '--token-stdin' && SECRET_FLAG.test(arg.slice(2).split('=')[0]!));
    if (tokenFlag || argv.some((arg) => scrub(arg) !== arg)) return fail(TOKEN_IN_ARGS);
    // The `pnpm bot` command as it is, on the profile in use unless --profile names one.
    const args = argv.filter((arg) => passthrough === 'tools' || arg !== '--json').flatMap((arg) => arg.startsWith('--profile=') ? ['--profile', arg.slice('--profile='.length)] : [arg]);
    const given = args.indexOf('--profile');
    const named = given === -1 ? undefined : args[given + 1];
    if (named && !named.includes('/')) {
      try { args[given + 1] = resolveProfileDir(io.root, named, io.env) ?? named; } catch (error) { return fail(asCliError(new CliError('usage', error instanceof Error ? error.message : String(error), 'Run `serra profile list` for the names.'))); }
    }
    if (passthrough !== 'server' && given === -1 && !args.includes('--help')) {
      let dir: string | null = null;
      try { dir = resolveProfileDir(io.root, null, io.env); } catch { /* the command says --profile is needed */ }
      if (dir) args.push('--profile', dir);
    }
    const run = io.botCommand ?? ((list, log, error) => runBotCommand(list, { log, error }));
    // `serra server pair --ssh` hands the Mac its device token on stdout (src/gateway/ssh.ts): that stays as it is.
    const handsOver = passthrough === 'server' && args.includes('pair') && args.includes('--ssh');
    if (!json || passthrough === 'tools' || handsOver) {
      return run(args, (text) => io.stdout(handsOver ? `${text}\n` : `${clean(text)}\n`), (text) => io.stderr(`${clean(text)}\n`));
    }
    const output: string[] = [];
    const errors: string[] = [];
    const code = await run(args, (text) => output.push(clean(text)), (text) => errors.push(clean(text)));
    if (code === 0) { io.stdout(`${JSON.stringify({ ok: true, command: commandName, output })}\n`); return EXIT.ok; }
    return fail(new CliError('failed', errors.at(-1) ?? output.at(-1) ?? `serra ${commandName} failed.`, 'The output says why. Run it without --json to read it as text.', { output, errors }));
  }

  const spec = COMMANDS.filter((each) => startsWith(leading, each.path)).sort((a, b) => b.path.length - a.path.length)[0];
  let parsed: Parsed;
  try {
    parsed = parseArgs(argv, (name) => (spec?.flags ?? {})[name] ?? (GLOBAL_FLAGS as Record<string, { value: boolean }>)[name]);
  } catch (error) { return fail(asCliError(error)); }
  json = parsed.flags.has('json');

  if (!spec) {
    if (leading.length === 0 || leading[0] === 'help') { io.stdout(`${helpText()}\n`); return EXIT.ok; }
    const group = leading[0]!.toLowerCase();
    if (COMMANDS.some((each) => each.path[0] === group) && (leading.length === 1 || parsed.flags.has('help'))) {
      if (parsed.flags.has('help') || leading.length === 1) {
        if (json || leading.length === 1 && !parsed.flags.has('help')) {
          commandName = group;
          return fail(new CliError('usage', `\`serra ${group}\` needs a command.`, `Use one of: ${COMMANDS.filter((each) => each.path[0] === group).map((each) => `serra ${each.path.join(' ')}`).join(', ')}.`));
        }
        io.stdout(`${groupHelp(group)}\n`);
        return EXIT.ok;
      }
    }
    return fail(new CliError('usage', 'Unknown command.', 'Run `serra --help` for the commands.'));
  }
  commandName = spec.path.join(' ');
  if (parsed.flags.has('help')) { io.stdout(`${commandHelp(spec)}\n`); return EXIT.ok; }

  const positionals = parsed.words.slice(spec.path.length);
  if (positionals.some((word) => scrub(word) !== word)) return fail(TOKEN_IN_ARGS);
  if (positionals.length < (spec.min ?? 0) || positionals.length > (spec.max ?? Infinity)) {
    return fail(new CliError('usage', positionals.length < (spec.min ?? 0) ? `Missing ${spec.args ?? 'an argument'}.` : 'Too many arguments.', `Usage: ${usageOf(spec)}. Run it with --help.`));
  }

  const named = parsed.flags.get('profile');
  let profileDir: string | null;
  try { profileDir = resolveProfileDir(io.root, typeof named === 'string' ? named : null, io.env); }
  catch (error) { return fail(new CliError('usage', error instanceof Error ? error.message : String(error), 'Run `serra profile list` for the names.')); }
  if (spec.profile && !profileDir) {
    return fail(new CliError('no_profile', 'No profile is in use.', 'Set up a bot in the Serra app (or `pnpm run setup` on a server), or pick one: `serra profile list`, then `serra profile use <name>`.'));
  }
  let engine: CliEngine;
  try {
    engine = (io.engine ?? ((dir) => cliEngine({ root: io.root, profileDir: dir, platform: io.platform })))(profileDir);
  } catch (error) { return fail(asCliError(error)); }
  try {
    const outcome: Outcome = await spec.run({
      handlers: engine.handlers,
      profileDir: engine.profileDir(),
      positionals,
      flag: (name) => parsed.flags.get(name),
      env: io.env,
      platform: io.platform,
      desktop,
      readStdin: async (what) => {
        if (io.stdinIsTTY) throw new CliError('usage', `Nothing to read ${what} from: stdin is a terminal, and this command never asks.`, `Pipe ${what} in, like: pbpaste | ${usageOf(spec)} ...`);
        return io.readStdin();
      },
      restartService: io.restartService ?? ((dir) => restartBot(dir)),
      secret: (value) => { secrets.push(value); },
    });
    if (json) io.stdout(clean(JSON.stringify({ ok: true, command: commandName, ...outcome.data, ...(outcome.next?.length ? { next: outcome.next } : {}) })) + '\n');
    else {
      io.stdout(clean(`${outcome.text.join('\n')}\n`));
      if (outcome.next?.length) io.stdout(clean(`Next:\n${outcome.next.map((step, index) => `  ${index + 1}. ${step}`).join('\n')}\n`));
    }
    return EXIT.ok;
  } catch (error) {
    return fail(asCliError(error));
  } finally {
    engine.close();
  }
};

const readAll = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin as AsyncIterable<Buffer | string>) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString('utf8');
};

/** Runs `serra` in this process with its arguments, stdin and environment, then exits with its code. */
export const main = async (): Promise<void> => {
  const code = await runSerra(process.argv.slice(2), {
    stdout: (text) => { process.stdout.write(text); },
    stderr: (text) => { process.stderr.write(text); },
    stdinIsTTY: process.stdin.isTTY === true,
    readStdin: readAll,
    env: process.env,
    platform: process.platform,
    root: defaultProfileRoot,
  });
  // The status socket and any timers would keep Node alive; a command is done once it has printed.
  process.stdout.write('', () => process.exit(code));
};
