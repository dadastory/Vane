import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { parseSearchNetwork, type SearchNetwork } from './network.js';

export const retrievalModeSchema = z.enum(['speed', 'balanced', 'quality']);
export type RetrievalMode = z.infer<typeof retrievalModeSchema>;

export type RequestConfiguration = {
  mode: RetrievalMode | 'ordinary';
  embedding?: { model: string; key: string };
  network?: SearchNetwork;
  scope?: string;
};

const boundedHeader = (headers: Headers, name: string, maximum = 8_192): string => {
  const value = (headers.get(name) ?? '').trim();
  if (!value || value.length > maximum || /[\r\n]/u.test(value)) {
    throw new Error('vane_configuration_unavailable');
  }
  return value;
};

export const credentialsMatch = (actual: string, expected: string): boolean => {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
};

export function parseRequestConfiguration(
  headers: Headers,
  serviceToken: string,
): RequestConfiguration {
  const authorization = boundedHeader(headers, 'authorization');
  if (!serviceToken || !credentialsMatch(authorization, `Bearer ${serviceToken}`)) {
    throw new Error('vane_unauthorized');
  }
  if (headers.has('x-flashyun-embedding-context')) {
    throw new Error('vane_configuration_unavailable');
  }
  const mode = boundedHeader(headers, 'x-flashyun-search-mode', 32);
  if (mode !== 'ordinary') retrievalModeSchema.parse(mode);
  const hasModel = headers.has('x-flashyun-embedding-model');
  const hasKey = headers.has('x-flashyun-embedding-key');
  if (hasModel !== hasKey) throw new Error('vane_configuration_unavailable');
  const network = headers.has('x-flashyun-search-network')
    ? parseSearchNetwork(boundedHeader(headers, 'x-flashyun-search-network'))
    : undefined;
  const scope = headers.has('x-flashyun-search-scope')
    ? boundedHeader(headers, 'x-flashyun-search-scope', 256)
    : undefined;
  if (!hasModel) return { mode: 'ordinary', ...(network ? { network } : {}), ...(scope ? { scope } : {}) };
  return {
    mode: mode === 'ordinary' ? mode : retrievalModeSchema.parse(mode),
    ...(network ? { network } : {}),
    ...(scope ? { scope } : {}),
    embedding: {
      model: boundedHeader(headers, 'x-flashyun-embedding-model', 256),
      key: boundedHeader(headers, 'x-flashyun-embedding-key', 512),
    },
  };
}
