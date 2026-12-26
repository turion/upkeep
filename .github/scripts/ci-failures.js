// Deterministic root-cause extraction for failed CI runs in the spokes.
// The rules were derived from the failures studied in
// https://github.com/turion/upkeep/issues/15#issuecomment-8093128751.
// Anything no rule recognises is classified "Complex or policy-sensitive",
// which means: a human looks at it.

const { MAX_ATTEMPTS } = require('./triage-report.js');

const CLASSES = {
  flaky: 'Flaky',
  mechanical: 'Simple mechanical',
  complex: 'Complex or policy-sensitive',
  upstream: 'External upstream breakage',
};

// Matched on error lines only: Nix and cabal print download *warnings* while
// retrying and often succeed afterwards, so warnings are no evidence.
const TRANSIENT_PATTERNS = [
  /^error: unable to download '[^']+': HTTP error (?:416|429|5\d\d)\b/,
  /^error: cannot read file from tarball: Truncated tar archive/i,
  /Could not resolve host/i,
  /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED)\b/,
  /The runner has received a shutdown signal/i,
  /lost communication with the server/i,
  /No space left on device/i,
];

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/;

function cleanLines(log) {
  return String(log)
    .split(/\r?\n/)
    .map((line) => line.replace(TIMESTAMP, '').replace(ANSI, ''));
}

// `/nix/store/<hash>-<name>.drv` -> `<name>`
function derivationName(path) {
  return path.replace(/^.*\/[0-9a-z]{32}-/, '').replace(/\.drv$/, '');
}

// `monad-bayes-1.3.0.5` -> `monad-bayes`, `rhine-all-ghc910` -> `rhine-all-ghc910`
function packageName(name) {
  return name.replace(/-\d+(?:\.\d+)*$/, '');
}

