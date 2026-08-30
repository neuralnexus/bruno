const workspaceConfig = require('../utils/workspace-config');

class WorkspaceConfigCoordinator {
  #closed = false;
  #observers = new Set();

  #options = {
    observeWorkspaceFile: (workspacePath, content) => {
      if (this.#closed) return;
      for (const observer of this.#observers) {
        const result = observer(workspacePath, content);
        if (result && typeof result.then === 'function') {
          throw new Error('Workspace config observer must complete synchronously');
        }
      }
    }
  };

  registerObserver(observer) {
    if (this.#closed) throw new Error('Workspace config coordinator is closed');
    if (typeof observer !== 'function') throw new Error('Workspace config observer must be a function');
    this.#observers.add(observer);
    let registered = true;
    return () => {
      if (!registered) return false;
      registered = false;
      return this.#observers.delete(observer);
    };
  }

  close() {
    this.#closed = true;
    this.#observers.clear();
  }

  readWorkspaceConfig(workspacePath) {
    return workspaceConfig.readWorkspaceConfig(workspacePath, this.#options);
  }

  readWorkspaceConfigSnapshot(workspacePath) {
    return workspaceConfig.readWorkspaceConfigSnapshot(workspacePath, this.#options);
  }

  writeWorkspaceConfig(workspacePath, config) {
    return workspaceConfig.writeWorkspaceConfig(workspacePath, config, this.#options);
  }

  withWorkspaceConfigTransaction(workspacePath, callback) {
    return workspaceConfig.withWorkspaceConfigTransaction(workspacePath, callback, this.#options);
  }

  writeWorkspaceFileAtomic(workspacePath, content) {
    return workspaceConfig.writeWorkspaceFileAtomic(workspacePath, content, this.#options);
  }

  updateWorkspaceName(workspacePath, name) {
    return workspaceConfig.updateWorkspaceName(workspacePath, name, this.#options);
  }

  updateWorkspaceDocs(workspacePath, docs) {
    return workspaceConfig.updateWorkspaceDocs(workspacePath, docs, this.#options);
  }

  addCollectionToWorkspace(workspacePath, collection) {
    return workspaceConfig.addCollectionToWorkspace(workspacePath, collection, this.#options);
  }

  removeCollectionFromWorkspace(workspacePath, collectionPath) {
    return workspaceConfig.removeCollectionFromWorkspace(workspacePath, collectionPath, this.#options);
  }

  setCollectionGitRemote(workspacePath, collectionPath, remoteUrl) {
    return workspaceConfig.setCollectionGitRemote(workspacePath, collectionPath, remoteUrl, this.#options);
  }

  clearCollectionGitRemote(workspacePath, collectionPath) {
    return workspaceConfig.clearCollectionGitRemote(workspacePath, collectionPath, this.#options);
  }

  reorderWorkspaceCollections(workspacePath, collectionPaths) {
    return workspaceConfig.reorderWorkspaceCollections(workspacePath, collectionPaths, this.#options);
  }

  getWorkspaceCollections(workspacePath) {
    return workspaceConfig.getWorkspaceCollections(workspacePath, this.#options);
  }

  getUnopenableWorkspaceCollections(workspacePath) {
    return workspaceConfig.getUnopenableWorkspaceCollections(workspacePath, this.#options);
  }

  getWorkspaceApiSpecs(workspacePath) {
    return workspaceConfig.getWorkspaceApiSpecs(workspacePath, this.#options);
  }

  addApiSpecToWorkspace(workspacePath, apiSpec) {
    return workspaceConfig.addApiSpecToWorkspace(workspacePath, apiSpec, this.#options);
  }

  removeApiSpecFromWorkspace(workspacePath, apiSpecPath) {
    return workspaceConfig.removeApiSpecFromWorkspace(workspacePath, apiSpecPath, this.#options);
  }
}

module.exports = { WorkspaceConfigCoordinator };
