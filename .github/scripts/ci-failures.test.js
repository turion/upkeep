const assert = require('node:assert/strict');
const test = require('node:test');

const {
  CLASSES, causeKey, classifyRun, extractRootCause, isWatchedRun, matchingIssues,
  issueBody, issueTitle, selectRepos,
} = require('./ci-failures.js');
const { validateTriageReport } = require('./triage-report.js');

// Excerpts of real failures in turion/rhine and turion/changeset (see #15).
const upstreamTestFailure = [
  "2026-10-06T20:00:00.0Z error: Cannot build '/nix/store/fhl6rm0z0aq0w6j02z615mwdl9mwgpfi-monad-bayes-1.3.0.5.drv'.",
  '2026-10-06T20:00:00.0Z        Reason: builder failed with exit code 1.',
  '2026-10-06T20:00:00.0Z        > Test suite monad-bayes-test: FAIL',
  "2026-10-06T20:00:01.0Z error: Cannot build '/nix/store/a02clrh883krgp9lhh99c8sg5azq6sb5-rhine-bayes-1.8.drv'.",
  '2026-10-06T20:00:01.0Z        Reason: 1 dependency failed.',
].join('\n');

const missingAttribute = [
  'error:',
  "       … while evaluating the attribute 'packages'",
  "       error: attribute 'vty_6_5' missing",
  '##[error]Process completed with exit code 1.',
].join('\n');

const ownBuildFailure = [
  "error: Cannot build '/nix/store/fhl6rm0z0aq0w6j02z615mwdl9mwgpfi-rhine-1.8.drv'.",
  '       Reason: builder failed with exit code 1.',
].join('\n');

const cacheFailure = [
  "warning: unable to download 'https://cache.nixos.org/nar/1vjb.nar.zst': HTTP error 200 (curl error: Failed sending data to the peer); retrying",
  "error: unable to download 'https://cache.nixos.org/nar/1vjb.nar.zst': HTTP error 416",
].join('\n');

const gateLog = [
  'Run re-actors/alls-green@release/v1',
  "KeyError: 'abandoned'",
  '##[error]Process completed with exit code 1.',
].join('\n');

// Job timing: started and completed at minute `start` and `end`.
const at = (start, end) => ({
  started_at: `2026-12-22T20:0${start}:00Z`, completed_at: `2026-12-22T20:0${end}:00Z`,
});

test('a failing upstream dependency is external breakage, skipping cascades', () => {
  const found = extractRootCause(upstreamTestFailure, { repo: 'rhine' });
  assert.equal(found.rule, 'nix-build-upstream');
  assert.equal(found.class, CLASSES.upstream);
  assert.equal(found.subject, 'monad-bayes');
  assert.ok(found.excerpt.some((line) => line.includes('monad-bayes-test: FAIL')));
});

test("a failing package of the repository itself is complex", () => {
  const found = extractRootCause(ownBuildFailure, { repo: 'rhine' });
  assert.equal(found.rule, 'nix-build');
  assert.equal(found.class, CLASSES.complex);
});

test('a missing nixpkgs attribute is mechanical', () => {
  const found = extractRootCause(missingAttribute, { repo: 'rhine' });
  assert.equal(found.rule, 'nix-missing-attribute');
  assert.equal(found.class, CLASSES.mechanical);
  assert.equal(found.subject, 'vty_6_5');
});

test('cache download errors are transient, download warnings alone are not', () => {
  assert.equal(extractRootCause(cacheFailure).class, CLASSES.flaky);
  const warningOnly = cacheFailure.split('\n')[0] + '\n' + ownBuildFailure;
  assert.equal(extractRootCause(warningOnly, { repo: 'rhine' }).rule, 'nix-build');
});

test('cascade-only logs fall back to unknown', () => {
  const log = "error: Cannot build '/nix/store/a02clrh883krgp9lhh99c8sg5azq6sb5-x-1.drv'.\n       Reason: 1 dependency failed.";
  assert.equal(extractRootCause(log).rule, 'unknown');
});

test('outdated cabal dependencies are mechanical, keyed by package and latest version', () => {
  const log = [
    'Outdated dependencies:',
    '* shroom',
    '  - lib:shroom',
    '    * modern-uri ^>=0.3 (latest: 1.0.0.0)',
    '    * req ^>=3.13 (latest: 4.0.1)',
    '  - test:shroom-test',
    '    * req ^>=3.13 (latest: 4.0.1)',
    '##[error]Process completed with exit code 1.',
  ].join('\n');
  const found = extractRootCause(log, { repo: 'shroom' });
  assert.equal(found.rule, 'cabal-outdated');
  assert.equal(found.class, CLASSES.mechanical);
  assert.equal(found.subject, 'modern-uri-1.0.0.0, req-4.0.1');
});

