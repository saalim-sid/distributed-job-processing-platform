type QueryResult = { rows: any[]; rowCount?: number };

export function fakePool(responses: QueryResult[] = []) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  return {
    calls,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return responses.shift() ?? { rows: [], rowCount: 0 };
    },
  };
}

export function fakeQueue(existingJob: { remove: () => Promise<void> } | null = null) {
  const added: { name: string; data: any; opts: any }[] = [];
  return {
    added,
    getJobCalls: 0,
    failAdd: null as Error | null,
    async add(name: string, data: any, opts: any) {
      if (this.failAdd) throw this.failAdd;
      added.push({ name, data, opts });
      return { id: data.jobId };
    },
    async getJob() {
      this.getJobCalls++;
      return existingJob;
    },
  };
}

export function fakeRedis(evalResult: [number, number, number] = [1, 59, 0]) {
  const store = new Map<string, string>();
  return {
    store,
    setArgs: [] as unknown[][],
    pingError: null as Error | null,
    evalCalls: 0,
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async set(key: string, value: string, ...rest: unknown[]) {
      this.setArgs.push([key, value, ...rest]);
      if (rest.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    },
    async del(key: string) {
      return store.delete(key) ? 1 : 0;
    },
    async ping() {
      if (this.pingError) throw this.pingError;
      return 'PONG';
    },
    async eval() {
      this.evalCalls++;
      return evalResult;
    },
  };
}

export function fakeSchedulesQueue() {
  return {
    upserts: [] as unknown[][],
    removed: [] as string[],
    async upsertJobScheduler(...args: unknown[]) {
      this.upserts.push(args);
      return {};
    },
    async removeJobScheduler(id: string) {
      this.removed.push(id);
      return true;
    },
  };
}

export function fakeDeps(
  opts: { responses?: QueryResult[]; evalResult?: [number, number, number] } = {}
) {
  return {
    pool: fakePool(opts.responses),
    queue: fakeQueue(),
    redis: fakeRedis(opts.evalResult),
    schedulesQueue: fakeSchedulesQueue(),
  };
}
