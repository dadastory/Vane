# Private search MCP

`web_search` keeps the existing ordinary/embedding retrieval contract. Image
discovery uses the installed SearXNG image engines independently of embedding or
drawing-model bindings. The FlashYun SearXNG profile explicitly enables `bing
images`, `baidu images` and `sogou images`; it does not require Google access.

Authenticated runtime requests may supply `X-FlashYun-Search-Scope`. Ordinary web
search accepts requests without it. Both image operations require it:

- `image_search({query})` returns at most ten original image URLs, source-page
  URLs, titles and authenticated `source_ref` values, plus distinct source pages.
  A reference expires after 24 hours and is valid only in the issuing scope.
- `fetch_image({source_ref})` is an internal binary transport. Exclude it from
  every model-facing allowed-tool list. It returns one standard MCP image block
  and structured source/byte-count metadata. Base64 never appears in text or
  structured content. The runtime must consume it privately, fully decode the
  raster, persist it through ConversationAssets, and return an asset reference.

References use the existing private service credential with a separate HMAC
purpose prefix; rotating that credential invalidates outstanding references.
Image downloads reuse the same Undici/ipaddr URL, DNS-pinning, redirect and
request-time proxy policy as page reads. PNG/JPEG/WebP alone are accepted, with a
16 MiB streaming cap and 45-second overall timeout. Images and source pages are
validated before references are issued; downloads validate each network hop
again. Source pages are attribution, not evidence of authorship or a reuse
license. Never replace the original image URL with its search thumbnail.

Use the existing remote development host for the workspace's single-worker Node
tests and TypeScript build. New tests cover reference authenticity/scope/expiry,
source discovery, binary-only MCP results, proxy isolation, unsafe redirects,
mixed DNS answers, raster MIME and byte budgets. Live engine reachability still
requires a deployed SearXNG profile and its configured network policy.

Image discovery shares one 15-second deadline across SearXNG HTTP and validation
of at most twenty candidates. Repeated hostnames share their lookup promise
within that request. The 45-second download deadline includes DNS validation.
Official Node abort listeners stop waiting at either deadline; OS `dns.lookup`
itself cannot be cancelled and may finish later, with its result or rejection
still observed. The system DNS resolver must resolve public image/source hosts:
using an egress proxy does not bypass public-address validation or delegate it
to unvalidated proxy-side DNS.