test('a hand-written gate without error lines next to cancelled jobs is a runner cancellation', () => {
  const jobs = [
    { name: 'Nix build and test (macos-latest)', conclusion: 'cancelled', ...at(1, 3), log: '' },
    { name: 'Successfully build and test on all systems', conclusion: 'failure', ...at(4, 4),
      log: "jq -e 'all(.[]; .result == \"success\")'\nfalse\n##[error]Process completed with exit code 1." },
  ];
  assert.equal(classifyRun({ jobs, runAttempt: 1, repo: 'gravensteiner' }).cause.rule, 'runner-cancelled');
});

test('a silent gate next to a transient job does not block the retry', () => {
  const jobs = [
    { name: 'build', conclusion: 'failure', ...at(1, 2), log: cacheFailure },
    { name: 'gate', conclusion: 'failure', ...at(3, 3), log: "jq -e 'all(.[]; .result == \"success\")'\nfalse\n##[error]Process completed with exit code 1." },
  ];
  assert.equal(classifyRun({ jobs, runAttempt: 1, repo: 'x' }).retry, true);
});

test('every class name passes triage validation', () => {
  for (const cls of Object.values(CLASSES)) {
    const body = `### Classification\n${cls}\n### Evidence\nx\n### Attempt count\n0`;
    assert.deepEqual(validateTriageReport(body), [], cls);
  }
});

test('a failed job without a recognised error is not a gate and blocks the retry', () => {
  const jobs = [
    { name: 'Haskell GHC 9.8 cabal', conclusion: 'failure', ...at(1, 2), log: 'Building library...\n##[error]Process completed with exit code 1.' },
    { name: 'Haskell GHC 9.10 cabal', conclusion: 'cancelled', ...at(1, 2), log: '' },
    { name: 'Nix Flake', conclusion: 'failure', ...at(1, 2), log: cacheFailure },
    { name: 'gate', conclusion: 'failure', ...at(3, 3), log: gateLog },
  ];
  const decision = classifyRun({ jobs, runAttempt: 1, repo: 'rhine' });
  assert.equal(decision.cause.subject, 'failed without a recognised error: Haskell GHC 9.8 cabal');
  assert.equal(decision.retry, false);
});

test('a silent job that ran long is not a gate, even if it started last', () => {
  const jobs = [
    { name: 'macos', conclusion: 'cancelled', ...at(1, 2), log: '' },
    { name: 'hspec', conclusion: 'failure', ...at(3, 9), log: '##[error]Process completed with exit code 1.' },
  ];
  const decision = classifyRun({ jobs, runAttempt: 1, repo: 'x' });
  assert.equal(decision.cause.subject, 'failed without a recognised error: hspec');
  assert.equal(decision.retry, false);
});

test('GHC and cabal errors are recognised as error lines', () => {
  assert.equal(extractRootCause('src/X.hs:3:1: error: [GHC-88464] Variable not in scope').excerpt.length, 1);
  assert.equal(extractRootCause('Error: [Cabal-7125] Failed to build x').excerpt.length, 1);
});

test('a run whose only failure is the gate over cancelled jobs is flaky and retried', () => {
  const jobs = [
    { name: 'Nix Flake (macos-latest, ghc98)', conclusion: 'cancelled', ...at(1, 3), log: '' },
    { name: 'Nix Flake (ubuntu-latest, ghc98)', conclusion: 'success', ...at(1, 2), log: '' },
    { name: 'Successfully build and test on all systems', conclusion: 'failure', ...at(4, 4), log: gateLog },
  ];
  const decision = classifyRun({ jobs, runAttempt: 1, repo: 'rhine' });
  assert.equal(decision.cause.rule, 'runner-cancelled');
  assert.equal(decision.retry, true);
  assert.equal(classifyRun({ jobs, runAttempt: 2, repo: 'rhine' }).retry, false);
});

test('the gate job is ignored and the most specific cause wins', () => {
  const jobs = [
    { name: 'a', conclusion: 'failure', ...at(1, 2), log: cacheFailure },
    { name: 'b', conclusion: 'failure', ...at(1, 2), log: upstreamTestFailure },
    { name: 'gate', conclusion: 'failure', ...at(3, 3), log: gateLog },
  ];
  const decision = classifyRun({ jobs, runAttempt: 1, repo: 'rhine' });
  assert.equal(decision.cause.rule, 'nix-build-upstream');
  assert.equal(decision.retry, false);
});

