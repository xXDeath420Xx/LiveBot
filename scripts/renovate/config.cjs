// scripts/renovate/config.cjs: self-hosted Renovate against the private Forgejo (run by scripts/renovate/run.sh).
// The whole policy lives here (requireConfig "ignored"), so a branch cannot loosen it:
//   - exact versions (rangeStrategy "pin"), each release at least 14 days old (minimumReleaseAge + strict checks)
//   - minor and patch updates grouped, opened once a week (Monday before 06:00 UTC)
//   - every major update in its own PR
//   - Renovate merges nothing. The small updates of harmless packages (small-packages.cjs) are a group of their own, renovate/small, which
//     scripts/deploy.sh small-updates takes to main once a week when every test is green (docs/dependencies.md)
//   - every other PR is merged by hand in Forgejo once CI is green AND staging passed it
//     (`scripts/deploy.sh staging <PR head sha>` posts the staging/smoke status); Forgejo's branch protection on
//     main requires both. Production changes only through `scripts/deploy.sh promote`.
// Token: the renovate-bot Forgejo user, read from ~/.config/renovate/forgejo-token (600) by run.sh.
const { SMALL } = require('./small-packages.cjs');

module.exports = {
    platform: 'forgejo',
    endpoint: process.env.RENOVATE_ENDPOINT || 'http://127.0.0.1:3300/api/v1/',
    repositories: ['certifried/CertiFriedUtility', 'certifried/yourmafia-v3'],
    onboarding: false,
    requireConfig: 'ignored',
    gitAuthor: 'CertiFried Renovate <renovate-bot@noreply.git.certifriedmultitool.com>',
    persistRepoData: true,
    repositoryCache: 'enabled',
    allowScripts: false,
    ignoreScripts: true,
    allowedCommands: [],

    timezone: 'UTC',
    schedule: ['* 0-5 * * 1'],
    updateNotScheduled: false,
    automerge: false,
    platformAutomerge: false,
    rangeStrategy: 'pin',
    minimumReleaseAge: '14 days',
    internalChecksFilter: 'strict',
    separateMajorMinor: true,
    separateMultipleMajor: false, // one PR per package, for its newest major
    lockFileMaintenance: { enabled: false },
    dependencyDashboard: true,
    dependencyDashboardTitle: 'Dependency updates (Renovate)',
    prConcurrentLimit: 12,
    branchConcurrentLimit: 12,
    prHourlyLimit: 0,
    labels: ['dependencies'],
    branchPrefix: 'renovate/',
    commitMessagePrefix: 'deps:',
    prBodyNotes: [
        'Merge only when CI is green **and** staging passed this head commit: `scripts/deploy.sh staging <sha>` on the server (posts `staging/smoke`). Production changes only with `scripts/deploy.sh promote`.',
    ],
    enabledManagers: ['npm', 'composer'],
    ignorePaths: ['**/node_modules/**', '**/vendor/**', '**/archives/**', '**/backups/**', '**/test/fixtures/**', '**/tests/fixtures/**'],

    packageRules: [
        // engines, peer ranges and PHP platform requirements describe compatibility: never pin those
        { matchDepTypes: ['engines', 'peerDependencies', 'packageManager'], rangeStrategy: 'auto' },
        { matchManagers: ['composer'], matchPackageNames: ['php', '/^ext-/', '/^lib-/'], enabled: false },
        // the weekly groups (majors stay separate: separateMajorMinor)
        { matchUpdateTypes: ['minor', 'patch'], groupName: 'minor and patch updates', groupSlug: 'minor-patch' },
        { matchFileNames: ['desktop/studio/**'], matchUpdateTypes: ['minor', 'patch'], groupName: 'Studio minor and patch updates', groupSlug: 'studio-minor-patch' },
        { matchFileNames: ['desktop/studio/**'], addLabels: ['studio'] },
        { matchUpdateTypes: ['major'], addLabels: ['major'] },
        { matchUpdateTypes: ['pin'], groupName: 'pin dependencies to exact versions', groupSlug: 'pin' },
        // before 1.0.0 a "minor" update may change anything, so those stay in the group above
        {
            matchRepositories: ['certifried/CertiFriedUtility'], matchFileNames: ['package.json', 'dashboard/package.json'], matchPackageNames: SMALL,
            matchUpdateTypes: ['minor', 'patch'], matchCurrentVersion: '!/^0/', groupName: 'small updates that go to main by themselves', groupSlug: 'small', addLabels: ['small'],
        },
        // from 0.27.5 on esbuild refuses to build the game page for Safari 14 (docs/dependencies.md)
        { matchFileNames: ['package.json'], matchPackageNames: ['esbuild'], allowedVersions: '<=0.27.4' },
    ],
};
