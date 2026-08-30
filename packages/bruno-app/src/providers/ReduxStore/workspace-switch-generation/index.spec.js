import {
  advanceWorkspaceSwitchGeneration,
  getWorkspaceSwitchGeneration
} from './index';

describe('workspace switch generation', () => {
  it('advances and exposes one dependency-neutral generation', () => {
    const previous = getWorkspaceSwitchGeneration();

    expect(advanceWorkspaceSwitchGeneration()).toBe(previous + 1);
    expect(getWorkspaceSwitchGeneration()).toBe(previous + 1);
  });
});
