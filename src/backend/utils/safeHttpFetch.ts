import dns from 'dns';
import dnsPromises from 'dns/promises';
import https from 'https';
import net from 'net';
import { LookupFunction } from 'net';
import fetch, { RequestInit, Response, isRedirect } from 'node-fetch';

/**
 * Maximum number of redirects followed by safeFetch
 */
const MAX_REDIRECTS = 5;

/**
 * Error thrown when a URL is rejected as unsafe for server-side fetching
 */
export class UnsafeUrlError extends Error {
  /**
   * @param message - reason the URL was rejected
   */
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

/**
 * Result of resolving and validating a URL for outbound fetching
 */
export interface ValidatedFetchTarget {
  /**
   * Parsed request URL
   */
  url: URL;

  /**
   * Public IP address selected for the connection
   */
  address: string;

  /**
   * Address family for the selected IP
   */
  family: 4 | 6;
}

/**
 * DNS lookup function used while validating hostnames
 */
export type DnsLookupFn = (
  hostname: string,
  options: dns.LookupAllOptions
) => Promise<dns.LookupAddress[]>;

/**
 * Fetch implementation used after URL validation
 */
export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Optional overrides used by tests
 */
export interface SafeHttpDependencies {
  /**
   * Custom DNS lookup implementation
   */
  lookup?: DnsLookupFn;

  /**
   * Custom fetch implementation
   */
  fetchFn?: FetchFn;
}

/**
 * Strip brackets from IPv6 hostnames returned by URL parsers
 *
 * @param hostname - hostname from URL.hostname
 */
function normalizeHostname(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }

  return hostname;
}

/**
 * IANA IPv4 special-purpose ranges that must not be contacted
 *
 * @see https://www.iana.org/assignments/iana-ipv4-special-registry
 */
const BLOCKED_IPV4_CIDRS: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/**
 * IANA special-purpose prefixes inside global unicast 2000::/3
 *
 * @see https://www.iana.org/assignments/iana-ipv6-special-registry
 */
const BLOCKED_IPV6_CIDRS_IN_GLOBAL_UNICAST: Array<[string, number]> = [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
];

/**
 * Convert an IPv4 address string to a 32-bit unsigned integer
 *
 * @param ip - IPv4 address
 */
function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);

  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

/**
 * Check whether an IPv4 address falls inside a CIDR prefix
 *
 * @param ip - IPv4 address
 * @param network - network address
 * @param prefixLength - prefix length in bits
 */
function ipv4InCidr(ip: string, network: string, prefixLength: number): boolean {
  const mask = prefixLength === 0 ? 0 : (0xffffffff << (32 - prefixLength)) >>> 0;

  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(network) & mask);
}

/**
 * Returns true when an IPv4 address is from an IANA special-purpose / non-global range
 *
 * @param ip - IPv4 address
 */
function isBlockedIpv4(ip: string): boolean {
  return BLOCKED_IPV4_CIDRS.some(([network, prefixLength]) => {
    return ipv4InCidr(ip, network, prefixLength);
  });
}

/**
 * Expand an IPv6 address to eight 16-bit hextets
 *
 * @param ip - IPv6 address
 */
function expandIpv6(ip: string): number[] {
  const halves = ip.toLowerCase().split('::');
  const parse = (half: string): number[] => {
    return half === '' ? [] : half.split(':').map((part) => parseInt(part, 16));
  };
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - tail.length;

  if (halves.length > 2 || missing < 0 || (halves.length === 1 && missing !== 0)) {
    throw new UnsafeUrlError('Invalid IPv6 address');
  }

  return [...head, ...Array(missing).fill(0), ...tail];
}

/**
 * Convert expanded IPv6 hextets to a 128-bit integer
 *
 * @param hextets - eight hextets
 */
function ipv6ToBigInt(hextets: number[]): bigint {
  return hextets.reduce((value, hextet) => {
    return (value << 16n) + BigInt(hextet);
  }, 0n);
}

/**
 * Check whether an IPv6 address falls inside a CIDR prefix
 *
 * @param address - address as bigint
 * @param network - network prefix string
 * @param prefixLength - prefix length in bits
 */
function ipv6InCidr(address: bigint, network: string, prefixLength: number): boolean {
  const networkValue = ipv6ToBigInt(expandIpv6(network));
  const shift = BigInt(128 - prefixLength);
  const mask = prefixLength === 0 ? 0n : (((1n << BigInt(prefixLength)) - 1n) << shift);

  return (address & mask) === (networkValue & mask);
}

/**
 * Returns true unless the address is globally routable unicast in 2000::/3
 * excluding IANA special-purpose ranges inside that space
 *
 * @param ip - IPv6 address
 */
function isBlockedIpv6(ip: string): boolean {
  const normalized = normalizeHostname(ip).toLowerCase();

  /**
   * Textual IPv4-mapped forms are outside 2000::/3 after expansion would fail;
   * reject dotted-quad suffixes up front.
   */
  if (/:(\d{1,3}(?:\.\d{1,3}){3})$/.test(normalized)) {
    return true;
  }

  const address = ipv6ToBigInt(expandIpv6(normalized));

  if (!ipv6InCidr(address, '2000::', 3)) {
    return true;
  }

  return BLOCKED_IPV6_CIDRS_IN_GLOBAL_UNICAST.some(([network, prefixLength]) => {
    return ipv6InCidr(address, network, prefixLength);
  });
}

