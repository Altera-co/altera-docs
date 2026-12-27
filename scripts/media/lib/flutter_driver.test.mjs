import assert from 'node:assert/strict';
import test from 'node:test';
import { createAlteraSession, loadPlaywright } from './flutter_driver.mjs';

for (const stage of ['goto', 'waitForSelector']) {
  test(`closes the browser when ${stage} times out during session startup`, async (t) => {
    const { chromium } = loadPlaywright();
    const url = 'http://localhost/';
    const timeout = new Error(`${stage} timed out`);
    const page = {
      on() {},
      async addInitScript() {},
      async goto() { return { status: () => 200 }; },
      url: () => url,
      async [stage]() { throw timeout; },
    };
    const close = t.mock.fn(async () => {});
    t.mock.method(chromium, 'launch', async () => ({
      async newContext() { return { newPage: async () => page }; },
      close,
    }));

    await assert.rejects(createAlteraSession({ url }), (error) => error === timeout);
    assert.equal(close.mock.callCount(), 1);
  });
}
