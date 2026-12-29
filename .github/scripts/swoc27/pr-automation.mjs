import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GitHubApiError, GitHubClient } from './github-api.mjs';
import {
  CATEGORY_LABELS,
  DIFFICULTY_LABELS,
  MAINTAINER_REVIEWER,
  SWOC27_LABEL,
  countClosingIssueReferences,
  extractIssueNumbers,
  extractLinkedIssueNumbers,
  issueDifficulty,
} from './utils.mjs';

const INVALID_PR_MARKER = '<!-- swoc27-invalid-contribution -->';
const LEGACY_DIFFICULTY_LABELS = ['level 1', 'level 2', 'level 3', 'lvl1', 'lvl2', 'lvl3'];
const SYNCED_LABELS = new Set([...CATEGORY_LABELS, ...DIFFICULTY_LABELS, SWOC27_LABEL, ...LEGACY_DIFFICULTY_LABELS]);

async function syncPrLabels(client, prNumber, existingLabels, issueLabels) {
  const difficulty = issueDifficulty(issueLabels);
  const desired = new Set();
  if (issueLabels.includes(SWOC27_LABEL)) desired.add(SWOC27_LABEL);
  if (difficulty) desired.add(difficulty);
  for (const label of issueLabels) {
    if (CATEGORY_LABELS.includes(label)) desired.add(label);
  }

  const removedLabels = existingLabels.filter((label) => SYNCED_LABELS.has(label) && !desired.has(label));
  for (const label of removedLabels) {
    try {
      await client.removeLabel(prNumber, label);
    } catch (err) {
      if (!(err instanceof GitHubApiError && err.status === 404)) throw err;
    }
  }

  const labelsToAdd = Array.from(desired).filter((label) => !existingLabels.includes(label));
  if (labelsToAdd.length > 0) await client.addLabels(prNumber, labelsToAdd);
  return { added: labelsToAdd, removed: removedLabels };
}

export async function synchronizePullRequestLabels(client, pr, issue) {
  const existingLabels = (pr.labels || []).map((label) => (typeof label === 'string' ? label : label.name));
  const issueLabels = (issue.labels || []).map((label) => (typeof label === 'string' ? label : label.name));
  const result = await syncPrLabels(client, pr.number, existingLabels, issueLabels);
  return { prNumber: pr.number, labelsAdded: result.added, labelsRemoved: result.removed };
}

async function rejectPullRequest(client, pr, reason) {
  await client.ensureLabel('invalid-contribution', {
    color: 'B60205',
    description: 'PR does not satisfy SWoC27 issue ownership or reference requirements.',
  });
  const labels = (pr.labels || []).map((label) => (typeof label === 'string' ? label : label.name));
  if (!labels.includes('invalid-contribution')) {
    await client.addLabels(pr.number, ['invalid-contribution']);
  }

  const comments = await client.listIssueComments(pr.number);
  if (!comments.some((comment) => typeof comment.body === 'string' && comment.body.includes(INVALID_PR_MARKER))) {
    await client.createComment(
      pr.number,
      `${INVALID_PR_MARKER}\n❌ **SWoC27 contribution rejected.** ${reason}\n\nOpen or update the PR only after it has exactly one \`Closes #123\`, \`Fixes #123\`, or \`Resolves #123\` reference to an open, eligible issue assigned to your GitHub account.`
    );
  }

  if (pr.state !== 'closed') await client.updatePullRequest(pr.number, { state: 'closed' });
  return { status: 'rejected', reason };
}

function getIneligibilityReason(issue, author) {
  if (!issue || issue.pull_request) return 'The referenced issue does not exist in this repository.';
  if (issue.state !== 'open') return 'The referenced issue is not open.';

  const labels = (issue.labels || []).map((label) => (typeof label === 'string' ? label : label.name));
  if (!labels.includes(SWOC27_LABEL)) return `The referenced issue is missing the \`${SWOC27_LABEL}\` label.`;
  if (!issueDifficulty(labels) || labels.includes('needs-maintainer-review')) {
    return 'The referenced issue must have exactly one confirmed difficulty label: `Easy`, `Medium`, or `Hard`.';
  }
  if (!labels.includes('claimed')) return 'The referenced issue was not claimed through the `/claim` workflow.';

  const assignees = (issue.assignees || []).map((assignee) => assignee.login);
  if (assignees.length !== 1) return 'The referenced issue must have exactly one assigned contributor.';
  if (author !== assignees[0]) {
    return `The issue is assigned to @${assignees[0]}, but this PR was opened by @${author || 'unknown'}. Only the assigned contributor may submit the PR.`;
  }
  return null;
}

