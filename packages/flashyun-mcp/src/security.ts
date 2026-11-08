import { lookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import ipaddr from 'ipaddr.js';
import { Agent, Pool, ProxyAgent, type Dispatcher, request } from 'undici';
import type { SearchNetwork } from './network.js';

const MAX_REDIRECTS = 4;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;

export function assertPublicAddress(address: string): void {
  const parsed = ipaddr.process(address);
  if (parsed.range() !== 'unicast') throw new Error('web_content_unavailable');
}

export function assertPublicURL(url: URL): void {
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.hash) {
    throw new Error('web_content_unavailable');
  }
  const hostname = url.hostname.toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new Error('web_content_unavailable');
  }
  if (ipaddr.isValid(hostname)) assertPublicAddress(hostname);
}

type PublicAddress = { address: string; family: 4 | 6 };
export type PublicAddressCache = Map<string, Promise<PublicAddress[]>>;

async function lookupPublicAddresses(
  hostname: string,
): Promise<PublicAddress[]> {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  const result = answers.map(({ address, family }) => {
    assertPublicAddress(address);
    return { address, family: family === 6 ? (6 as const) : (4 as const) };
  });
  if (!result.length) throw new Error('web_content_unavailable');
  return result;
}

async function publicAddresses(
  hostname: string,
  signal?: AbortSignal,
  cache?: PublicAddressCache,
): Promise<PublicAddress[]> {
  signal?.throwIfAborted();
  let pending = cache?.get(hostname);
  if (!pending) {
    pending = lookupPublicAddresses(hostname);
    cache?.set(hostname, pending);
  }
  if (!signal) return pending;
  let listener: ReturnType<typeof addAbortListener> | undefined;
  try {
    // OS lookup has no native cancellation. Race its existing promise without
    // replacing DNS or leaving late lookup rejections unobserved.
    return await Promise.race([pending, new Promise<PublicAddress[]>((_resolve, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    })]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export async function validatePublicURL(
  input: string,
  signal?: AbortSignal,
  cache?: PublicAddressCache,
): Promise<string> {
  const url = new URL(input);
  assertPublicURL(url);
  await publicAddresses(url.hostname, signal, cache);
  return url.toString();
}

export async function pinnedAgent(url: URL, network?: SearchNetwork, signal?: AbortSignal): Promise<Dispatcher> {
  const answers = await publicAddresses(url.hostname, signal);
  if (network?.enabled) {
    const answer = answers[0];
    if (!answer) throw Error('web_content_unavailable');
    const host = answer.family === 6 ? `[${answer.address}]` : answer.address;
    const authority = `${host}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
    return new ProxyAgent({
      uri: network.url,
      proxyTunnel: true,
      ...(network.username || network.password
        ? {
            token: `Basic ${Buffer.from(`${network.username}:${network.password}`).toString('base64')}`,
          }
        : {}),
      requestTls: { rejectUnauthorized: !network.insecureSkipVerify, servername: url.hostname },
      proxyTls: { rejectUnauthorized: !network.insecureSkipVerify },
      // Official dispatcher composition pins CONNECT to the validated public
      // address. Native Undici still owns proxy auth, sockets, TLS and SNI.
      clientFactory: (origin, options) =>
        new Pool(origin, options as Pool.Options).compose(
          (dispatch) => (options, handler) => dispatch({ ...options, path: authority }, handler),
        ),
    });
  }
  let index = 0;
  return new Agent({
    connect: {
      lookup: (_hostname, options, callback) => {
        if (typeof options === 'object' && options.all) {
          (callback as unknown as (error: Error | null, addresses: typeof answers) => void)(
            null,
            answers,
          );
          return;
        }
        const family = typeof options === 'object' ? options.family : options;
        const matching =
          family === 4 || family === 6
            ? answers.filter((answer) => answer.family === family)
            : answers;
        const answer = matching[index % matching.length];
        index += 1;
        if (!answer) return callback(new Error('web_content_unavailable'), '', 4);
        callback(null, answer.address, answer.family);
      },
    },
  });
}

export type PublicPage = { url: string; contentType: string; body: string };

type PublicBytes = { url: string; contentType: string; body: Buffer };

async function fetchPublicBytes(
  input: string,
  policy: { accept: string; contentTypes: readonly string[]; maximumBytes: number },
  signal?: AbortSignal,
  network?: SearchNetwork,
): Promise<PublicBytes> {
  let current = new URL(input);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    assertPublicURL(current);
    const dispatcher = await pinnedAgent(current, network, signal);
    try {
      const response = await request(current, {
        dispatcher,
        ...(signal ? { signal } : {}),
        headers: {
          accept: policy.accept,
          'user-agent': 'FlashYun-Vane/1.0',
        },
        headersTimeout: 10_000,
        bodyTimeout: 15_000,
      });
      if (response.statusCode >= 300 && response.statusCode < 400) {
        const location = response.headers.location;
        await response.body.dump({ limit: 1, ...(signal ? { signal } : {}) });
        if (!location || redirects === MAX_REDIRECTS) throw new Error('web_content_unavailable');
        current = new URL(Array.isArray(location) ? (location[0] ?? '') : location, current);
        continue;
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        await response.body.dump({ limit: 1, ...(signal ? { signal } : {}) });
        throw new Error('web_content_unavailable');
      }
      const contentType =
        String(response.headers['content-type'] ?? '')
          .split(';', 1)[0]
          ?.trim()
          .toLowerCase() ?? '';
      const contentLength = Number(response.headers['content-length']);
      if (!policy.contentTypes.includes(contentType) || contentLength > policy.maximumBytes) {
        await response.body.dump({ limit: 1, ...(signal ? { signal } : {}) });
        throw new Error('web_content_unavailable');
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        const buffer = Buffer.from(chunk);
        size += buffer.length;
        if (size > policy.maximumBytes) {
          throw new Error('web_content_unavailable');
        }
        chunks.push(buffer);
      }
      return { url: current.toString(), contentType, body: Buffer.concat(chunks) };
    } finally {
      await dispatcher.close();
    }
  }
  throw new Error('web_content_unavailable');
}

export async function fetchPublicPage(
  input: string,
  signal?: AbortSignal,
  network?: SearchNetwork,
): Promise<PublicPage> {
  const result = await fetchPublicBytes(input, {
    accept: 'text/html,application/xhtml+xml,text/plain;q=0.8',
    contentTypes: ['text/html', 'application/xhtml+xml', 'text/plain'],
    maximumBytes: MAX_PAGE_BYTES,
  }, signal, network);
  return { ...result, body: result.body.toString('utf8') };
}

export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export const IMAGE_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

export async function fetchPublicImage(
  input: string,
  signal?: AbortSignal,
  network?: SearchNetwork,
): Promise<PublicBytes> {
  const image = await fetchPublicBytes(input, {
    accept: IMAGE_CONTENT_TYPES.join(','),
    contentTypes: IMAGE_CONTENT_TYPES,
    maximumBytes: MAX_IMAGE_BYTES,
  }, signal, network);
  if (!image.body.length) throw new Error('web_content_unavailable');
  return image;
}
