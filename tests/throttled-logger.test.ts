import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { throttledErrorLogger } from '../src/logger';

function fakeLog() {
  const lines: { level: string; obj: any; msg: string }[] = [];
  return {
    lines,
    error: (obj: any, msg: string) => lines.push({ level: 'error', obj, msg }),
    info: (obj: any, msg: string) => lines.push({ level: 'info', obj, msg }),
  };
}

describe('throttledErrorLogger', () => {
  it('logs the first error, then hides repeats inside the window', () => {
    const log = fakeLog();
    let t = 0;
    const errors = throttledErrorLogger(log as any, 'Redis error', 30000, () => t);

    for (let i = 0; i < 50; i++) {
      t += 100;
      errors.error(new Error('ECONNREFUSED'));
    }

    assert.equal(log.lines.length, 1);
  });

  it('logs again after the window with the count it hid', () => {
    const log = fakeLog();
    let t = 0;
    const errors = throttledErrorLogger(log as any, 'Redis error', 30000, () => t);

    errors.error(new Error('ECONNREFUSED'));
    errors.error(new Error('ECONNREFUSED'));
    errors.error(new Error('ECONNREFUSED'));
    t = 31000;
    errors.error(new Error('ECONNREFUSED'));

    assert.equal(log.lines.length, 2);
    assert.equal(log.lines[1].obj.suppressed, 2);
  });

  it('always logs a different error right away', () => {
    const log = fakeLog();
    const errors = throttledErrorLogger(log as any, 'Redis error', 30000, () => 0);
    errors.error(new Error('ECONNREFUSED'));
    errors.error(new Error('NOAUTH'));
    assert.equal(log.lines.length, 2);
  });

  it('logs one recovery line, and only after a failure', () => {
    const log = fakeLog();
    const errors = throttledErrorLogger(log as any, 'Redis error', 30000, () => 0);

    errors.recovered();
    assert.equal(log.lines.length, 0);

    errors.error(new Error('ECONNREFUSED'));
    errors.error(new Error('ECONNREFUSED'));
    errors.recovered();
    errors.recovered();

    assert.equal(log.lines.length, 2);
    assert.equal(log.lines[1].msg, 'Redis error: recovered');
    assert.equal(log.lines[1].obj.suppressed, 1);
  });
});
