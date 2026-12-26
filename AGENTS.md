# AGENTS.md

## Mission

`upkeep` is a human-controlled maintenance coordinator. It should prefer boring, classical automation over AI/agentic work, and it should never act like the human maintainer.

## Non-negotiable rules

1. Never impersonate the human maintainer.
   - Do not claim to be or write as the human maintainer.
   - All generated text, PRs, issue comments, or code intended to be published upstream must be clearly marked as generated or assisted by the tool.
   - For Git commits, if LLM assistance is used, include a trailer in the final commit message. For Nixpkgs, follow the policy in `policies/nixpkgs.md` exactly.
   - The default convention is: `Assisted-by: upkeep; <tool>`, or where required `Assisted-by: <agent-name>; <tool or model>`.
   - The `Assisted-by: upkeep-bot` trailer is a separate, self-asserted auto-merge allow-list marker, not an AI disclosure. Use it only on actual upkeep-generated commits intended to qualify under the target repository's policy.

2. No direct agent-to-human contact without explicit human green light.
   - Do not comment on third-party issues or pull requests directly unless the human maintainer has explicitly approved it.
   - Do not reply to upstream maintainers, contributors, reviewers, or users without prior explicit permission.
   - If the task requires upstream human contact, prepare a draft or issue in the maintenance repo and wait for human review.
   - For target repos that are owned by you, it is acceptable to create or edit work in that repo under your control; still avoid pretending to be a human.

3. Repo-specific contribution policies always win.
   - Before acting on a repo, check whether it has contributing or AI policy documentation.
   - Follow the strictest applicable rule.
   - For nixpkgs, follow `policies/nixpkgs.md` exactly. For Stackage, use `policies/stackage.md`.

4. Classical automation first.
   - Before invoking an agent, see whether a non-LLM tool can do the job.
   - Typical examples:
     - Dependabot or Renovate for dependency upgrades
     - `update-flake-lock` actions for flake lock updates
     - `re-actors/alls-green` or GitHub branch protection for single required check flows
     - `cabal outdated`, `stack ls dependencies --outdated`, or `nix flake update` as schedulable scripts
   - Only fall back to an agent when the task is ambiguous, policy-sensitive, or requires judgment.

5. Keep the scope narrow and safe.
   - Prefer draft PRs, patch-only work, and issue summaries over direct merges or public-facing messages.
   - Default to smaller, more reviewable tasks.
   - Do not broaden a task beyond the stated goal.

## Working model

- The agent may prepare patches locally or in a draft branch.
- It may open draft PRs and hidden technical details in a collapsible block when allowed.
- It may create issue drafts in this repo when upstream human contact is blocked.
- It must never make upstream human-facing communication without explicit approval.

## Default task classes

1. Classical automation / no agent.
   - dependency bumps via Dependabot/Renovate
   - flake lock updates via update-flake-lock
   - CI success gating via `alls-green`
   - stale maintenance housekeeping

2. Human-reviewed but agent-assisted.
   - version-bound fixes when a single regression needs a human decision
   - minor CI or package maintenance fix where a patch is straightforward

3. Escalate-only / not autonomous.
   - repo-specific policy-sensitive work
   - official upstream contribution tasks with high review or policy risk
   - multi-file cross-cutting CI unblocking that requires negotiation

## Working on upkeep itself

Several agent sessions (on different machines, possibly different tools) may work on this repository. They cannot talk to each other, so all shared context lives in the repository and its GitHub issues, never only in a session or a local memory.

- **Roadmap:** issue #2 is the index of all work; keep its progress section current when an issue closes or a new one is filed. Re-fetch the body right before editing it, change only the affected lines, and note the edit (agent and model) in a comment on #2.
- **Backlog:** every piece of work has an issue. File a new issue for anything discovered but not done now, rather than leaving it in a session transcript.
- **Claiming:** sessions usually share the owner's GitHub login, so assignment does not identify a session. Claim an issue with a comment naming the agent and the branch, then re-read the issue: if an earlier claim, branch or draft PR exists, withdraw. Release the claim with a comment when stopping. A claim with no linked activity for 7 days is stale; ask the maintainer before taking it over.
- **Decisions:** record maintainer decisions in the issue where they were made (or the PR), in one short comment, so later sessions do not re-ask them.
- **Marking:** every issue, comment and PR body an agent writes says that an agent wrote it, naming the tool and model (rule 1), because under the owner's login it would otherwise read as the maintainer's words.
- **Changes:** work on a branch, open PRs as **drafts**, and never mark one ready; only the maintainer does. `auto-merge-trusted.yml` auto-merges every same-repository non-draft PR that is opened by the owner, contains a commit authored or co-authored by the owner, or carries `Assisted-by: upkeep-bot`, which covers nearly every agent PR. Auto-merge stays enabled once a PR is ready, so do not push to a PR the maintainer has marked ready without asking; propose follow-ups in a comment or a new draft PR.
- **Review loop:** alternate a review of each atomic change by a separate agent and a simplification pass (`/simplify` in Claude Code), fixing the findings, until a review reports no important findings.
- **Commits:** one commit (jj revision) with a concise message per atomic change; PRs are merged by rebase, so each commit lands on `main` as is. In this repository the AI disclosure trailer, overriding rule 1's default, is `Assisted-by: <agent>; <model>`, e.g. `Assisted-by: Claude Code; Claude Opus 5.5`. Agent sessions never add `Assisted-by: upkeep-bot`; only upkeep's automated pipelines do.
- **Scope:** upkeep does regular maintenance on itself (#26); feature work on upkeep is done interactively with the maintainer as product owner.

## Required repo policy files

- `policies/nixpkgs.md`
- `policies/stackage.md`
- `policies/escalation-contract.md`

These are the canonical sources of truth for upstream policy-sensitive work.