/**
 * Returns true when a resolved IP must not be contacted
 *
 * @param ip - IPv4 or IPv6 address from DNS
 */
export function isBlockedIpAddress(ip: string): boolean {
  const normalized = normalizeHostname(ip.trim());
  const version = net.isIP(normalized);

  if (version === 4) {
    return isBlockedIpv4(normalized);
  }

  if (version === 6) {
    return isBlockedIpv6(normalized);
  }

  return true;
}

/**
 * Parse a candidate URL: https only, domain hostname, no credentials
 *
 * @param urlString - user-supplied URL
 */
export function parseHttpsUrl(urlString: string): URL {
  let url: URL;

  try {
    url = new URL(urlString);
  } catch {
    throw new UnsafeUrlError('Invalid URL');
  }

  if (url.protocol !== 'https:') {
    throw new UnsafeUrlError('Only https URLs are allowed');
  }

  if (url.username !== '' || url.password !== '') {
    throw new UnsafeUrlError('URLs with credentials are not allowed');
  }

  const hostname = normalizeHostname(url.hostname);

  if (!hostname) {
    throw new UnsafeUrlError('URL hostname is required');
  }

  if (net.isIP(hostname)) {
    throw new UnsafeUrlError('IP address URLs are not allowed');
  }

  return url;
}

/**
 * Resolve a domain name and reject private / loopback / link-local / reserved addresses
 *
 * @param urlString - user-supplied URL
 * @param dependencies - optional DNS lookup override
 */
export async function assertSafeUrl(
  urlString: string,
  dependencies: Pick<SafeHttpDependencies, 'lookup'> = {}
): Promise<ValidatedFetchTarget> {
  const url = parseHttpsUrl(urlString);
  const hostname = normalizeHostname(url.hostname);
  const lookup: DnsLookupFn = dependencies.lookup ?? ((host, options) => {
    return dnsPromises.lookup(host, options);
  });

  let addresses: dns.LookupAddress[];

  try {
    addresses = await lookup(hostname, {
      all: true,
      verbatim: true,
    });
  } catch {
    throw new UnsafeUrlError('Failed to resolve hostname');
  }

  if (addresses.length === 0) {
    throw new UnsafeUrlError('Failed to resolve hostname');
  }

  for (const record of addresses) {
    if (isBlockedIpAddress(record.address)) {
      throw new UnsafeUrlError('URL resolves to a blocked IP address');
    }
  }

  const selected = addresses[0];

  return {
    url,
    address: selected.address,
    family: selected.family === 6 ? 6 : 4,
  };
}

/**
 * Create an HTTPS agent that always connects to the already-validated IP
 *
 * @param target - validated fetch target
 */
function createPinnedAgent(target: ValidatedFetchTarget): https.Agent {
  /**
   * @param _hostname - ignored; connection is pinned to the validated address
   * @param options - Node DNS lookup options
   * @param callback - Node DNS lookup callback
   */
  function pinnedLookup(
    _hostname: string,
    options: dns.LookupOneOptions | dns.LookupAllOptions,
    callback: (...callbackArgs: unknown[]) => void
  ): void {
    if (options.all) {
      callback(null, [ {
        address: target.address,
        family: target.family,
      } ]);

      return;
    }

    callback(null, target.address, target.family);
  }

  return new https.Agent({
    lookup: pinnedLookup as LookupFunction,
  });
}

/**
 * Resolve a redirect Location against the current URL
 *
 * @param currentUrl - URL that returned the redirect
 * @param locationHeader - Location header value
 */
function resolveRedirectUrl(currentUrl: URL, locationHeader: string | null): string {
  if (!locationHeader) {
    throw new UnsafeUrlError('Redirect response is missing Location header');
  }

  try {
    return new URL(locationHeader, currentUrl).href;
  } catch {
    throw new UnsafeUrlError('Redirect Location is not a valid URL');
  }
}

/**
 * Fetch a remote HTTPS URL after SSRF checks, pinning DNS and re-validating redirects
 *
 * @param urlString - user-supplied URL
 * @param init - optional fetch options (redirect is always manual)
 * @param dependencies - optional fetch/DNS overrides for tests
 */
export async function safeFetch(
  urlString: string,
  init: RequestInit = {},
  dependencies: SafeHttpDependencies = {}
): Promise<Response> {
  let currentUrl = urlString;
  const fetchFn = dependencies.fetchFn ?? fetch;

  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
    const target = await assertSafeUrl(currentUrl, dependencies);
    const response = await fetchFn(target.url.href, {
      ...init,
      redirect: 'manual',
      agent: createPinnedAgent(target),
    });

    if (!isRedirect(response.status)) {
      return response;
    }

    try {
      await response.arrayBuffer();
    } catch {
      /* ignore body read errors on redirects */
    }

    if (redirectCount === MAX_REDIRECTS) {
      throw new UnsafeUrlError('Too many redirects');
    }

    currentUrl = resolveRedirectUrl(target.url, response.headers.get('location'));
  }

  throw new UnsafeUrlError('Too many redirects');
}

export default {
  UnsafeUrlError,
  isBlockedIpAddress,
  parseHttpsUrl,
  assertSafeUrl,
  safeFetch,
};
