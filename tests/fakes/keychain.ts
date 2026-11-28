// A fake macOS `security` backed by a JSON file: never the real Keychain. Items are keyed `service/account`.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

export const fakeKeychain = (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), 'serra-keychain-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, 'items.json');
  const calls = join(root, 'calls.log');
  const refuseDelete = join(root, 'refuse-delete');
  writeFileSync(store, '{}');
  writeFileSync(calls, '');
  const security = join(root, 'security');
  // Plain JS: it runs outside the repo, without type stripping.
  writeFileSync(security, `#!${process.execPath}
const fs = require('node:fs');
const store = ${JSON.stringify(store)};
let args = process.argv.slice(2);
if (args[0] === '-i') args = (fs.readFileSync(0, 'utf8').trim().match(/"[^"]*"|\\S+/g) || []).map((a) => a.replace(/^"|"$/g, ''));
fs.appendFileSync(${JSON.stringify(calls)}, args.filter((a, i) => args[i - 1] !== '-w').join(' ') + '\\n');
const items = JSON.parse(fs.readFileSync(store, 'utf8'));
const opt = (flag) => args[args.indexOf(flag) + 1];
const key = opt('-s') + '/' + opt('-a');
const missing = () => { process.stderr.write('security: The specified item could not be found in the keychain.\\n'); process.exit(44); };
if (args[0] === 'add-generic-password') { items[key] = opt('-w'); fs.writeFileSync(store, JSON.stringify(items)); process.exit(0); }
if (!(key in items)) missing();
if (args[0] === 'delete-generic-password') {
  if (fs.existsSync(${JSON.stringify(refuseDelete)})) { process.stderr.write('security: User interaction is not allowed.\\n'); process.exit(36); }
  delete items[key]; fs.writeFileSync(store, JSON.stringify(items)); process.exit(0);
}
process.stdout.write(args.includes('-w') ? items[key] + '\\n' : 'keychain: "login.keychain-db"\\n');
`);
  chmodSync(security, 0o755);
  return {
    tools: { security, timeoutMs: 5_000 },
    items: () => JSON.parse(readFileSync(store, 'utf8')) as Record<string, string>,
    put: (key: string, value: string) => writeFileSync(store, JSON.stringify({ ...JSON.parse(readFileSync(store, 'utf8')), [key]: value })),
    /** Every command it was asked to run, without values. */
    calls: () => readFileSync(calls, 'utf8'),
    /** From now on deleting fails, as a locked Keychain would. */
    refuseDeletes: () => writeFileSync(refuseDelete, ''),
  };
};