/**
 * Validates SWoC27 PR ownership before synchronizing labels.
 * The workflow uses pull_request_target but only executes trusted base-branch code
 * and makes REST API calls; it never checks out or executes fork code.
 * @param {GitHubClient} client
 * @param {object} event
 */
export async function handlePullRequest(client, event) {
  const pr = event?.pull_request;
  if (!pr) return { skipped: true, reason: 'no-pull-request' };

  const referenceCount = countClosingIssueReferences(pr.body || '');
  const linkedIssueNumbers = extractLinkedIssueNumbers(pr.body || '');
  const referencedIssueNumbers = extractIssueNumbers(pr.body || '');
  if (
    referenceCount !== 1 ||
    linkedIssueNumbers.length !== 1 ||
    referencedIssueNumbers.length !== 1 ||
    referencedIssueNumbers[0] !== linkedIssueNumbers[0]
  ) {
    const reason = referenceCount === 0
      ? 'No closing issue reference was found in the PR description.'
      : 'The PR description must contain exactly one issue reference, and it must be its only closing reference.';
    return rejectPullRequest(client, pr, reason);
  }

  let issue;
  try {
    issue = await client.getIssue(linkedIssueNumbers[0]);
  } catch (err) {
    if (!(err instanceof GitHubApiError && err.status === 404)) throw err;
  }
  const reason = getIneligibilityReason(issue, pr.user?.login);
  if (reason) return rejectPullRequest(client, pr, reason);

  const existingPrLabels = (pr.labels || []).map((label) => (typeof label === 'string' ? label : label.name));
  const issueLabels = (issue.labels || []).map((label) => (typeof label === 'string' ? label : label.name));
  const syncedLabels = await syncPrLabels(client, pr.number, existingPrLabels, issueLabels);

  if (existingPrLabels.includes('invalid-contribution')) {
    try {
      await client.removeLabel(pr.number, 'invalid-contribution');
    } catch (err) {
      if (!(err instanceof GitHubApiError && err.status === 404)) throw err;
    }
  }

  const issueAssignee = issue.assignees[0].login;
  const prAssignees = (pr.assignees || []).map((assignee) => assignee.login);
  let assigneeSyncStatus = 'already-assigned';
  if (!prAssignees.includes(issueAssignee)) {
    await client.addAssignees(pr.number, [issueAssignee]);
    assigneeSyncStatus = `assigned:${issueAssignee}`;
  }

  let reviewerStatus = 'skipped';
  const action = event.action || 'opened';
  const isAuthorMaintainer = pr.user?.login?.toLowerCase() === MAINTAINER_REVIEWER.toLowerCase();
  const alreadyRequested = (pr.requested_reviewers || []).some(
    (reviewer) => reviewer.login?.toLowerCase() === MAINTAINER_REVIEWER.toLowerCase()
  );
  if (
    ['opened', 'reopened', 'ready_for_review'].includes(action) &&
    !isAuthorMaintainer &&
    !alreadyRequested
  ) {
    try {
      await client.requestReviewers(pr.number, [MAINTAINER_REVIEWER]);
      reviewerStatus = 'requested';
    } catch (err) {
      if (err instanceof GitHubApiError && (err.status === 403 || err.status === 422)) {
        console.warn(`[swoc27-pr-automation] Could not request reviewer ${MAINTAINER_REVIEWER}: ${err.message}`);
        reviewerStatus = `error:${err.status}`;
      } else {
        throw err;
      }
    }
  }

  return {
    prNumber: pr.number,
    linkedIssueNumber: linkedIssueNumbers[0],
    labelsAdded: syncedLabels.added,
    labelsRemoved: syncedLabels.removed,
    assigneeSyncStatus,
    reviewerStatus,
  };
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repoFull = process.env.GITHUB_REPOSITORY || '';
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const [owner, repo] = repoFull.split('/');
  if (!token || !owner || !repo || !eventPath) {
    throw new Error('Missing required GitHub Actions environment variables.');
  }

  const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const client = new GitHubClient({ token, owner, repo });
  const result = await handlePullRequest(client, event);
  console.log('[swoc27-pr-automation]', JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[swoc27-pr-automation] Error:', err);
    process.exit(1);
  });
}
