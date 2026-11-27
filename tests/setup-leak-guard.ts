import { createRequire } from 'node:module';

// Fails any supertest request whose response body contains a password hash.
const nodeRequire = createRequire(import.meta.url);
const TestClass = nodeRequire('supertest/lib/test.js');

const original = TestClass.prototype.assert;
TestClass.prototype.assert = function (resError: unknown, res: any, fn: any) {
  const text: string = typeof res?.text === 'string' ? res.text : '';
  const leaked = text.includes('passwordHash') || (res?.body && JSON.stringify(res.body).includes('passwordHash'));
  return original.call(this, resError, res, (err: unknown, response: unknown) =>
    fn?.call(this, leaked ? new Error('Response body contains passwordHash') : err, response),
  );
};
