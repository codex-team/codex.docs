import chai from 'chai';
import {
  UnsafeUrlError,
  assertSafeUrl,
  isBlockedIpAddress,
  parseHttpsUrl,
  safeFetch,
  FetchFn,
} from '../../backend/utils/safeHttpFetch.js';

const { expect } = chai;

/**
 * Assert that a promise rejects with UnsafeUrlError
 *
 * @param promise - promise expected to reject
 */
async function expectUnsafeUrl(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
    expect.fail('Expected UnsafeUrlError to be thrown');
  } catch (error) {
    expect(error).to.be.instanceOf(UnsafeUrlError);
  }
}

describe('safeHttpFetch utilities', () => {
  describe('isBlockedIpAddress', () => {
    const blocked = [
      '127.0.0.1',
      '10.0.0.1',
      '169.254.169.254',
      '172.16.5.5',
      '192.168.1.1',
      '192.88.99.1',
      '::',
      '::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'ff02::1',
      '100::1',
      '64:ff9b::7f00:1',
      '::ffff:127.0.0.1',
      '::ffff:8.8.8.8',
      '2001::1',
      '2001:2::1',
      '2001:20::1',
      '2001:db8::1',
      '2002::1',
      '3fff::1',
      '5f00::1',
    ];

    const allowed = [
      '8.8.8.8',
      '1.1.1.1',
      '2001:4860:4860::8888',
      '2606:4700:4700::1111',
      '2a00:1450:4001::1',
    ];

    blocked.forEach((ip) => {
      it(`blocks ${ip}`, () => {
        expect(isBlockedIpAddress(ip)).to.equal(true);
      });
    });

    allowed.forEach((ip) => {
      it(`allows ${ip}`, () => {
        expect(isBlockedIpAddress(ip)).to.equal(false);
      });
    });
  });

  describe('parseHttpsUrl', () => {
    it('accepts https domain URLs', () => {
      expect(parseHttpsUrl('https://example.com/image.png').hostname).to.equal('example.com');
    });

    it('rejects non-https schemes', () => {
      expect(() => {
        parseHttpsUrl('http://example.com/file');
      }).to.throw(UnsafeUrlError);

      expect(() => {
        parseHttpsUrl('file:///etc/passwd');
      }).to.throw(UnsafeUrlError);
    });

    it('rejects IP-literal hostnames', () => {
      expect(() => {
        parseHttpsUrl('https://127.0.0.1/');
      }).to.throw(UnsafeUrlError);

      expect(() => {
        parseHttpsUrl('https://169.254.169.254/latest/meta-data/');
      }).to.throw(UnsafeUrlError);

      expect(() => {
        parseHttpsUrl('https://[::1]/');
      }).to.throw(UnsafeUrlError);
    });

    it('rejects URLs with credentials', () => {
      expect(() => {
        parseHttpsUrl('https://user:pass@example.com/file');
      }).to.throw(UnsafeUrlError);
    });
  });

  describe('assertSafeUrl', () => {
    it('rejects hostnames that resolve to blocked addresses', async () => {
      await expectUnsafeUrl(assertSafeUrl('https://localhost/internal', {
        lookup: async () => {
          return [ {
            address: '127.0.0.1',
            family: 4,
          } ];
        },
      }));
    });

    it('rejects when any resolved address is blocked', async () => {
      await expectUnsafeUrl(assertSafeUrl('https://dual.example/', {
        lookup: async () => {
          return [
            {
              address: '8.8.8.8',
              family: 4,
            },
            {
              address: '10.0.0.1',
              family: 4,
            },
          ];
        },
      }));
    });

    it('allows hostnames that resolve only to public addresses', async () => {
      const target = await assertSafeUrl('https://example.com/image.png', {
        lookup: async () => {
          return [ {
            address: '93.184.216.34',
            family: 4,
          } ];
        },
      });

      expect(target.address).to.equal('93.184.216.34');
      expect(target.url.hostname).to.equal('example.com');
    });
  });

  describe('safeFetch', () => {
    const publicLookup = async () => {
      return [ {
        address: '93.184.216.34',
        family: 4,
      } ];
    };

    it('returns the response for a safe non-redirect fetch', async () => {
      const fetchFn: FetchFn = async (_url, init) => {
        expect(Boolean(init && 'agent' in init && init.agent)).to.equal(true);

        return {
          status: 200,
          text: async () => {
            return 'hello';
          },
        } as never;
      };

      const response = await safeFetch('https://images.example/file.png', {}, {
        lookup: publicLookup,
        fetchFn,
      });

      expect(await response.text()).to.equal('hello');
    });

    it('rejects redirects to http, IP literals, and private hosts', async () => {
      const locations = [
        'http://example.com/next',
        'https://127.0.0.1/admin',
        'https://169.254.169.254/latest/meta-data/',
        'file:///etc/passwd',
      ];

      for (const location of locations) {
        const fetchFn: FetchFn = async () => {
          return {
            status: 302,
            headers: {
              get: (name: string) => {
                return name.toLowerCase() === 'location' ? location : null;
              },
            },
            arrayBuffer: async () => {
              return new ArrayBuffer(0);
            },
          } as never;
        };

        await expectUnsafeUrl(safeFetch('https://images.example/file.png', {}, {
          lookup: publicLookup,
          fetchFn,
        }));
      }
    });

    it('rejects unsafe URLs before calling fetch', async () => {
      let fetchCalled = false;

      await expectUnsafeUrl(safeFetch('http://example.com/', {}, {
        fetchFn: async () => {
          fetchCalled = true;

          return {
            status: 200,
          } as never;
        },
      }));

      await expectUnsafeUrl(safeFetch('https://127.0.0.1/', {}, {
        fetchFn: async () => {
          fetchCalled = true;

          return {
            status: 200,
          } as never;
        },
      }));

      expect(fetchCalled).to.equal(false);
    });
  });
});
