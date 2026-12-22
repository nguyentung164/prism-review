export {
  detectEnvironment,
  getRepoName,
  getRepoInfo,
  inspectLocalBranchSafety,
  deleteLocalBranch,
  getWorkingTreeStatus,
  fetchPrDiff,
  fetchWorkingTreeDiff,
  getChangeDescription,
  getHeadCommitSha,
  getChangedFilesBetween,
  fetchGitHubPrComments,
  fetchGitHubPrCommentsWithStatus,
  isDuplicateGitHubComment,
  formatFindingForGitHubComment,
  getExistingPendingGitHubReview,
  deletePendingGitHubReview,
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

export {
  getWorkspacesRootDir,
  looksLikeRemoteRepoInput,
  parseRemoteRepoInput,
  inspectRemoteRepo,
  prepareIsolatedPrWorkspace,
  linkRunToIsolatedWorkspace,
  getIsolatedWorkspaceById,
  findIsolatedWorkspaceByPath,
  listIsolatedWorkspaces,
  deleteIsolatedWorkspace,
  deleteWorkspaceMirror,
  cleanupAllIsolatedWorkspaces,
  computeDirectorySizeBytes,
  type ParsedRemoteRepoInput,
} from './workspace-manager.js';

export {
  detectWorkspaceCommandPresets,
  extractLocalUrlsFromLogLine,
  openFolderInOsExplorer,
  WorkspaceRunnerManager,
  type WorkspaceProcessEvent,
} from './workspace-runner.js';
