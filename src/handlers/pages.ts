// Knowledge pages (APP-20), on the services in src/knowledge.ts. Handlers only check input and call them.
import { join } from 'node:path';
import { readProfileFile } from '../config.ts';
import { createKnowledge, profileRoots, type KnowledgeRoot } from '../knowledge.ts';
import { createJournal } from '../knowledge-journal.ts';
import { createMeetingStore } from '../meeting-store.ts';
import { knowledgeGraph, knowledgeOverview, listKnowledgeFiles } from '../knowledge-overview.ts';
import { assessKnowledge, confirmHeldBack } from '../knowledge-health.ts';
import { dismissedPairs, dismissPair, restorePair } from '../knowledge-dismissals.ts';
import { runKnowledgeReview } from '../knowledge-review.ts';
import { setReviewWeekly, type KnowledgeReview } from '../knowledge-review-store.ts';
import { createMeetingRuns } from '../meeting-runs.ts';
import { chosenBackend } from '../agent/select.ts';
import { profileT3Bin } from '../cleanup.ts';
import { searchPages } from '../knowledge-suggest.ts';
import type { Handlers } from '../api.ts';
import type { CoreContext } from './context.ts';

const pagePath = (value: unknown): string => {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('Page is missing.');
  return value;
};

/** The review under way, per profile: one at a time each, and never another profile's digest. */
const reviewRuns = new Map<string, Promise<KnowledgeReview>>();

export const pagesHandlers = (context: CoreContext): Handlers<'pages'> => {
  // A new service per call: the profile folder can change while the app runs.
  const service = () => createKnowledge(join(context.profileDir(), 'knowledge'));
  /** The checkouts named paths are checked against. A profile.json that doesn't load just skips that check. */
  const roots = (): KnowledgeRoot[] => {
    try {
      return profileRoots(readProfileFile(context.profileDir()));
    } catch {
      return [];
    }
  };
  return {
    list: () => {
      // A meeting approval a crash left half done is rolled back before Pages shows anything (SERRA-62).
      try { createMeetingStore({ knowledgeDir: join(context.profileDir(), 'knowledge') }).recover(); } catch { /* a damaged registry shows in Proposals, never blocks Pages */ }
      const knowledge = service();
      // Opening Pages starts the approved copy for a profile that has none yet (one from before it existed).
      knowledge.seedApproved();
      return knowledge.listPages({ roots: roots() });
    },
    read: (path) => service().readPage(pagePath(path)),
    search: (query) => {
      if (typeof query !== 'string') throw new Error('Say what to search for.');
      const knowledge = service();
      return searchPages(knowledge.listPages({ roots: roots() }), query, (path) => knowledge.readPage(path));
    },
    save: (path, text, expected) => {
      if (typeof text !== 'string') throw new Error('A page is text.');
      if (expected !== undefined && typeof expected !== 'string') throw new Error('Save the page as you loaded it.');
      return service().savePage(pagePath(path), text, { roots: roots(), ...(expected === undefined ? {} : { expected }) }).page;
    },
    drift: () => service().driftDetails(),
    acceptDrift: (path, current) => {
      if (current !== null && typeof current !== 'string') throw new Error('Accept the file as you reviewed it.');
      service().acceptDrift(pagePath(path), current);
    },
    restoreDrift: (path) => { service().restoreDrift(pagePath(path)); },
    aboutMe: (visibility) => {
      if (visibility !== 'owner' && visibility !== 'team' && visibility !== 'external') throw new Error('Pick who sees the reply: owner, team or external.');
      return service().briefKnowledge(visibility).aboutMe;
    },
    untagged: () => service().untaggedDetails(),
    share: (paths, audience) => {
      if (!Array.isArray(paths) || paths.some((item) => typeof item?.path !== 'string' || typeof item?.text !== 'string')) throw new Error('Pick the pages to share.');
      const items = paths as { path: string; text: string }[];
      return service().shareWith(items.map(({ path }) => path), audience, { roots: roots(), seen: Object.fromEntries(items.map(({ path, text }) => [path, text])) });
    },
    canConfirm: (path) => {
      const files = listKnowledgeFiles(join(context.profileDir(), 'knowledge'));
      return !confirmHeldBack(pagePath(path), files, assessKnowledge(files, new Date(), undefined, { dismissed: dismissedPairs(context.profileDir()) }));
    },
    issues: (path) => {
      const page = pagePath(path);
      return assessKnowledge(listKnowledgeFiles(join(context.profileDir(), 'knowledge')), new Date(), undefined, { dismissed: dismissedPairs(context.profileDir()) }).issues
        .filter((issue) => (issue.kind === 'conflict' || issue.kind === 'duplicate') && issue.pages.includes(page));
    },
    bothHold: (id) => {
      if (typeof id !== 'string' || !/^[0-9a-z]{14}$/.test(id)) throw new Error('Pick the two rules that both hold.');
      // Only a pair listed now can be set aside, with its two lines kept beside the id. No page is written.
      // Read as Overview does (the approved copy once there is one), so the ids are the ones the owner was shown.
      const root = join(context.profileDir(), 'knowledge');
      const journal = createJournal(root);
      const files = listKnowledgeFiles(journal.seeded() ? journal.approvedRoot : root);
      const pair = assessKnowledge(files, new Date(), undefined, { dismissed: dismissedPairs(context.profileDir()) }).issues.find((issue) => issue.pair?.id === id)?.pair;
      if (!pair) throw new Error('Those two rules changed since you looked. Reload Overview.');
      dismissPair(context.profileDir(), id, [pair.older.text, pair.newer.text]);
    },
    undoBothHold: (id) => {
      if (typeof id !== 'string' || !/^[0-9a-z]{14}$/.test(id)) throw new Error('Pick the two rules to list again.');
      restorePair(context.profileDir(), id);
    },
    runReview: () => {
      // One review at a time per profile: a second click waits for the first.
      const profileDir = context.profileDir();
      const running = reviewRuns.get(profileDir);
      if (running) return running;
      const run = (async () => {
        const worker = readProfileFile(profileDir).worker;
        const runs = createMeetingRuns({ t3Bin: profileT3Bin(profileDir), ...(worker?.provider ? { provider: worker.provider } : {}), ...(worker?.model ? { model: worker.model } : {}), backend: () => chosenBackend(profileDir, { t3Bin: profileT3Bin(profileDir) }) });
        return runKnowledgeReview({ profileDir, knowledgeDir: join(profileDir, 'knowledge'), ask: runs.ask });
      })().finally(() => { reviewRuns.delete(profileDir); });
      reviewRuns.set(profileDir, run);
      return run;
    },
    setReviewWeekly: (weekly) => {
      if (typeof weekly !== 'boolean') throw new Error('Turn the weekly review on or off.');
      setReviewWeekly(context.profileDir(), weekly);
    },
    overview: () => knowledgeOverview({ knowledgeDir: join(context.profileDir(), 'knowledge'), profileDir: context.profileDir() }),
    graph: () => knowledgeGraph({ knowledgeDir: join(context.profileDir(), 'knowledge'), profileDir: context.profileDir() }),
  };
};
