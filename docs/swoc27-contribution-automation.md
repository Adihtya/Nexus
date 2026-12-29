# SWoC27 Contribution Automation

The GitHub Actions under `.github/workflows/swoc27-*.yml` manage issue onboarding, claims, PR ownership, and label synchronization. They use the repository's built-in `GITHUB_TOKEN` with workflow-specific permissions.

## Issue eligibility and labels

An issue is claimable only while it is open, labeled `SWoC27`, and has exactly one of `Easy`, `Medium`, or `Hard`. The issue-opening automation creates the required labels if they are missing. It applies a difficulty only when the issue text gives one unambiguous scope signal; otherwise it adds `needs-maintainer-review` and leaves the issue unclaimable until a maintainer assigns exactly one difficulty.

`Easy` is for documentation, small fixes, or simple UI changes; `Medium` is for feature enhancements and moderate bug fixes; `Hard` is for complex architecture, integrations, or substantial backend work. Category labels may also be added automatically. The onboarding comment is idempotent.

## Claims and the five-issue limit

Contributors comment exactly `/claim` on an eligible issue. The automation acquires a repository-wide lock by atomically creating the Git ref `refs/swoc27/claim-lock`, re-fetches the issue while holding the lock, and counts only open issues assigned to the username that carry both `SWoC27` and the `claimed` marker. It rejects duplicate assignments and the sixth active claim. `/unclaim` removes the claimant assignment and marker; closing an issue also releases a slot because closed issues are excluded from the count.

The lock intentionally has no automatic expiry: deleting a lease based on elapsed time could let a delayed workflow overlap a second claimant. The claim job releases its owned lock in a final cleanup step. If a runner is forcibly terminated and leaves the lock behind, fail-closed behavior pauses future claims rather than risking a limit violation. A maintainer should confirm no claim job is running before removing a stale ref:

```sh
gh run list --workflow swoc27-issue-claim.yml
gh api --method DELETE repos/shashankkshyp/Nexus/git/refs/swoc27/claim-lock
```

## Pull requests

Every PR must contain exactly one closing reference in its description. The referenced issue must exist in this repository, remain open, have the `SWoC27` label and exactly one confirmed difficulty, be marked `claimed`, and have exactly one assignee. The PR author's GitHub login must match that assignee exactly. Invalid PRs receive `invalid-contribution`, an explanatory comment, and are closed.

Valid PRs receive `SWoC27`, the issue's exact difficulty, and only allow-listed category labels. On issue label changes, open linked PRs have their synchronized labels reconciled; unrelated PR labels are preserved. PR ownership and eligibility are enforced whenever a PR is opened, edited, synchronized, reopened, or marked ready for review.

## Workflow security

The PR workflow uses `pull_request_target` only to run the trusted default-branch automation scripts and GitHub REST API requests. It never checks out or executes pull-request head code. Workflows grant only the needed `contents`, `issues`, or `pull-requests` permissions, pin actions to immutable release commit SHAs, and use API pagination and retry handling for rate limits.
