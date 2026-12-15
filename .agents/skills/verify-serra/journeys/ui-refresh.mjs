// The UI refresh: Graphite stays the default for an existing user; Settings › Appearance › Accent switches the palette
// by mouse and by keyboard (focus visible), saves it, and ⌘K offers it; screen changes, dialogs and the theme control
// move, and with reduced motion nothing travels. Each motion is filmed from Chromium's own frames (CDP screencast) to
// `clips/<name>/` in the evidence folder, for GIFs.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export default async ({ page, out, assert, need, note, shot, go }) => {
  /** Films `act` at the screen's own frame rate, plus a short settle. */
  const clip = async (name, act) => {
    const dir = join(out, 'clips', name);
    mkdirSync(dir, { recursive: true });
    const cdp = await page.context().newCDPSession(page);
    const times = [];
    let recording = true;
    cdp.on('Page.screencastFrame', async (frame) => {
      // Frames still in flight after the stop belong to the restored window size: drop them.
      if (!recording) return;
      writeFileSync(join(dir, `${String(times.length).padStart(4, '0')}.jpg`), Buffer.from(frame.data, 'base64'));
      times.push(frame.metadata.timestamp);
      await cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
    });
    // One fixed viewport, the smoke screenshots' size: the window alone can report two sizes and mix frame scales.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
    await page.waitForFunction(() => window.innerWidth === 1280 && window.innerHeight === 820);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, everyNthFrame: 1, maxWidth: 1280, maxHeight: 820 });
    try { await page.waitForTimeout(300); await act(); await page.waitForTimeout(700); }
    finally {
      recording = false;
      await cdp.send('Page.stopScreencast').catch(() => {});
      await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
      writeFileSync(join(dir, 'times.json'), JSON.stringify(times));
      await cdp.detach().catch(() => {});
    }
    note(`clip ${name}: ${times.length} frames`);
  };
  const html = () => page.evaluate(() => ({
    accent: document.documentElement.dataset.accent ?? null,
    theme: document.documentElement.dataset.theme ?? null,
    overrides: [...document.documentElement.style].filter((name) => name.startsWith('--color-')).length,
  }));
  const prefs = () => page.evaluate(() => window.serra.app.getPrefs());
  const until = async (check, ms = 3000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) { if (await check()) return true; await page.waitForTimeout(50); }
    return check();
  };
  // Count view transitions as they start, to tell an animated screen change from an instant one.
  await page.evaluate(() => {
    window.__transitions = 0;
    const start = document.startViewTransition?.bind(document);
    if (start) document.startViewTransition = (arg) => { window.__transitions += 1; return start(arg); };
  });
  const transitions = () => page.evaluate(() => window.__transitions);

  const chooser = page.getByRole('button', { name: 'Continue with Friday' });
  await chooser.waitFor({ timeout: 15_000 }).catch(() => {});
  need(await chooser.isVisible(), 'the setup chooser with Friday and Scout did not show');
  await chooser.click();
  await page.waitForFunction(() => location.hash.startsWith('#/setup/'), null, { timeout: 10_000 });
  await go('/settings/appearance');
  await page.locator('[data-serra-main] h1', { hasText: 'Appearance' }).waitFor({ timeout: 10_000 });
  await page.evaluate(() => window.serra.app.setPrefs({ theme: 'light' }));
  await page.locator('[data-serra-main] input[data-theme-option="light"]').click({ force: true });

  // 1. An existing user opens on Graphite: no palette, no override, the original look.
  const start = await html();
  const saved = await prefs();
  assert('an existing user opens on Graphite', saved.accent === 'graphite' && start.accent === null && start.overrides === 0, JSON.stringify({ saved: saved.accent, ...start }));
  await shot('appearance-graphite');

  // 2. Each palette by mouse: the window follows at once and the pref is saved.
  const cards = page.locator('[data-accent-card]');
  assert('Appearance shows five accent cards', (await cards.count()) === 5, `${await cards.count()} cards`);
  if ((await cards.count()) === 5) {
    await clip('accent-picker', async () => {
      for (const accent of ['iris', 'tide', 'jade', 'dune']) {
        await page.locator(`[data-accent-card="${accent}"]`).click();
        await page.waitForTimeout(650);
      }
    });
    for (const accent of ['iris', 'tide', 'jade', 'dune', 'graphite']) {
      await page.locator(`[data-accent-card="${accent}"]`).click();
      const ok = await until(async () => (await html()).accent === (accent === 'graphite' ? null : accent) && (await prefs()).accent === accent);
      assert(`clicking ${accent} shows and saves it`, ok, JSON.stringify(await html()));
    }
    assert('back on Graphite, <html> holds no colour override', (await html()).overrides === 0, JSON.stringify(await html()));

    // 3. By keyboard: Tab reaches the picker, arrows move the choice, and focus is drawn.
    await page.locator('input[data-accent-option="graphite"]').focus();
    await page.keyboard.press('ArrowRight');
    const keyed = await until(async () => (await html()).accent === 'iris');
    assert('the arrow key moves the accent to the next palette', keyed, JSON.stringify(await html()));
    const ring = await page.evaluate(() => {
      const label = document.activeElement?.closest('label');
      if (!label) return null;
      const style = getComputedStyle(label);
      return { style: style.outlineStyle, width: style.outlineWidth };
    });
    assert('the focused card shows a focus ring', ring?.style === 'solid' && parseFloat(ring.width) >= 2, JSON.stringify(ring));
    await shot('appearance-iris-keyboard-focus');
  }

  // 4. The theme control's raised segment slides to the choice.
  await clip('theme-thumb', async () => {
    for (const theme of ['dark', 'system', 'light', 'dark']) {
      await page.locator(`[data-serra-main] input[data-theme-option="${theme}"]`).click({ force: true });
      await page.waitForTimeout(700);
    }
  });
  const thumb = await page.evaluate(() => {
    const on = document.querySelector('[data-serra-main] [role=radiogroup] [data-on]');
    const pill = document.querySelector('[data-serra-main] [role=radiogroup] [data-thumb]');
    if (!on || !pill) return null;
    const a = on.getBoundingClientRect(); const b = pill.getBoundingClientRect();
    return { dx: Math.round(Math.abs(a.left - b.left)), dw: Math.round(Math.abs(a.width - b.width)) };
  });
  assert('the theme thumb rests under the chosen segment', thumb !== null && thumb.dx <= 1 && thumb.dw <= 1, JSON.stringify(thumb));
  await shot('appearance-iris-dark');
  // A colour change fades the window as one picture: while it runs, the screen is not a separate layer.
  const fade = await page.evaluate(async () => {
    document.querySelector('[data-serra-main] input[data-theme-option="light"]')?.click();
    await new Promise((r) => requestAnimationFrame(r));
    const main = document.querySelector('[data-serra-main]');
    const during = { crossfade: 'crossfade' in document.documentElement.dataset, name: main ? getComputedStyle(main).viewTransitionName : null };
    await new Promise((r) => setTimeout(r, 600));
    return { during, after: { crossfade: 'crossfade' in document.documentElement.dataset, name: main ? getComputedStyle(main).viewTransitionName : null } };
  });
  assert('a theme change cross-fades the whole window as one layer', fade.during.crossfade && fade.during.name === 'none' && !fade.after.crossfade && fade.after.name === 'serra-main', JSON.stringify(fade));

  // 5. Screen changes: a sidebar click runs a view transition; the selection is one gliding pill.
  await page.locator('[data-serra-sidebar] a[data-settings-back]').click();
  await page.locator('[data-serra-main] h1').waitFor();
  const before = await transitions();
  await clip('screen-change', async () => {
    for (const route of ['knowledge-overview', 'pages', 'about-me', 'jobs-needs-you']) {
      await page.locator(`[data-serra-sidebar] a[data-route="${route}"]`).click();
      await page.waitForTimeout(650);
    }
  });
  const after = await transitions();
  assert('a sidebar click changes screens through a view transition', after - before >= 4, `${after - before} transitions for 4 clicks`);
  const pill = await page.evaluate(() => {
    const pills = [...document.querySelectorAll('[data-serra-sidebar] nav:not([hidden]) [data-nav-pill]')];
    return { count: pills.length, name: pills[0] ? getComputedStyle(pills[0]).viewTransitionName : null, row: pills[0]?.closest('a')?.dataset.route ?? null };
  });
  assert('one selection pill, on the current row, named for the glide', pill.count === 1 && pill.name === 'serra-nav-current' && pill.row === 'jobs-needs-you', JSON.stringify(pill));
  // Into Settings swaps the sidebar menu: the selection must fade with its menu, so it is unnamed before the old menu
  // is pictured (the click handler runs transitionTo synchronously), and named again once the swap is over.
  const swap = await page.evaluate(() => {
    const pill = () => document.querySelector('[data-serra-sidebar] nav:not([hidden]) [data-nav-pill]');
    document.querySelector('[data-serra-sidebar] a[aria-keyshortcuts$="+,"]')?.click();
    return { flag: 'menuswap' in document.documentElement.dataset, name: pill() ? getComputedStyle(pill()).viewTransitionName : null };
  });
  await page.waitForTimeout(700);
  const settled = await page.evaluate(() => {
    const pill = document.querySelector('[data-serra-sidebar] nav:not([hidden]) [data-nav-pill]');
    return { flag: 'menuswap' in document.documentElement.dataset, name: pill ? getComputedStyle(pill).viewTransitionName : null, settings: location.hash.startsWith('#/settings') };
  });
  assert('entering Settings fades the selection with its menu instead of gliding it across', swap.flag && swap.name === 'none' && !settled.flag && settled.name === 'serra-nav-current' && settled.settings, JSON.stringify({ swap, settled }));
  await page.locator('[data-serra-sidebar] a[data-settings-back]').click();
  await page.waitForTimeout(700);

  // 6. ⌘K: the palette rises in on a spring and falls away on Escape.
  await clip('command-palette', async () => {
    await page.keyboard.press('Meta+K');
    await page.waitForTimeout(600);
    await page.keyboard.type('accent', { delay: 40 });
    await page.waitForTimeout(500);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  });
  await page.keyboard.press('Meta+K');
  await page.keyboard.type('switch accent', { delay: 20 });
  const offered = await until(() => page.locator('dialog[data-command-palette] [role=option]', { hasText: 'Switch accent' }).count().then((n) => n > 0));
  assert('⌘K offers Switch accent…', offered);
  await page.keyboard.press('Escape');

  // 7. A dialog: Settings › Add… opens and closes with motion.
  await go('/settings/appearance');
  await page.locator('[data-serra-main] h1', { hasText: 'Appearance' }).waitFor();
  let exit = null;
  await clip('dialog', async () => {
    await page.locator('[data-serra-sidebar] [data-settings-add]').click();
    await page.waitForTimeout(700);
    await page.keyboard.press('Escape');
    // Just after Escape the dialog is closed but still on screen, its content in place, fading out.
    exit = await page.evaluate(() => {
      const dialog = document.querySelector('dialog:has([data-pair-step])');
      return {
        kept: Boolean(dialog?.querySelector('[data-pair-step]')),
        open: dialog?.open ?? null,
        fading: (dialog?.getAnimations() ?? []).some((animation) => animation.transitionProperty === 'opacity'),
      };
    });
    await page.waitForTimeout(400);
  });
  const gone = await page.evaluate(() => document.querySelector('dialog [data-pair-step]') === null);
  assert('the Add dialog fades out when it closes, then lets go of its content', exit?.kept === true && exit.open === false && exit.fading === true && gone, JSON.stringify({ exit, gone }));

  // 8. Reduced motion: nothing travels, screen changes are instant, fades stay.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const tokens = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return { rise: style.getPropertyValue('--motion-rise').trim(), press: style.getPropertyValue('--motion-press').trim() };
  });
  assert('reduced motion zeroes travel and press', tokens.rise === '0px' && tokens.press === '1', JSON.stringify(tokens));
  await page.locator('[data-serra-sidebar] a[data-settings-back]').click();
  await page.locator('[data-serra-main] h1').waitFor();
  const reducedBefore = await transitions();
  await page.locator('[data-serra-sidebar] a[data-route="pages"]').click();
  await page.waitForTimeout(300);
  assert('with reduced motion a screen change is instant', (await transitions()) === reducedBefore, `${(await transitions()) - reducedBefore} transitions`);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Leave the world as found.
  await page.evaluate(() => window.serra.app.setPrefs({ accent: 'graphite', theme: 'system' }));
};