test('only default-branch pushes and schedules plus configured branches are watched, never forks', () => {
  const config = { defaultBranch: 'master', branches: ['update_flake_lock_action'] };
  const own = { repository: { full_name: 'turion/rhine' }, head_repository: { full_name: 'turion/rhine' } };
  const run = (head_branch, event, extra = {}) => ({ ...own, head_branch, event, ...extra });
  assert.ok(isWatchedRun(run('master', 'schedule'), config));
  assert.ok(isWatchedRun(run('master', 'push'), config));
  assert.ok(isWatchedRun(run('update_flake_lock_action', 'pull_request'), config));
  assert.ok(!isWatchedRun(run('master', 'pull_request'), config));
  assert.ok(!isWatchedRun(run('feature', 'pull_request'), config));
  const fork = { head_repository: { full_name: 'someone/rhine' } };
  assert.ok(!isWatchedRun(run('update_flake_lock_action', 'pull_request', fork), config));
});

test('own packages need an exact name or a "<repo>-" prefix', () => {
  const log = "error: Cannot build '/nix/store/fhl6rm0z0aq0w6j02z615mwdl9mwgpfi-hasql-1.6.drv'.\n       Reason: builder failed with exit code 1.";
  assert.equal(extractRootCause(log, { repo: 'has' }).rule, 'nix-build-upstream');
  assert.equal(extractRootCause(log, { repo: 'hasql' }).rule, 'nix-build');
});

test('transient patterns need an error line', () => {
  const recovered = 'Warning: Could not resolve host: hackage.haskell.org, retrying\n##[error]Process completed with exit code 1.';
  assert.notEqual(extractRootCause(recovered).rule, 'transient');
  assert.equal(extractRootCause('error: Could not resolve host: hackage.haskell.org').rule, 'transient');
});

test('log text cannot mention people or break out of markdown', () => {
  const log = "##[error]bad flag `--x' see @turion and turion/rhine#1 --> --!> <img src=x>\rerror: x\r```\r@turion";
  const found = extractRootCause(log);
  const text = [found.subject, ...found.excerpt].join('\n');
  assert.doesNotMatch(text, /@turion|#1|--!?>|`|\r/);
});

test('repo selection honours opt-outs, forks and archives', () => {
  const repo = (name, extra = {}) => ({ name, full_name: `turion/${name}`, owner: { login: 'turion' }, ...extra });
  const repos = [repo('rhine'), repo('old', { archived: true }), repo('fork', { fork: true }), repo('quiet'), repo('Other')];
  assert.deepEqual(selectRepos(repos, { optOut: ['quiet', 'turion/other'], owner: 'turion' }).map((r) => r.full_name), ['turion/rhine']);
});

test('issue keys: upstream breakage is shared across repos, other causes are per repo', () => {
  const upstream = extractRootCause(upstreamTestFailure, { repo: 'rhine' });
  assert.equal(causeKey(upstream, 'turion/rhine'), causeKey(upstream, 'turion/dunai-bayes'));
  const mechanical = extractRootCause(missingAttribute, { repo: 'rhine' });
  assert.notEqual(causeKey(mechanical, 'turion/rhine'), causeKey(mechanical, 'turion/changeset'));
});

test('generated issues are found by their marker and pass triage validation', () => {
  const found = extractRootCause(missingAttribute, { repo: 'rhine' });
  const key = causeKey(found, 'turion/rhine');
  const run = {
    html_url: 'https://github.com/turion/rhine/actions/runs/1', name: 'CI', run_number: 5,
    event: 'pull_request', head_branch: 'update_flake_lock_action', created_at: '2026-12-22',
  };
  const issue = { title: issueTitle(key), body: issueBody(key, { repo: 'turion/rhine', run, cause: found, attempts: 0 }) };
  assert.deepEqual(matchingIssues([issue, { ...issue, pull_request: {} }], key), [issue]);
  assert.deepEqual(matchingIssues([issue], causeKey(found, 'turion/changeset')), []);
  assert.deepEqual(validateTriageReport(issue.body), []);
  assert.match(issue.body, /### Classification\nSimple mechanical/);
  assert.match(issue.body, /Generated by upkeep/);
});
