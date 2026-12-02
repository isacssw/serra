import assert from 'node:assert/strict';
import test from 'node:test';
import { routeForPath } from '../app/renderer/routes.ts';
import { CLI_DOCS_URL, installedView, NEXT_COMMAND } from '../app/renderer/screens/settings/command-line.logic.ts';

test('Settings › Command line is in the App group and opens with no profile', () => {
  const route = routeForPath('/settings/command-line');
  assert.equal(route?.label, 'Command line');
  assert.equal(route?.group, 'App');
  assert.ok(route && !('needs' in route));
});

test('once installed, the page says where; off PATH it gives the one line to add', () => {
  assert.deepEqual(installedView({ path: '/Users/you/.local/bin/serra', onPath: true }), {
    where: 'Installed at ~/.local/bin/serra. Open a new terminal to use it.',
    pathLine: null,
  });
  const off = installedView({ path: '/Users/you/.local/bin/serra', onPath: false });
  assert.match(off.where, /^Installed at ~\/\.local\/bin\/serra, which isn’t on your PATH yet\. Add this line to ~\/\.zshrc/);
  assert.equal(off.pathLine, 'export PATH="$HOME/.local/bin:$PATH"');
  assert.equal(NEXT_COMMAND, 'serra --help');
  assert.match(CLI_DOCS_URL, /\/docs\/cli\.md$/);
});
