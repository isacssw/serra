# Releasing Serra

For the maintainer. Releases are cut in CI from `main`, which is protected, so a release is a PR like any other change.

## Versions and the changelog

- `package.json`'s `version` is the last released version. The app shows it, and the `.dmg` and the AppImages are named after it.
- `CHANGELOG.md` keeps merged, unreleased changes under `## Unreleased`. Add a line there in each PR a user would notice.
- Tags are `v<version>`, like `v0.1.0-alpha.2`. A version with a `-` (alpha, beta, rc) is published as a prerelease; one without is marked the latest release.
- The app updates from these releases (Settings › Updates, [app updates](app/install.md#updates)). It reads the releases list, not `/releases/latest`, so prereleases are found, and it only offers a release that has a `.dmg` for the Mac's architecture (`Serra-<version>-arm64.dmg`) and a `SHA256SUMS` line for it. Keep those names when changing the publish workflow, and the Linux ones below.

## Cutting a release

1. **Actions › Release: prepare › Run workflow**, on `main`, with the new version (no `v`). It raises `package.json`, turns `## Unreleased` into `## <version> (<date>)`, pushes the branch `chore/release-v<version>` and opens a release PR titled `chore(release): v<version>`. It also starts CI and the PR title check on that branch, because GitHub starts no pull_request runs for a PR the workflow token opens.
2. Review the PR. Edit `CHANGELOG.md` on the branch to change the notes. Merge it (squash).
3. The merge starts **Release: publish**. It sees that the push raised the version, runs the checks and tests again, builds the app on macOS and on Linux (x64 and arm64), smoke-tests each build, then tags the merge commit `v<version>` and publishes a GitHub Release with the changelog section as notes and these files:

| File | What |
|---|---|
| `Serra-<version>-arm64.dmg` | The Mac app, Apple silicon |
| `Serra-<version>-x86_64.AppImage` | The Linux app, x64 |
| `Serra-<version>-arm64.AppImage` | The Linux app, arm64 |
| `SHA256SUMS` | One `<sha256>  <file>` line for each file above |

If any build fails, nothing is published.

The release body is the changelog section followed by a fixed line for owners still on a manual install (alpha.2 or older), linking README › Updating (`releaseNotes` in `scripts/release.ts`).

Before tagging an alpha that changes updates, check the self-update end to end: install the previous release's `.dmg`, then use **Restart to update** to move to the release candidate (or to the new release right after publishing) and check the bot follows and the profile is intact.

If publishing fails after the merge, fix the cause and run **Release: publish** by hand on `main`. It publishes the version in `package.json` if that tag doesn't exist yet.

Every PR and every push to `main` also builds the app (CI's `app` and `app-linux` jobs), and keeps the `.dmg` and the AppImages as run artifacts for a week.

## Dry run

To check a change to **Release: publish** before merging it, run it from your branch with `dry_run` on:

```sh
gh workflow run release-publish.yml --ref <branch> -f dry_run=true
gh run watch --exit-status
```

It skips the version decision, runs every build leg with its checks and smoke test, writes `SHA256SUMS` and the notes for `package.json`'s version, and keeps them as the run's `release-dry-run` artifact. It creates no tag and no release. Fetch it with `gh run download <run-id> -n release-dry-run`, then check it with `cd release-assets && shasum -a 256 -c SHA256SUMS`. A dry run waits in its own queue, so it never holds up or replaces a real release. Its macOS leg runs in the `release` environment as a real release does, so it signs and notarizes once the secrets below are set.

## Signing and notarization

The Linux AppImages aren't signed; `SHA256SUMS` is their check, and the Linux builds get none of the secrets below. Without secrets, the Mac release builds are ad-hoc signed, like `pnpm app:package`, and users open them past Gatekeeper once ([install](app/install.md)). The publish workflow signs and notarizes once these secrets are in the repository's `release` environment (**Settings › Environments › release**):

| Secret | What |
|---|---|
| `CSC_LINK` | The Developer ID Application certificate and key, exported as `.p12` and base64-encoded |
| `CSC_KEY_PASSWORD` | The `.p12` password |
| `APPLE_API_KEY` | The contents of an App Store Connect API key (`AuthKey_….p8`) |
| `APPLE_API_KEY_ID` | That key's ID |
| `APPLE_API_ISSUER` | The issuer ID from App Store Connect › Users and Access › Integrations |

Add them only through GitHub's settings pages. Never paste them into an issue, a PR, a chat or a file in the repository.
