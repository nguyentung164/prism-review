export {
  detectEnvironment,
  getRepoName,
  getRepoInfo,
  getWorkingTreeStatus,
  fetchPrDiff,
  fetchWorkingTreeDiff,
  getHeadCommitSha,
  getChangedFilesBetween,
  fetchGitHubPrComments,
  fetchGitHubPrCommentsWithStatus,
  isDuplicateGitHubComment,
  formatFindingForGitHubComment,
  publishGitHubReview,
} from './github.js';

export { fetchMultiPrInbox } from './inbox.js';

export {
  classifyAngularFileRole,
  parseUnifiedDiff,
} from './diff-parser.js';

export {
  detectInstalledEditors,
  openInEditor,
} from './editor.js';

export {
  computeWorkingTreeFingerprint,
  startWorkingTreeWatch,
  type WorkingTreeWatcherHandle,
} from './working-tree-watcher.js';
