import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GitHubApiError, GitHubClient } from './github-api.mjs';
import {
  DIFFICULTY_LABELS,
  ISSUE_INSTRUCTIONS_BODY,
  ISSUE_INSTRUCTIONS_MARKER,
  SWOC27_LABEL,
  classifyDifficulty,
  classifyText,
  issueDifficulty,
  mergeLabelsSafely,
} from './utils.mjs';

const LEGACY_DIFFICULTY_LABELS = ['level 1', 'level 2', 'level 3', 'lvl1', 'lvl2', 'lvl3'];
const LABELS_TO_CREATE = [
  [SWOC27_LABEL, '0E8A16', 'Eligible for the SWoC 2027 contribution program.'],
  ['Easy', '2DA44E', 'Documentation, small fixes, or simple UI changes.'],
  ['Medium', 'D4A72C', 'Feature enhancements or moderate bug fixes.'],
  ['Hard', 'CF222E', 'Complex architecture, integrations, or substantial backend work.'],
  ['claimed', '8250DF', 'Claimed through the SWoC27 /claim workflow.'],
  ['needs-maintainer-review', 'FBCA04', 'Difficulty could not be confidently classified.'],
];

async function removeLabelIfPresent(client, issueNumber, label) {
  try {
    await client.removeLabel(issueNumber, label);
  } catch (err) {
    if (!(err instanceof GitHubApiError && err.status === 404)) throw err;
  }
}

/**
 * Handles `issues.opened` and `issues.reopened`: posts onboarding once and labels the issue.
 * Ambiguous difficulty is explicitly flagged instead of being guessed.
 * @param {GitHubClient} client
 * @param {object} event
 */
export async function handleIssueOpened(client, event) {
  const issue = event?.issue;
  if (!issue || issue.pull_request) return { skipped: true, reason: 'not-an-issue' };

  const issueNumber = issue.number;
  const comments = await client.listIssueComments(issueNumber);
  const alreadyPosted = comments.some(
    (comment) => typeof comment.body === 'string' && comment.body.includes(ISSUE_INSTRUCTIONS_MARKER)
  );
  if (!alreadyPosted) await client.createComment(issueNumber, ISSUE_INSTRUCTIONS_BODY);

  for (const [name, color, description] of LABELS_TO_CREATE) {
    await client.ensureLabel(name, { color, description });
  }

  const existingLabels = (issue.labels || []).map((label) => (typeof label === 'string' ? label : label.name));
  const knownDifficulty = issueDifficulty(existingLabels);
  const selectedDifficulty =
    knownDifficulty ||
    (existingLabels.some((label) => DIFFICULTY_LABELS.includes(label))
      ? null
      : classifyDifficulty(issue.title, issue.body));
  const needsReview = !selectedDifficulty;
  const automaticCategories = classifyText(issue.title, issue.body);
  const mergedLabels = mergeLabelsSafely(existingLabels, [SWOC27_LABEL], automaticCategories);
  for (const category of automaticCategories) {
    await client.ensureLabel(category);
  }

  if (selectedDifficulty) {
    for (const label of DIFFICULTY_LABELS) {
      if (label !== selectedDifficulty && existingLabels.includes(label)) {
        await removeLabelIfPresent(client, issueNumber, label);
      }
    }
    if (!existingLabels.includes(selectedDifficulty)) mergedLabels.push(selectedDifficulty);
    await removeLabelIfPresent(client, issueNumber, 'needs-maintainer-review');
  } else {
    for (const label of DIFFICULTY_LABELS) {
      if (existingLabels.includes(label)) await removeLabelIfPresent(client, issueNumber, label);
    }
    if (!existingLabels.includes('needs-maintainer-review')) {
      await client.addLabels(issueNumber, ['needs-maintainer-review']);
    }
  }

  for (const label of LEGACY_DIFFICULTY_LABELS) {
    if (existingLabels.includes(label)) await removeLabelIfPresent(client, issueNumber, label);
  }

  const labelsToAdd = Array.from(new Set(mergedLabels)).filter((label) => !existingLabels.includes(label));
  if (labelsToAdd.length > 0) await client.addLabels(issueNumber, labelsToAdd);

  return {
    commented: !alreadyPosted,
    addedLabels: labelsToAdd,
    difficulty: selectedDifficulty,
    needsMaintainerReview: needsReview,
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
  const result = await handleIssueOpened(client, event);
  console.log('[swoc27-issue-instructions]', JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[swoc27-issue-instructions] Error:', err);
    process.exit(1);
  });
}
