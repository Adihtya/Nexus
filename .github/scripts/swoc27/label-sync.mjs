import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GitHubClient } from './github-api.mjs';
import { synchronizePullRequestLabels } from './pr-automation.mjs';
import {
  countClosingIssueReferences,
  extractIssueNumbers,
  extractLinkedIssueNumbers,
} from './utils.mjs';

/**
 * Synchronizes allowed labels on linked open PRs when issue labels change.
 * @param {GitHubClient} client
 * @param {object} event
 */
export async function handleIssueLabelSync(client, event) {
  const issue = event?.issue;
  if (!issue || issue.pull_request) return { skipped: true, reason: 'not-an-issue' };

  const issueNumber = issue.number;
  const freshIssue = await client.getIssue(issueNumber);
  const openPrs = await client.listOpenPullRequests();
  const results = [];
  for (const pr of openPrs) {
    const body = pr.body || '';
    const closingReferences = extractLinkedIssueNumbers(body);
    const allReferences = extractIssueNumbers(body);
    if (
      countClosingIssueReferences(body) !== 1 ||
      closingReferences.length !== 1 ||
      closingReferences[0] !== issueNumber ||
      allReferences.length !== 1 ||
      allReferences[0] !== issueNumber
    ) {
      continue;
    }
    results.push(await synchronizePullRequestLabels(client, pr, freshIssue));
  }
  return { issueNumber, updatedPrs: results };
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
  const result = await handleIssueLabelSync(client, event);
  console.log('[swoc27-label-sync]', JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[swoc27-label-sync] Error:', err);
    process.exit(1);
  });
}
