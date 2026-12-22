import dns from 'dns';
import dnsPromises from 'dns/promises';
import http from 'http';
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
 * Convert an IPv4 address string to a 32-bit unsigned integer
 *
 * @param ip - IPv4 address
 */
function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map((part) => Number(part));

  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

/**
 * Expand an IPv6 address to eight 16-bit hextets
 *
 * @param ip - IPv6 address
 */
function expandIpv6(ip: string): number[] {
  const halves = ip.split('::');

  if (halves.length > 2) {
    throw new UnsafeUrlError('Invalid IPv6 address');
  }

  const parseHalf = (half: string): number[] => {
    if (half === '') {
      return [];
    }

    return half.split(':').map((hextet) => {
      const value = parseInt(hextet, 16);

      if (Number.isNaN(value) || value < 0 || value > 0xffff) {
        throw new UnsafeUrlError('Invalid IPv6 address');
      }

      return value;
    });
  };

  const head = parseHalf(halves[0]);
  const tail = halves.length === 2 ? parseHalf(halves[1]) : [];
  const missing = 8 - (head.length + tail.length);

  if (missing < 0 || (halves.length === 1 && missing !== 0)) {
    throw new UnsafeUrlError('Invalid IPv6 address');
  }

  return [...head, ...Array(missing).fill(0), ...tail];
}

/**
 * Check whether an IPv4 address belongs to a blocked range
 *
 * @param ip - IPv4 address
 */
function isBlockedIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip);

  const ranges: Array<[number, number]> = [
    [ipv4ToInt('0.0.0.0'), ipv4ToInt('0.255.255.255')],
    [ipv4ToInt('10.0.0.0'), ipv4ToInt('10.255.255.255')],
    [ipv4ToInt('100.64.0.0'), ipv4ToInt('100.127.255.255')],
    [ipv4ToInt('127.0.0.0'), ipv4ToInt('127.255.255.255')],
    [ipv4ToInt('169.254.0.0'), ipv4ToInt('169.254.255.255')],
    [ipv4ToInt('172.16.0.0'), ipv4ToInt('172.31.255.255')],
    [ipv4ToInt('192.0.0.0'), ipv4ToInt('192.0.0.255')],
    [ipv4ToInt('192.0.2.0'), ipv4ToInt('192.0.2.255')],
    [ipv4ToInt('192.168.0.0'), ipv4ToInt('192.168.255.255')],
    [ipv4ToInt('198.18.0.0'), ipv4ToInt('198.19.255.255')],
    [ipv4ToInt('198.51.100.0'), ipv4ToInt('198.51.100.255')],
    [ipv4ToInt('203.0.113.0'), ipv4ToInt('203.0.113.255')],
    [ipv4ToInt('224.0.0.0'), ipv4ToInt('239.255.255.255')],
    [ipv4ToInt('240.0.0.0'), ipv4ToInt('255.255.255.255')],
  ];

  return ranges.some(([start, end]) => {
    return value >= start && value <= end;
  });
}

/**
 * Extract an IPv4 address embedded in the last 32 bits of an IPv6 address
 *
 * @param hextets - expanded IPv6 hextets
 */
function embeddedIpv4FromHextets(hextets: number[]): string {
  return [
    (hextets[6] >> 8) & 0xff,
    hextets[6] & 0xff,
    (hextets[7] >> 8) & 0xff,
    hextets[7] & 0xff,
  ].join('.');
}

/**
 * Extract a dotted-quad IPv4 suffix from IPv4-mapped / NAT64 textual forms
 *
 * @param ip - IPv6 address that may end with a dotted IPv4
 */
function extractDottedIpv4Suffix(ip: string): string | null {
  const match = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);

  if (!match) {
    return null;
  }

  if (!net.isIPv4(match[1])) {
    return null;
  }

  return match[1];
}

/**
 * Check whether an IPv6 address belongs to a blocked range
 *
 * @param ip - IPv6 address
 */
function isBlockedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  const dottedSuffix = extractDottedIpv4Suffix(lower);

  /**
   * Handle textual forms like ::ffff:127.0.0.1 before expanding hextets
   */
  if (dottedSuffix !== null) {
    if (lower.startsWith('::ffff:') || lower.startsWith('0:0:0:0:0:ffff:') || lower.startsWith('64:ff9b::')) {
      return isBlockedIpv4(dottedSuffix);
    }
  }

  const hextets = expandIpv6(lower);

  /**
   * IPv4-mapped IPv6 addresses (::ffff:0:0/96)
   */
  if (hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 &&
      hextets[4] === 0 && hextets[5] === 0xffff) {
    return isBlockedIpv4(embeddedIpv4FromHextets(hextets));
  }

  /**
   * NAT64 well-known prefix (64:ff9b::/96)
   */
  if (hextets[0] === 0x64 && hextets[1] === 0xff9b &&
      hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0) {
    return isBlockedIpv4(embeddedIpv4FromHextets(hextets));
  }

  if (hextets.every((part) => part === 0)) {
    return true;
  }

  if (hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 &&
      hextets[4] === 0 && hextets[5] === 0 && hextets[6] === 0 && hextets[7] === 1) {
    return true;
  }

  if ((hextets[0] & 0xfe00) === 0xfc00) {
    return true;
  }

  if ((hextets[0] & 0xffc0) === 0xfe80) {
    return true;
  }

  if ((hextets[0] & 0xff00) === 0xff00) {
    return true;
  }

  if (hextets[0] === 0x2001 && hextets[1] === 0x0db8) {
    return true;
  }

  return false;
}

/**
 * Returns true when the IP must not be contacted by server-side fetch
 *
 * @param ip - IPv4 or IPv6 address
 */
export function isBlockedIpAddress(ip: string): boolean {
  const normalized = normalizeHostname(ip.trim().toLowerCase());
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
 * Parse a candidate URL and ensure the scheme is http(s) without credentials
 *
 * @param urlString - user-supplied URL
 */
export function parseHttpUrl(urlString: string): URL {
  let url: URL;

  try {
    url = new URL(urlString);
  } catch {
    throw new UnsafeUrlError('Invalid URL');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UnsafeUrlError('Only http and https URLs are allowed');
  }

  if (url.username !== '' || url.password !== '') {
    throw new UnsafeUrlError('URLs with credentials are not allowed');
  }

  if (!url.hostname) {
    throw new UnsafeUrlError('URL hostname is required');
  }

  return url;
}

/**
 * Resolve a hostname and reject private, loopback, link-local, and other reserved addresses
 *
 * @param urlString - user-supplied URL
 * @param dependencies - optional DNS lookup override
 */
export async function assertSafeUrl(
  urlString: string,
  dependencies: Pick<SafeHttpDependencies, 'lookup'> = {}
): Promise<ValidatedFetchTarget> {
  const url = parseHttpUrl(urlString);
  const hostname = normalizeHostname(url.hostname);
  const ipVersion = net.isIP(hostname);
  const lookup: DnsLookupFn = dependencies.lookup ?? (async (host, options) => {
    return dnsPromises.lookup(host, options);
  });

  if (ipVersion === 4 || ipVersion === 6) {
    if (isBlockedIpAddress(hostname)) {
      throw new UnsafeUrlError('URL resolves to a blocked IP address');
    }

    return {
      url,
      address: hostname,
      family: ipVersion,
    };
  }

  let addresses: dns.LookupAddress[];

  try {
    addresses = await lookup(hostname, { all: true,
      verbatim: true });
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
 * Build a custom DNS lookup that always returns the already-validated address
 *
 * @param target - validated fetch target whose IP must be used
 */
function createPinnedLookup(target: ValidatedFetchTarget): LookupFunction {
  /**
   * Node 17+ auto-selects addresses with options.all=true and expects an address list.
   * Older runtimes call lookup with a single-address callback signature.
   *
   * @param hostname - hostname requested by the HTTP agent
   * @param options - Node DNS lookup options
   * @param callback - Node DNS lookup callback
   */
  function pinnedLookup(
    hostname: string,
    options: dns.LookupOneOptions | dns.LookupAllOptions,
    callback: (...callbackArgs: unknown[]) => void
  ): void {
    void hostname;

    if (options && options.all) {
      callback(null, [
        {
          address: target.address,
          family: target.family,
        },
      ]);

      return;
    }

    callback(null, target.address, target.family);
  }

  return pinnedLookup as LookupFunction;
}

/**
 * Create an HTTP(S) agent that always connects to a previously validated IP
 *
 * @param target - validated fetch target
 */
function createPinnedAgent(target: ValidatedFetchTarget): http.Agent | https.Agent {
  const lookup = createPinnedLookup(target);

  if (target.url.protocol === 'https:') {
    return new https.Agent({
      lookup,
    });
  }

  return new http.Agent({
    lookup,
  });
}

/**
 * Follow a single redirect Location against the current URL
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
 * Fetch a remote URL after SSRF checks, pinning DNS and re-validating redirects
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
    const agent = createPinnedAgent(target);
    const response = await fetchFn(target.url.href, {
      ...init,
      redirect: 'manual',
      agent,
    });

    if (!isRedirect(response.status)) {
      return response;
    }

    /**
     * Drain the redirect body so sockets can be reused cleanly
     */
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
  parseHttpUrl,
  assertSafeUrl,
  safeFetch,
};
