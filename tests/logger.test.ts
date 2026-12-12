import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'stream';
import pino from 'pino';
import { loggerOptions } from '../src/logger';

describe('logger', () => {
  it('redacts API keys, auth headers and secrets', () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const log = pino({ ...loggerOptions, level: 'info' }, stream);

    log.info(
      {
        req: { headers: { 'x-api-key': 'key-123', authorization: 'Bearer tok-456' } },
        db: { password: 'pw-789' },
      },
      'request'
    );

    const out = lines.join('');
    for (const secret of ['key-123', 'tok-456', 'pw-789']) assert.ok(!out.includes(secret), secret);
    assert.match(out, /\[redacted\]/);
    assert.equal(JSON.parse(out).service, 'job-platform');
  });
});
