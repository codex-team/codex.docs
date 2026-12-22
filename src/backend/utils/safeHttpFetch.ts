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
 * Convert an IPv4 address string to a 32-bit unsigned integer
 *
 * @param ip - IPv4 address
 */
function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);

  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

/**
 * Returns true when an IPv4 address is private, loopback, link-local, or reserved
 *
 * @param ip - IPv4 address
 */
function isBlockedIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip);

  return (
    value <= ipv4ToInt('0.255.255.255') ||
    (value >= ipv4ToInt('10.0.0.0') && value <= ipv4ToInt('10.255.255.255')) ||
    (value >= ipv4ToInt('100.64.0.0') && value <= ipv4ToInt('100.127.255.255')) ||
    (value >= ipv4ToInt('127.0.0.0') && value <= ipv4ToInt('127.255.255.255')) ||
    (value >= ipv4ToInt('169.254.0.0') && value <= ipv4ToInt('169.254.255.255')) ||
    (value >= ipv4ToInt('172.16.0.0') && value <= ipv4ToInt('172.31.255.255')) ||
    (value >= ipv4ToInt('192.0.0.0') && value <= ipv4ToInt('192.0.0.255')) ||
    (value >= ipv4ToInt('192.0.2.0') && value <= ipv4ToInt('192.0.2.255')) ||
    (value >= ipv4ToInt('192.168.0.0') && value <= ipv4ToInt('192.168.255.255')) ||
    (value >= ipv4ToInt('198.18.0.0') && value <= ipv4ToInt('198.19.255.255')) ||
    (value >= ipv4ToInt('198.51.100.0') && value <= ipv4ToInt('198.51.100.255')) ||
    (value >= ipv4ToInt('203.0.113.0') && value <= ipv4ToInt('203.0.113.255')) ||
    value >= ipv4ToInt('224.0.0.0')
  );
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
 * Returns true when an IPv6 address is private, loopback, link-local, mapped-private, or reserved
 *
 * @param ip - IPv6 address
 */
function isBlockedIpv6(ip: string): boolean {
  const normalized = normalizeHostname(ip).toLowerCase();
  const dottedSuffix = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(normalized);

  if (dottedSuffix && net.isIPv4(dottedSuffix[1])) {
    return isBlockedIpv4(dottedSuffix[1]);
  }

  const hextets = expandIpv6(normalized);
  const mappedIpv4 = [
    (hextets[6] >> 8) & 0xff,
    hextets[6] & 0xff,
    (hextets[7] >> 8) & 0xff,
    hextets[7] & 0xff,
  ].join('.');

  /**
   * IPv4-mapped (::ffff:0:0/96) and NAT64 (64:ff9b::/96)
   */
  const isMapped = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 &&
    hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0xffff;
  const isNat64 = hextets[0] === 0x64 && hextets[1] === 0xff9b &&
    hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0;

  if (isMapped || isNat64) {
    return isBlockedIpv4(mappedIpv4);
  }

  return (
    hextets.every((part) => part === 0) ||
    (hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 &&
      hextets[4] === 0 && hextets[5] === 0 && hextets[6] === 0 && hextets[7] === 1) ||
    (hextets[0] & 0xfe00) === 0xfc00 ||
    (hextets[0] & 0xffc0) === 0xfe80 ||
    (hextets[0] & 0xff00) === 0xff00 ||
    (hextets[0] === 0x2001 && hextets[1] === 0xdb8)
  );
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
