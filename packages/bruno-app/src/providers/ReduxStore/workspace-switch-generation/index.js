let generation = 0;

export const getWorkspaceSwitchGeneration = () => generation;

export const advanceWorkspaceSwitchGeneration = () => {
  generation += 1;
  return generation;
};
