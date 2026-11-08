import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { fetchImage, imageSourceReference, resolveImageSource, searchImages } from '../src/images.js';

const secret = 'private-test-service-token';
const source = { title: 'Original image', image_url: 'https://1.1.1.1/image.png', url: 'https://1.1.1.1/source', scope: 'scope-a' };

test('source references authenticate selected URLs, source, scope, purpose and 24-hour expiry', () => {
  const reference = imageSourceReference(source, secret, 1_000);
  assert.deepEqual(resolveImageSource(reference, source.scope, secret, 1_001), { ...source, exp: 87_400 });
  assert.throws(() => resolveImageSource(reference, 'scope-b', secret, 1_001), /image_reference_invalid/u);
  assert.throws(() => resolveImageSource(reference, '', secret, 1_001), /image_reference_invalid/u);
  assert.throws(() => resolveImageSource(reference, source.scope, 'other-key', 1_001), /image_reference_invalid/u);
  assert.throws(() => resolveImageSource(reference, source.scope, secret, 87_400), /image_reference_invalid/u);
  const [payload] = reference.split('.');
  assert(payload);
  const changedPayload = Buffer.from(JSON.stringify({ ...source, image_url: 'http://127.0.0.1/private', exp: 87_400 })).toString('base64url');
  assert.throws(() => resolveImageSource(`${changedPayload}.${reference.split('.')[1]}`, source.scope, secret, 1_001), /image_reference_invalid/u);
  const otherPurpose = createHmac('sha256', secret).update(payload).digest('base64url');
  assert.throws(() => resolveImageSource(`${payload}.${otherPurpose}`, source.scope, secret, 1_001), /image_reference_invalid/u);
  for (const malformed of ['', 'x.y', 'x'.repeat(32_769), 'e30.invalid']) {
    assert.throws(() => resolveImageSource(malformed, source.scope, secret, 1_001), /image_reference_invalid/u);
  }
});

test('image discovery separates source pages, deduplicates images and filters unsafe results', async () => {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '', 'http://fixture');
    assert.equal(url.searchParams.get('categories'), 'images');
    assert.equal(url.searchParams.get('format'), 'json');
    assert.equal(url.searchParams.get('q'), 'garden flowers');
    assert.equal(request.headers['x-search-test'], 'private-header');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ results: [
      { title: source.title, img_src: source.image_url, url: source.url },
      { title: 'same image', img_src: source.image_url, url: source.url },
      { title: 'no image', url: source.url },
      { title: 'unsafe image', img_src: 'http://127.0.0.1/private', url: source.url },
      { title: 'unsafe source', img_src: source.image_url, url: 'http://10.0.0.1/private' },
      { title: 'oversized source', img_src: source.image_url, url: `https://1.1.1.1/${'x'.repeat(2_048)}` },
      { title: 'inline', img_src: 'data:image/png;base64,private', url: source.url },
    ] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  try {
    const dependencies = { searxngBaseURL: `http://127.0.0.1:${address.port}`, serviceToken: secret,
      searxngHeaders: { 'x-search-test': 'private-header' } };
    const result = await searchImages(' garden   flowers ', { mode: 'ordinary', scope: source.scope }, dependencies);
    assert.equal(result.images.length, 1);
    assert.deepEqual(result.sources, [{ title: source.title, url: source.url, hostname: '1.1.1.1' }]);
    assert.equal(result.images[0]?.image_url, source.image_url);
    assert.equal(result.images[0]?.url, source.url);
    assert.equal(resolveImageSource(result.images[0]!.source_ref, source.scope, secret).image_url, source.image_url);
    assert(!JSON.stringify(result).includes('private-header'));
    await assert.rejects(searchImages('query', { mode: 'ordinary' }, dependencies), /image_reference_invalid/u);
    await assert.rejects(searchImages('  ', { mode: 'ordinary', scope: source.scope }, dependencies), /search_query_invalid/u);
    await assert.rejects(fetchImage(result.images[0]!.source_ref, { mode: 'ordinary', scope: 'scope-b' }, secret), /image_reference_invalid/u);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

for (const count of [101, 150]) {
  test(`merged image results admit ${count} candidates while retaining the display bound`, async () => {
    const results = Array.from({ length: count }, (_, index) => ({ title: `Image ${index}`,
      img_src: `https://1.1.1.1/image-${index}.png`, url: `https://1.1.1.1/source-${index}` }));
    const backend = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ results }));
    });
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
    const address = backend.address();
    assert(address && typeof address === 'object');
    try {
      const result = await searchImages('fixture', { mode: 'ordinary', scope: source.scope }, {
        searxngBaseURL: `http://127.0.0.1:${address.port}`, serviceToken: secret,
      });
      assert.equal(result.images.length, 10);
      assert.equal(result.sources.length, 10);
      assert.deepEqual(result.images.map((image) => image.title),
        Array.from({ length: 10 }, (_, index) => `Image ${index}`));
      assert.equal(resolveImageSource(result.images[0]!.source_ref, source.scope, secret).image_url,
        results[0]!.img_src);
    } finally {
      await new Promise<void>((resolve) => backend.close(() => resolve()));
    }
  });
}
