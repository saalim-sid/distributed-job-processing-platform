import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { env } from '../src/config/env';
import { apiKeyAuth } from '../src/auth/api-key';
import { assertSafeWebhookUrl } from '../src/security/webhook-url';

describe('Webhook URL guard', () => {
  const blocked = [
    'http://127.0.0.1/',
    'http://localhost:8080/',
    'http://169.254.169.254/latest',
    'http://10.1.2.3/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'file:///etc/passwd',
  ];

  for (const url of blocked) {
    it(`blocks ${url}`, async () => {
      await assert.rejects(assertSafeWebhookUrl(url));
    });
  }

  it('allows a public address', async () => {
    await assertSafeWebhookUrl('https://1.1.1.1/hook');
    await assertSafeWebhookUrl('http://[::ffff:1.1.1.1]/hook');
  });
});

describe('API key auth', () => {
  it('rejects missing or wrong keys and allows valid keys and public routes', async () => {
    env.apiKeys.add('k1');
    try {
      const app = Fastify();
      app.addHook('onRequest', apiKeyAuth);
      app.get('/api/v1/health', async () => 'ok');
      app.get('/x', async () => 'ok');

      assert.equal((await app.inject('/x')).statusCode, 401);
      assert.equal(
        (await app.inject({ url: '/x', headers: { 'x-api-key': 'nope' } })).statusCode,
        401
      );
      assert.equal(
        (await app.inject({ url: '/x', headers: { 'x-api-key': 'k1' } })).statusCode,
        200
      );
      assert.equal((await app.inject('/api/v1/health')).statusCode, 200);
    } finally {
      env.apiKeys.delete('k1');
    }
  });
});
