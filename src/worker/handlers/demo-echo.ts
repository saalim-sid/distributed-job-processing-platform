import { JobHandlerDefinition } from '../../interfaces/job';

export const demoEcho: JobHandlerDefinition = {
  timeoutMs: 10000,
  handler: async (payload) => ({ echo: payload }),
};
