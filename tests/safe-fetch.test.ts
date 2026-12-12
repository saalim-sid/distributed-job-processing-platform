import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { AddressInfo } from 'net';
import { env } from '../src/config/env';
import { safeFetch, safeLookup } from '../src/security/webhook-url';

describe('safeFetch (connect-time guard)', () => {
  let server: http.Server;
  let port: number;

  before(async () => {
    server = http.createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('blocks a hostname that resolves to a private IP at connect time', async () => {
    await assert.rejects(safeFetch(`http://localhost:${port}/`), (err: any) =>
      /blocked: private or reserved/.test(String(err?.cause?.message ?? err?.message))
    );
  });

  it('blocks a private IP literal', async () => {
    await assert.rejects(safeFetch(`http://127.0.0.1:${port}/`), (err: any) =>
      /blocked: private or reserved/.test(String(err?.cause?.message ?? err?.message))
    );
  });

  it('connects when private webhooks are allowed (local development)', async () => {
    env.webhookAllowPrivate = true;
    try {
      const res = await safeFetch(`http://localhost:${port}/`);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'ok');
    } finally {
      env.webhookAllowPrivate = false;
    }
  });

  it('safeLookup rejects private results and passes public ones through', async () => {
    const run = (host: string, all: boolean) =>
      new Promise<{ err: Error | null; result: unknown }>((resolve) =>
        safeLookup(host, { all } as any, (err: Error | null, result: unknown) =>
          resolve({ err, result })
        )
      );

    assert.match(String((await run('localhost', false)).err?.message), /blocked/);
    const pub = await run('1.1.1.1', true);
    assert.equal(pub.err, null);
    assert.deepEqual(pub.result, [{ address: '1.1.1.1', family: 4 }]);
  });
});
