import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { followActiveProfile } from '../app/main/active-profile-watch.ts';
import { readActiveProfile, writeActiveProfile } from '../src/active-profile.ts';

/** A profiles folder with three profiles. */
const fixture = (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), 'serra-active-profile-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = ['atlas', 'friday', 'scout'].map((name) => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, 'profile.json'), '{}\n');
    return dir;
  });
  return { root, atlas: dirs[0]!, friday: dirs[1]!, scout: dirs[2]! };
};

const waitFor = async (check: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check(), `timed out waiting for ${what}`);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

test('serra profile use switches the window once, through profiles.switch; the app recording its own pick does not', async (t) => {
  const { root, atlas, friday, scout } = fixture(t);
  let shown: string | null = atlas;
  const switched: string[] = [];
  const logs: string[] = [];
  // Like the app: a switch makes the window show the profile, and prefs.set records it.
  const follower = followActiveProfile({
    root,
    shown: () => shown,
    switchProfile: async (ref) => { switched.push(ref); shown = join(root, ref.replace(/^local\//, '')); follower.record(shown); },
    debounceMs: 20,
    log: (message) => logs.push(message),
  });
  t.after(() => follower.close());

  follower.record(atlas);
  assert.equal(readActiveProfile(root), atlas);
  await settle();
  assert.deepEqual(switched, [], 'the launch write is the app’s own');

  // The owner picks Friday in the app: it records it, and that is not a request to switch.
  shown = friday;
  follower.record(friday);
  await settle();
  assert.deepEqual(switched, []);

  // `serra profile use scout`.
  writeActiveProfile(root, scout);
  await waitFor(() => switched.length > 0, 'the switch');
  await settle();
  assert.deepEqual(switched, ['local/scout']);
  assert.equal(shown, scout);
  assert.deepEqual(logs, []);
});

test('a refused switch only logs, and a pointer at a folder that is not a listed profile is ignored', async (t) => {
  const { root, atlas, friday } = fixture(t);
  const tried: string[] = [];
  const logs: string[] = [];
  const follower = followActiveProfile({
    root,
    shown: () => atlas,
    switchProfile: async (ref) => { tried.push(ref); throw new Error('A bot update is switching versions. Try again when it finishes.'); },
    debounceMs: 20,
    log: (message) => logs.push(message),
  });
  t.after(() => follower.close());

  const elsewhere = mkdtempSync(join(tmpdir(), 'serra-not-listed-'));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  writeFileSync(join(elsewhere, 'profile.json'), '{}\n');
  writeActiveProfile(root, elsewhere);
  await settle();
  assert.deepEqual(tried, []);

  writeActiveProfile(root, friday);
  await waitFor(() => logs.length > 0, 'the log');
  assert.deepEqual(tried, ['local/friday']);
  assert.match(logs[0]!, /bot update is switching versions/);
});
