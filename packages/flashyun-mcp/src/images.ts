import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { RequestConfiguration } from './config.js';
import { fetchPublicImage, validatePublicURL, type PublicAddressCache } from './security.js';

const REFERENCE_PURPOSE = 'flashyun-vane-image-source-v1\0';
const REFERENCE_LIFETIME_SECONDS = 24 * 60 * 60;
export const MAX_IMAGE_REFERENCE_LENGTH = 32_768;

const sourceSchema = z.object({
  title: z.string().max(480).refine((title) => Array.from(title).length <= 240),
  image_url: z.string().url().max(8_192),
  url: z.string().url().max(2_048),
  scope: z.string().min(1).max(256),
  exp: z.number().int().positive(),
}).strict();
type ImageSource = z.infer<typeof sourceSchema>;

export type ImageSearchOutput = {
  images: Array<{ title: string; image_url: string; url: string; source_ref: string }>;
  sources: Array<{ title: string; url: string; hostname: string }>;
};

function signature(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(REFERENCE_PURPOSE).update(payload).digest();
}

export function imageSourceReference(
  source: Omit<ImageSource, 'exp'>,
  secret: string,
  now = Math.floor(Date.now() / 1_000),
): string {
  const payload = Buffer.from(JSON.stringify(sourceSchema.parse({
    ...source, exp: now + REFERENCE_LIFETIME_SECONDS,
  }))).toString('base64url');
  return `${payload}.${signature(payload, secret).toString('base64url')}`;
}

export function resolveImageSource(
  reference: string,
  scope: string,
  secret: string,
  now = Math.floor(Date.now() / 1_000),
): ImageSource {
  try {
    if (!scope || reference.length > MAX_IMAGE_REFERENCE_LENGTH ||
        !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/u.test(reference)) throw Error();
    const [payload, encodedSignature] = reference.split('.');
    if (!payload || !encodedSignature ||
        !timingSafeEqual(signature(payload, secret), Buffer.from(encodedSignature, 'base64url'))) throw Error();
    const source = sourceSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
    if (source.scope !== scope || source.exp <= now || source.exp > now + REFERENCE_LIFETIME_SECONDS) throw Error();
    return source;
  } catch {
    throw new Error('image_reference_invalid');
  }
}

const searxngImagesSchema = z.object({
  results: z.array(z.object({
    title: z.string(),
    url: z.string(),
    img_src: z.string().optional(),
  })),
});

export async function searchImages(
  query: string,
  config: RequestConfiguration,
  dependencies: { searxngBaseURL: string; searxngHeaders?: Record<string, string>; serviceToken: string },
): Promise<ImageSearchOutput> {
  const signal = AbortSignal.timeout(15_000);
  if (!config.scope) throw new Error('image_reference_invalid');
  const normalizedQuery = query.replace(/\s+/gu, ' ').trim();
  if (!normalizedQuery || normalizedQuery.length > 1_000) throw new Error('search_query_invalid');
  const url = new URL('/search', `${dependencies.searxngBaseURL.replace(/\/$/u, '')}/`);
  url.searchParams.set('format', 'json');
  url.searchParams.set('categories', 'images');
  url.searchParams.set('q', normalizedQuery);
  const response = await fetch(url, {
    headers: { ...dependencies.searxngHeaders, accept: 'application/json' },
    signal,
  });
  if (!response.ok) throw new Error('search_backend_unavailable');
  const candidates = searxngImagesSchema.parse(await response.json()).results;
  const scope = config.scope;
  const addresses: PublicAddressCache = new Map();
  const validated = await Promise.allSettled(candidates.slice(0, 20).map(async (candidate) => {
    if (!candidate.img_src || candidate.img_src.length > 8_192 || candidate.url.length > 2_048) throw Error();
    const [image_url, sourceURL] = await Promise.all([
      validatePublicURL(candidate.img_src, signal, addresses), validatePublicURL(candidate.url, signal, addresses),
    ]);
    if (sourceURL.length > 2_048) throw Error();
    const title = Array.from(candidate.title.trim()).slice(0, 240).join('');
    return { title, image_url, url: sourceURL, source_ref: imageSourceReference({
      title, image_url, url: sourceURL, scope,
    }, dependencies.serviceToken) };
  }));
  signal.throwIfAborted();
  const seen = new Set<string>();
  const images = validated.flatMap((result) => {
    if (result.status !== 'fulfilled' || seen.has(result.value.image_url)) return [];
    seen.add(result.value.image_url);
    return [result.value];
  }).slice(0, 10);
  const sourceURLs = new Set<string>();
  return { images, sources: images.flatMap(({ title, url: sourceURL }) => {
    if (sourceURLs.has(sourceURL)) return [];
    sourceURLs.add(sourceURL);
    return [{ title, url: sourceURL, hostname: new URL(sourceURL).hostname }];
  }) };
}

export async function fetchImage(
  reference: string,
  config: RequestConfiguration,
  serviceToken: string,
) {
  const source = resolveImageSource(reference, config.scope ?? '', serviceToken);
  const image = await fetchPublicImage(source.image_url, AbortSignal.timeout(45_000), config.network);
  return {
    content: [{ type: 'image' as const, data: image.body.toString('base64'), mimeType: image.contentType }],
    structuredContent: { source: { title: source.title, url: source.url }, byte_size: image.body.length },
  };
}
