import { JobHandlerRegistry } from '../../interfaces/job';
import { demoEcho } from './demo-echo';

export const jobHandlers: JobHandlerRegistry = {
  'demo.echo': demoEcho,
};

export const JOB_TYPES = Object.keys(jobHandlers);
