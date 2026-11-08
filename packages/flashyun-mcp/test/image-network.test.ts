import assert from 'node:assert/strict';
import dnsPromises from 'node:dns/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { connect, type Socket } from 'node:net';
import test, { mock } from 'node:test';
import { fetchImage, imageSourceReference } from '../src/images.js';
import { fetchPublicImage, fetchPublicPage, MAX_IMAGE_BYTES } from '../src/security.js';

test('image transfer uses pinned proxy transport, bounded bytes and isolated MCP image content', { timeout: 30_000 }, async () => {
  const originalLookup = dnsPromises.lookup;
  mock.method(dnsPromises, 'lookup', async (hostname: string, options: unknown) => {
    if (hostname.endsWith('.image.example')) return [{ address: '93.184.216.34', family: 4 }];
    if (hostname === 'mixed.example') return [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }];
    return originalLookup(hostname, options as never);
  });
  syncBuiltinESMExports();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWM0AAAAASUVORK5CYII=', 'base64');
  const target = createServer((request, response) => {
    assert.equal(request.headers['proxy-authorization'], undefined);
    assert.equal(request.headers.authorization, undefined);
    const path = request.url ?? '';
    if (path === '/redirect-public') {
      response.writeHead(302, { location: 'http://second.image.example/image' }).end();
    } else if (path === '/redirect-private') {
      response.writeHead(302, { location: 'http://169.254.169.254/private' }).end();
    } else if (path === '/redirect-credentials') {
      response.writeHead(302, { location: 'http://user:password@first.image.example/image' }).end();
    } else if (path === '/loop') {
      response.writeHead(302, { location: '/loop' }).end();
    } else if (path === '/oversized-header') {
      response.writeHead(200, { 'content-type': 'image/png', 'content-length': MAX_IMAGE_BYTES + 1 }).end();
    } else if (path === '/oversized-body' || path === '/maximum-image') {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(Buffer.alloc(MAX_IMAGE_BYTES + (path === '/oversized-body' ? 1 : 0), 1));
    } else if (path === '/oversized-page') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(Buffer.alloc(2 * 1024 * 1024 + 1, 1));
    } else if (path === '/empty') {
      response.writeHead(200, { 'content-type': 'image/png' }).end();
    } else if (path === '/svg') {
      response.writeHead(200, { 'content-type': 'image/svg+xml' }).end('<svg/>');
    } else if (path === '/bad-status') {
      response.writeHead(403, { 'content-type': 'image/png' }).end(png);
    } else {
      response.writeHead(200, { 'content-type': 'image/png; charset=binary' }).end(png);
    }
  });
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  const targetAddress = target.address();
  assert(targetAddress && typeof targetAddress === 'object');
  const proxy = createServer();
  const sockets = new Set<Socket>();
  const tunnels: string[] = [];
  proxy.on('connect', (request, socket, head) => {
    sockets.add(socket);
    tunnels.push(request.url ?? '');
    assert.equal(request.headers['proxy-authorization'], `Basic ${Buffer.from('name:secret').toString('base64')}`);
    const upstream = connect(targetAddress.port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const proxyAddress = proxy.address();
  assert(proxyAddress && typeof proxyAddress === 'object');
  const network = { enabled: true, url: `http://127.0.0.1:${proxyAddress.port}`, username: 'name',
    password: 'secret', insecureSkipVerify: false, revision: 1 };
  const imageURL = (path: string) => `http://first.image.example${path}`;
  try {
    const reference = imageSourceReference({ title: 'Source title', url: 'https://source.example/page',
      image_url: imageURL('/image'), scope: 'scope-a' }, 'private-key');
    const result = await fetchImage(reference, { mode: 'ordinary', scope: 'scope-a', network }, 'private-key');
    assert.deepEqual(result.structuredContent, { source: { title: 'Source title', url: 'https://source.example/page' }, byte_size: png.length });
    assert.deepEqual(result.content, [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }]);
    assert(!JSON.stringify(result.structuredContent).includes(png.toString('base64')));
    assert(!JSON.stringify(result.structuredContent).includes('private-key'));
    assert.deepEqual((await fetchPublicImage(imageURL('/redirect-public'), undefined, network)).body, png);
    const beforeRejected = tunnels.length;
    for (const path of ['/redirect-private', '/redirect-credentials']) {
      await assert.rejects(fetchPublicImage(imageURL(path), undefined, network));
    }
    assert.equal(tunnels.length, beforeRejected + 2, 'unsafe redirects must not open a second connection');
    for (const url of ['http://127.0.0.1/private', 'http://mixed.example/private']) {
      await assert.rejects(fetchPublicImage(url, undefined, network));
    }
    assert.equal(tunnels.length, beforeRejected + 2);
    for (const path of ['/loop', '/oversized-header', '/oversized-body', '/empty', '/svg', '/bad-status']) {
      await assert.rejects(fetchPublicImage(imageURL(path), AbortSignal.timeout(5_000), network));
    }
    assert.equal((await fetchPublicImage(imageURL('/maximum-image'), undefined, network)).body.length, MAX_IMAGE_BYTES);
    await assert.rejects(fetchPublicPage(imageURL('/oversized-page'), undefined, network));
    await assert.rejects(fetchPublicImage(imageURL('/image'), AbortSignal.abort(), network));
    assert(tunnels.every((authority) => authority === '93.184.216.34:80'));
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    for (const socket of sockets) socket.destroy();
    proxy.closeAllConnections();
    target.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => proxy.close(() => resolve())),
      new Promise<void>((resolve) => target.close(() => resolve())),
    ]);
  }
});