// Stable text for an unrecognised error line: no store hashes, numbers or paths.
function normalise(line) {
  return line
    .replace(/##\[error\]/, '')
    .replace(/\/nix\/store\/[0-9a-z]{32}-/g, '/nix/store/…-')
    .replace(/\d+/g, 'N')
    .trim()
    .slice(0, 120);
}

// Log text is untrusted. Keep it from mentioning people, linking issues, or
// breaking out of code spans, code blocks and HTML comments in the issues.
function neutralise(text) {
  return String(text)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[@#]/g, '$&\u200b')
    .replace(/--(!?)>/g, '--\u200b$1>')
    .replace(/`/g, "'");
}

function cause(rule, cls, subject, excerpt) {
  return { rule, class: cls, subject: neutralise(subject), excerpt: excerpt.map(neutralise) };
}

// Root cause of one failed job's log. `repo` is the repository name, used to
// tell the repository's own packages from upstream ones.
function extractRootCause(log, { repo = '' } = {}) {
  const lines = cleanLines(log);

  for (let i = 0; i < lines.length; i += 1) {
    const missing = lines[i].match(/error: attribute '([^']+)' missing/);
    if (missing) {
      return cause('nix-missing-attribute', CLASSES.mechanical, missing[1], [lines[i].trim()]);
    }
  }

  const outdatedAt = lines.findIndex((line) => /^Outdated dependencies:/.test(line.trim()));
  if (outdatedAt >= 0) {
    const latest = new Map();
    for (const line of lines.slice(outdatedAt)) {
      const dep = line.match(/^\s*\* (\S+) .*\(latest: ([^)]+)\)/);
      if (dep) latest.set(dep[1], `${dep[1]}-${dep[2]}`);
    }
    const deps = [...latest.values()].sort();
    return cause('cabal-outdated', CLASSES.mechanical, deps.join(', ') || 'outdated dependencies',
      [lines[outdatedAt].trim(), ...deps]);
  }

  for (let i = 0; i < lines.length; i += 1) {
    const build = lines[i].match(/error: Cannot build '([^']+\.drv)'/);
    if (!build) continue;
    const reason = (lines[i + 1] || '').match(/Reason: (.*)$/);
    // Every downstream derivation reports "N dependency failed"; skip those.
    if (reason && /dependenc(?:y|ies) failed/.test(reason[1])) continue;
    const name = derivationName(build[1]);
    const pkg = packageName(name).toLowerCase();
    const own = repo && (pkg === repo.toLowerCase() || pkg.startsWith(`${repo.toLowerCase()}-`));
    const excerpt = [lines[i].trim(), (lines[i + 1] || '').trim()];
    const testFailure = lines.find((line) => /Test suite \S+: FAIL/.test(line));
    if (testFailure) excerpt.push(testFailure.trim());
    return own
      ? cause('nix-build', CLASSES.complex, name, excerpt)
      : cause('nix-build-upstream', CLASSES.upstream, packageName(name), excerpt);
  }

  for (const line of lines) {
    const text = line.trim();
    if (/error/i.test(text) && TRANSIENT_PATTERNS.some((pattern) => pattern.test(text))) {
      return cause('transient', CLASSES.flaky, 'network or runner', [text]);
    }
  }

  const generic = lines.find((line) =>
    /##\[error\]|^error:|^Error:|: error:/.test(line) && !/Process completed with exit code/.test(line));
  if (generic) {
    return cause('unknown', CLASSES.complex, normalise(generic), [generic.trim()]);
  }
  return cause('unknown', CLASSES.complex, 'no error line found', []);
}

// Order in which a job's cause wins over the other jobs' causes in the same
// run. Unlike the rule order inside one log, transient comes last: a run is
// only flaky if every failed job is.
const PRIORITY = ['nix-missing-attribute', 'cabal-outdated', 'nix-build', 'nix-build-upstream', 'unknown', 'transient'];

// `jobs`: [{ name, conclusion, log }] for the latest attempt of one run.
// Returns the run's root cause and whether a retry is justified.
// A gate job (alls-green or hand-written) `needs` every other job, so it
// starts only after all of them have completed, and it takes seconds.
function isGate(job, jobs) {
  const short = Date.parse(job.completed_at) - Date.parse(job.started_at) <= 2 * 60 * 1000;
  return short && jobs.every((other) => other === job || !other.completed_at || other.completed_at <= job.started_at);
}

// `jobs`: [{ name, conclusion, started_at, completed_at, log }] for the
// latest attempt of one run. Returns the run's root cause and whether a
// retry is justified.
function classifyRun({ jobs, runAttempt, repo }) {
  const causes = [];
  for (const job of jobs.filter((j) => j.conclusion === 'failure')) {
    const found = extractRootCause(job.log, { repo });
    if (found.excerpt.length > 0) causes.push(found);
    // A gate reflects other jobs and is no evidence of its own.
    else if (!isGate(job, jobs)) {
      causes.push(cause('unknown', CLASSES.complex, `failed without a recognised error: ${job.name}`, [`failed: ${job.name}`]));
    }
  }

  if (causes.length === 0) {
    const cancelled = jobs.filter((job) => job.conclusion === 'cancelled');
    const found = cancelled.length > 0
      ? cause('runner-cancelled', CLASSES.flaky, 'jobs cancelled without a failing step',
        cancelled.map((job) => `cancelled: ${job.name}`))
      : cause('unknown', CLASSES.complex, `only the gate failed: ${jobs.filter((j) => j.conclusion === 'failure').map((j) => j.name).join(', ')}`, []);
    return decide(found, runAttempt);
  }

  const found = causes.reduce((best, next) =>
    PRIORITY.indexOf(next.rule) < PRIORITY.indexOf(best.rule) ? next : best);
  return decide(found, runAttempt);
}

// Transient ranks last, so a flaky run cause means every failed job is flaky.
function decide(found, runAttempt) {
  if (found.class !== CLASSES.flaky) {
    return { cause: found, retry: false, reason: 'no transient evidence' };
  }
  if (runAttempt >= MAX_ATTEMPTS) {
    return { cause: found, retry: false, reason: 'attempt limit reached' };
  }
  return { cause: found, retry: true, reason: 'all failed jobs show transient errors' };
}

// Which runs to look at: the default branch (push and schedule only) and
// the configured extra branches, such as flake-lock update PRs, but never
// from forks, whose logs and branch names anyone can control.
function isWatchedRun(run, { defaultBranch, branches = [] }) {
  if (run.head_repository?.full_name !== run.repository?.full_name) return false;
  if (branches.includes(run.head_branch)) return true;
  return run.head_branch === defaultBranch && ['push', 'schedule'].includes(run.event);
}

function selectRepos(repos, { optOut = [], owner } = {}) {
  const excluded = new Set(optOut.map((name) => name.toLowerCase()));
  return repos
    .filter((repo) => !repo.archived && !repo.fork && !repo.disabled)
    .filter((repo) => !owner || repo.owner.login.toLowerCase() === owner.toLowerCase())
    .filter((repo) => !excluded.has(repo.name.toLowerCase()) && !excluded.has(repo.full_name.toLowerCase()));
}

const ISSUE_LABEL = 'spoke-ci-failure';
const GENERATED_NOTE = '_Generated by upkeep (CI failure poll); maintainer review required._';

// One issue per key. Upstream breakage is keyed by package only, so every
// affected repository is recorded on the same issue.
function causeKey(found, repo) {
  const base = `${found.rule}: ${found.subject}`;
  return found.class === CLASSES.upstream ? base : `${repo} ${base}`;
}

function marker(key) {
  return `<!-- upkeep:cause ${key} -->`;
}

function matchingIssues(issues, key) {
  return issues.filter((issue) => !issue.pull_request && (issue.body || '').includes(marker(key)));
}

function occurrenceText({ repo, run, cause: found, attempts }) {
  const evidence = found.excerpt.length ? found.excerpt.join('\n') : '(no error line extracted)';
  return [
    `- Repository: ${repo}`,
    `- Run: ${run.html_url} (${neutralise(run.name)} run ${run.run_number}, ${run.event} on \`${neutralise(run.head_branch)}\`, ${run.created_at})`,
    `- Attempt count: ${attempts}`,
    '',
    '```',
    evidence,
    '```',
  ].join('\n');
}

function issueTitle(key) {
  return `CI triage: ${key}`.slice(0, 200);
}

const RECOMMENDATIONS = {
  'nix-missing-attribute': 'The updated nixpkgs no longer has this attribute. Point the override in the flake at the version nixpkgs now provides, or drop the override.',
  'cabal-outdated': 'Dependencies have releases outside the version bounds. Check whether the new versions build and widen the bounds (see `skills/version-bound-fix.md`).',
  'nix-build-upstream': 'A package from nixpkgs fails to build or test. Check whether nixpkgs has fixed it; otherwise override it in the flake (for example disable its tests) or wait for the fix.',
  'nix-build': "One of the repository's own packages fails. Investigate the regression.",
  'runner-cancelled': 'Jobs were cancelled without a failing step, usually by the runner. Re-run the failed jobs.',
  transient: 'The failure looks transient. Re-run the failed jobs.',
  unknown: 'No rule recognised this failure. Review the evidence; if it recurs, add a rule to `.github/scripts/ci-failures.js`.',
};

function issueBody(key, occurrence) {
  const found = occurrence.cause;
  return [
    marker(key),
    '### Classification',
    found.class,
    '### Evidence',
    // Unknown headings merge into the section above, so no own heading.
    `Root cause: \`${found.rule}\`: \`${found.subject}\``,
    '',
    occurrenceText(occurrence),
    '### Attempt count',
    String(occurrence.attempts),
    '### What was tried',
    occurrence.attempts > 0 ? `The run had been re-run ${occurrence.attempts} time(s), by upkeep or a human.` : 'Nothing; detected by polling.',
    '### Uncertainty',
    'The classification comes from fixed log rules and is provisional. Later occurrences are added as comments.',
    '### Recommended human action',
    RECOMMENDATIONS[found.rule] || RECOMMENDATIONS.unknown,
    '### Classical alternative considered',
    'This issue was produced by the deterministic rules in `.github/scripts/ci-failures.js`; no agent was involved.',
    '',
    GENERATED_NOTE,
  ].join('\n');
}

module.exports = {
  CLASSES,
  GENERATED_NOTE,
  ISSUE_LABEL,
  causeKey,
  classifyRun,
  extractRootCause,
  matchingIssues,
  isWatchedRun,
  issueBody,
  issueTitle,
  occurrenceText,
  selectRepos,
};
