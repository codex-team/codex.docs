import chai from 'chai';
import {
  UnsafeUrlError,
  assertSafeUrl,
  isBlockedIpAddress,
  parseHttpUrl,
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
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.5.5',
      '192.168.1.1',
      '192.0.2.1',
      '198.51.100.1',
      '203.0.113.10',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '64:ff9b::7f00:1',
    ];

    const allowed = [
      '8.8.8.8',
      '1.1.1.1',
      '93.184.216.34',
      '2001:4860:4860::8888',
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

  describe('parseHttpUrl', () => {
    it('accepts http and https URLs', () => {
      expect(parseHttpUrl('https://example.com/image.png').protocol).to.equal('https:');
      expect(parseHttpUrl('http://example.com/image.png').protocol).to.equal('http:');
    });

    it('rejects non-http schemes', () => {
      expect(() => {
        parseHttpUrl('file:///etc/passwd');
      }).to.throw(UnsafeUrlError);

      expect(() => {
        parseHttpUrl('ftp://example.com/file');
      }).to.throw(UnsafeUrlError);

      expect(() => {
        parseHttpUrl('gopher://example.com/');
      }).to.throw(UnsafeUrlError);
    });

    it('rejects URLs with credentials', () => {
      expect(() => {
        parseHttpUrl('https://user:pass@example.com/file');
      }).to.throw(UnsafeUrlError);

      expect(() => {
        parseHttpUrl('http://evil.com@127.0.0.1/');
      }).to.throw(UnsafeUrlError);
    });
  });

  describe('assertSafeUrl', () => {
    it('rejects loopback and metadata literal addresses', async () => {
      await expectUnsafeUrl(assertSafeUrl('http://127.0.0.1/latest'));
      await expectUnsafeUrl(assertSafeUrl('http://169.254.169.254/latest/meta-data/'));
      await expectUnsafeUrl(assertSafeUrl('http://[::1]/'));
      await expectUnsafeUrl(assertSafeUrl('http://[::ffff:169.254.169.254]/'));
    });

    it('rejects hostnames that resolve to blocked addresses', async () => {
      await expectUnsafeUrl(assertSafeUrl('http://localhost/internal', {
        lookup: async () => {
          return [
            {
              address: '127.0.0.1',
              family: 4,
            },
          ];
        },
      }));
    });

    it('rejects when any resolved address is blocked', async () => {
      await expectUnsafeUrl(assertSafeUrl('http://dual.example/', {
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
          return [
            {
              address: '93.184.216.34',
              family: 4,
            },
          ];
        },
      });

      expect(target.address).to.equal('93.184.216.34');
      expect(target.url.hostname).to.equal('example.com');
    });
  });

  describe('safeFetch', () => {
    it('returns the response body for a safe non-redirect response', async () => {
      let calledWithAgent = false;

      const fetchFn: FetchFn = async (_url, init) => {
        calledWithAgent = Boolean(init && 'agent' in init && init.agent);

        return {
          status: 200,
          headers: {
            get: () => {
              return 'text/plain';
            },
          },
          text: async () => {
            return 'hello';
          },
          arrayBuffer: async () => {
            return Buffer.from('hello');
          },
        } as never;
      };

      const response = await safeFetch('https://images.example/file.png', {}, {
        lookup: async () => {
          return [
            {
              address: '93.184.216.34',
              family: 4,
            },
          ];
        },
        fetchFn,
      });

      expect(await response.text()).to.equal('hello');
      expect(calledWithAgent).to.equal(true);
    });

    it('rejects redirects to metadata addresses after a public first hop', async () => {
      let fetchCalls = 0;

      const fetchFn: FetchFn = async () => {
        fetchCalls += 1;

        return {
          status: 302,
          headers: {
            get: (name: string) => {
              if (name.toLowerCase() === 'location') {
                return 'http://169.254.169.254/latest/meta-data/';
              }

              return null;
            },
          },
          arrayBuffer: async () => {
            return new ArrayBuffer(0);
          },
        } as never;
      };

      await expectUnsafeUrl(safeFetch('https://images.example/file.png', {}, {
        lookup: async () => {
          return [
            {
              address: '93.184.216.34',
              family: 4,
            },
          ];
        },
        fetchFn,
      }));

      expect(fetchCalls).to.equal(1);
    });

    it('rejects redirects to loopback addresses', async () => {
      const fetchFn: FetchFn = async () => {
        return {
          status: 301,
          headers: {
            get: (name: string) => {
              if (name.toLowerCase() === 'location') {
                return 'http://127.0.0.1/admin';
              }

              return null;
            },
          },
          arrayBuffer: async () => {
            return new ArrayBuffer(0);
          },
        } as never;
      };

      await expectUnsafeUrl(safeFetch('https://cdn.example/asset.png', {}, {
        lookup: async () => {
          return [
            {
              address: '1.1.1.1',
              family: 4,
            },
          ];
        },
        fetchFn,
      }));
    });

    it('rejects non-http redirect targets', async () => {
      const fetchFn: FetchFn = async () => {
        return {
          status: 302,
          headers: {
            get: (name: string) => {
              if (name.toLowerCase() === 'location') {
                return 'file:///etc/passwd';
              }

              return null;
            },
          },
          arrayBuffer: async () => {
            return new ArrayBuffer(0);
          },
        } as never;
      };

      await expectUnsafeUrl(safeFetch('https://cdn.example/asset.png', {}, {
        lookup: async () => {
          return [
            {
              address: '1.1.1.1',
              family: 4,
            },
          ];
        },
        fetchFn,
      }));
    });

    it('rejects literal private URLs before calling fetch', async () => {
      let fetchCalled = false;

      await expectUnsafeUrl(safeFetch('http://169.254.169.254/latest/meta-data/', {}, {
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
