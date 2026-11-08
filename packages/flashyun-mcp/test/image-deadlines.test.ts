import assert from 'node:assert/strict';
import dnsPromises from 'node:dns/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { mock } from 'node:test';
import { fetchImage, imageSourceReference, searchImages } from '../src/images.js';
import { validatePublicURL } from '../src/security.js';

test('one search deadline bounds backend and DNS, caps candidates and shares each host lookup', { timeout: 5_000 }, async () => {
  const originalLookup = dnsPromises.lookup;
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  let rejectDNS!: (error: Error) => void;
  const pendingDNS = new Promise<never>((_resolve, reject) => { rejectDNS = reject; });
  let lookups = 0;
  const deadlines: number[] = [];
  mock.method(dnsPromises, 'lookup', async (hostname: string, options: unknown) => {
    if (hostname.endsWith('.slow.example')) { lookups += 1; return pendingDNS; }
    return originalLookup(hostname, options as never);
  });
  mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    deadlines.push(milliseconds);
    return nativeTimeout(150);
  });
  syncBuiltinESMExports();
  const results = Array.from({ length: 30 }, (_, index) => ({ title: `Image ${index}`,
    img_src: `https://candidate-${index}.slow.example/image.png`, url: `https://candidate-${index}.slow.example/source` }));
  const backend = createServer((_request, response) => {
    setTimeout(() => response.end(JSON.stringify({ results })), 20);
  });
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const address = backend.address();
  assert(address && typeof address === 'object');
  const started = performance.now();
  try {
    await assert.rejects(searchImages('fixture', { mode: 'ordinary', scope: 'scope' }, {
      serviceToken: 'private-fixture', searxngBaseURL: `http://127.0.0.1:${address.port}`,
    }), { name: 'TimeoutError' });
    assert(performance.now() - started < 1_500, 'search must stop while native DNS remains pending');
    assert.deepEqual(deadlines, [15_000]);
    assert.equal(lookups, 20, 'only twenty candidates; image/source hostname shares one lookup');
  } finally {
    rejectDNS(new Error('late DNS failure must remain observed'));
    await nextTurn();
    mock.restoreAll();
    syncBuiltinESMExports();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  }
});

test('the image download deadline includes DNS and observes its eventual rejection', { timeout: 5_000 }, async () => {
  let rejectDNS!: (error: Error) => void;
  const pendingDNS = new Promise<never>((_resolve, reject) => { rejectDNS = reject; });
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines: number[] = [];
  mock.method(dnsPromises, 'lookup', async () => pendingDNS);
  mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    deadlines.push(milliseconds);
    return nativeTimeout(30);
  });
  syncBuiltinESMExports();
  // Keep the event loop alive while the native, unref'ed deadline fires.
  const keeper = setInterval(() => {}, 1_000);
  try {
    const reference = imageSourceReference({ scope: 'scope', title: 'Source',
      url: 'https://source.example/page', image_url: 'https://slow.example/image.png' }, 'private-fixture');
    await assert.rejects(fetchImage(reference, { mode: 'ordinary', scope: 'scope' }, 'private-fixture'), { name: 'TimeoutError' });
    assert.deepEqual(deadlines, [45_000]);
  } finally {
    rejectDNS(new Error('late DNS failure must remain observed'));
    await nextTurn();
    clearInterval(keeper);
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('explicit cancellation interrupts DNS waiting and skips lookup when already cancelled', async () => {
  let rejectDNS!: (error: Error) => void;
  const pendingDNS = new Promise<never>((_resolve, reject) => { rejectDNS = reject; });
  let lookups = 0;
  mock.method(dnsPromises, 'lookup', async () => { lookups += 1; return pendingDNS; });
  syncBuiltinESMExports();
  try {
    const controller = new AbortController();
    const operation = validatePublicURL('https://cancel.example/image.png', controller.signal);
    controller.abort(new Error('fixture_cancelled'));
    await assert.rejects(operation, /fixture_cancelled/u);
    await assert.rejects(validatePublicURL('https://cancel.example/image.png', controller.signal), /fixture_cancelled/u);
    assert.equal(lookups, 1);
  } finally {
    rejectDNS(new Error('late cancelled DNS failure must remain observed'));
    await nextTurn();
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});
