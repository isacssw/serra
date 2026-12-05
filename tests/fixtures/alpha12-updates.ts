// Serra v0.1.0-alpha.12's release picking, copied verbatim from `git show v0.1.0-alpha.12:src/app-updates.ts`
// (lines 25-60, 69-91 and 128-176). Macs already on alpha.12 run this code: tests/app-updates-linux.test.ts checks it
// still picks the same .dmg from a release that also lists the Linux AppImages. Never edit it to match today's code.

interface Version { core: [number, number, number]; pre: string[] }

/** `v0.1.0-alpha.2` or `0.1.0` → its parts. Null for anything that isn't `major.minor.patch[-pre][+build]`. */
export const parseVersion = (value: string): Version | null => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
  if (!match) return null;
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ? match[4].split('.') : [] };
};

/** A prerelease version, like `0.1.0-alpha.2`. */
export const isPrerelease = (value: string): boolean => (parseVersion(value)?.pre.length ?? 0) > 0;

const comparePart = (a: string, b: string): number => {
  const numeric = /^\d+$/;
  if (numeric.test(a) && numeric.test(b)) return Math.sign(Number(a) - Number(b));
  if (numeric.test(a)) return -1;
  if (numeric.test(b)) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

/**
 * Semantic Versioning order: negative when `a` is older than `b`. A prerelease is older than its release
 * (`0.1.0-alpha.9` < `0.1.0`), and prerelease parts compare numerically when both are numbers (`alpha.10` > `alpha.9`).
 * Throws for a value that isn't a version.
 */
export const compareVersions = (a: string, b: string): number => {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  if (!x || !y) throw new Error(`Not a version: ${!x ? a : b}`);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return Math.sign(x.core[i]! - y.core[i]!);
  if (!x.pre.length || !y.pre.length) return x.pre.length ? -1 : y.pre.length ? 1 : 0;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const order = comparePart(x.pre[i]!, y.pre[i]!);
    if (order) return order;
  }
  return Math.sign(x.pre.length - y.pre.length);
};

/** The fields of a GitHub release this module reads. */
export interface GithubRelease {
  tag_name: string;
  name?: string | null;
  body?: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at?: string | null;
  html_url: string;
  assets: { name: string; browser_download_url: string; size: number }[];
}

export interface AppRelease {
  version: string;
  prerelease: boolean;
  /** The release notes (the changelog section), as Markdown. */
  notes: string;
  publishedAt: string | null;
  /** The release page on GitHub. */
  url: string;
  dmg: { name: string; url: string; size: number };
  sums: { url: string };
}

export type UpdateCheck =
  | { kind: 'available'; release: AppRelease }
  | { kind: 'up-to-date' }
  /**
   * A newer release can't be installed: no build for this Mac (only arm64 is published today), or no `SHA256SUMS` to
   * check it against.
   */
  | { kind: 'no-build'; version: string; url: string; reason: 'arch' | 'checksum' };

/**
 * The `.dmg` for this Mac's architecture. electron-builder names them `Serra-<version>-arm64.dmg`, and the x64 one
 * without a suffix; a `-universal.dmg` fits both.
 */
export const dmgFor = (assets: GithubRelease['assets'], arch: string): GithubRelease['assets'][number] | null => {
  const dmgs = assets.filter((asset) => asset.name.endsWith('.dmg'));
  const suffix = (name: string): string => /-(arm64|x64|universal)\.dmg$/.exec(name)?.[1] ?? 'x64';
  return dmgs.find((asset) => suffix(asset.name) === arch) ?? dmgs.find((asset) => suffix(asset.name) === 'universal') ?? null;
};

/**
 * The newest release above `current` this Mac can install: not a draft, a prerelease only when they're included, with a
 * `.dmg` for `arch` and a `SHA256SUMS` to check it against. When the newest one has no build for this Mac, says so.
 */
export const pickUpdate = (releases: GithubRelease[], { current, arch, prereleases }: { current: string; arch: string; prereleases: boolean }): UpdateCheck => {
  const newer = releases
    .filter((release) => !release.draft && (prereleases || !release.prerelease) && parseVersion(release.tag_name))
    .filter((release) => compareVersions(release.tag_name, current) > 0)
    .sort((a, b) => compareVersions(b.tag_name, a.tag_name));
  for (const release of newer) {
    const dmg = dmgFor(release.assets, arch);
    const sums = release.assets.find((asset) => asset.name === 'SHA256SUMS');
    if (!dmg || !sums) continue;
    return {
      kind: 'available',
      release: {
        version: release.tag_name.replace(/^v/, ''),
        prerelease: release.prerelease,
        notes: (release.body ?? '').trim(),
        publishedAt: release.published_at ?? null,
        url: release.html_url,
        dmg: { name: dmg.name, url: dmg.browser_download_url, size: dmg.size },
        sums: { url: sums.browser_download_url },
      },
    };
  }
  const first = newer[0];
  if (!first) return { kind: 'up-to-date' };
  return { kind: 'no-build', version: first.tag_name.replace(/^v/, ''), url: first.html_url, reason: dmgFor(first.assets, arch) ? 'checksum' : 'arch' };
};
