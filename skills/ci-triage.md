# CI triage

## Goal

Classify CI failures and route maintenance work without acting as the human maintainer.

## Classification

- **Flaky:** intermittent infrastructure or test failure. Retry only when useful evidence supports a transient failure; never treat a flaky result as success without evidence.
- **Simple mechanical:** a lockfile refresh, stale CI configuration, trivial version-bound widening, or trivial metadata correction.
- **Complex or policy-sensitive:** ambiguous root cause, broad or interdependent changes, or repo-specific governance concerns.
- **External upstream breakage:** a dependency, service, or upstream change outside the target repository caused the failure.

## Preferred path

- Use existing CI logs and classical automation to establish the cause before changing anything.
- Prepare simple mechanical fixes as draft PRs.
- Do not auto-fix complex, ambiguous, or policy-sensitive failures.
- Never merge without all required checks green.
- Follow [`policies/escalation-contract.md`](../policies/escalation-contract.md) for allowed outcomes, attempt limits, and required reporting.
- The `upkeep:run` label is a human trigger, not permission to bypass validation or safety rules. The issue validator checks the triage report and does not launch a skill.

## Issue tracking

- Every issue that tracks a CI failure carries the `spoke-ci-failure` label and lives in `upkeep`, never in the failing repository.
- Before opening an issue, read all open `spoke-ci-failure` issues (title, body, comments). If one describes the same root cause, comment on it with the new occurrence (repo, run link, date, evidence); otherwise open a new issue. One issue per root cause.
- Find the root cause, not the symptom. For Nix builds, take the first `Cannot build '<package>.drv'` whose reason is not `N dependency failed`; ignore downstream derivations and the `alls-green` gate job.
- Failures hitting every matrix job and operating system identically point at a deterministic (usually upstream) cause. Do not retry them.
- Retry only on transient evidence (truncated tarball, network reset, cache download error, runner loss), at most twice per root cause, and record it in the attempt count.
- When many comments accumulate on the same issue, propose a deterministic rule for that cause.

## Automatic polling

`.github/workflows/ci-triage.yml` does the deterministic part of this skill every six hours:

- It polls all of the owner's repositories (opt-outs and extra branches in `.github/ci-triage-repos.json`). Watched runs: the default branch (push, schedule) and flake-lock update PRs (`update_flake_lock_action`).
- It classifies each failed run with the fixed rules in `.github/scripts/ci-failures.js` into the classes above; anything unrecognised is complex.
- It re-runs failed jobs once when every failed job is transient.
- It opens one `spoke-ci-failure` issue per root-cause key in upkeep, or comments a new occurrence on the existing one. The key is hidden in the issue body as `<!-- upkeep:cause … -->`. Upstream breakage is keyed by package, so all affected repositories share one issue.
- It does not start an agent. Adding `upkeep:run` to such an issue is the human trigger for follow-up work (#14).

## Required triage report

Include these sections in the issue body:

- Classification: `Flaky`, `Simple mechanical`, `Complex or policy-sensitive`, or `External upstream breakage`.
- Evidence: relevant CI log excerpts or links.
- Attempt count: an integer from 0 to 2.
- What was tried.
- Uncertainty.
- Recommended human action.
- Classical alternative considered.

## Escalation

- For repos owned by the human maintainer, open an issue or PR draft in that repo. Do not impersonate the maintainer.
- For third-party or upstream repos, open an issue in `upkeep` describing the findings and proposed next step.
- Never comment on third-party issues or PRs without explicit human approval.
- Escalate complex failures and upstream coordination to a human review task.
