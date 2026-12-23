import { expect } from 'chai';
import Page from '../../backend/models/page.js';

describe('Page model: reserved uris', () => {
  const pages: Page[] = [];

  const createPage = async (title: string): Promise<Page> => {
    const page = new Page({
      body: {
        blocks: [ {
          type: 'header',
          data: { text: title },
        } ],
      },
    });

    pages.push(page);

    return page.save();
  };

  const updateUri = async (page: Page, uri: string): Promise<Page> => {
    page.data = { ...page.data, uri };

    return page.save();
  };

  afterEach(async () => {
    for (const page of pages.splice(0)) {
      await page.destroy();
    }
  });

  ['API', 'Auth', 'Dist', 'Favicon', 'Uploads'].forEach((title) => {
    it(`Adds a suffix to the uri of a page titled "${title}"`, async () => {
      const page = await createPage(title);

      expect(page.uri).to.equal(`${title.toLowerCase()}-1`);
    });
  });

  it('Gives different uris to pages with the same reserved title', async () => {
    const uris = [(await createPage('Auth')).uri, (await createPage('Auth')).uri];

    expect(uris).to.deep.equal(['auth-1', 'auth-2']);
  });

  it('Adds a suffix to a reserved uri set on update, ignoring case', async () => {
    const page = await createPage('Login');

    expect((await updateUri(page, 'auth')).uri).to.equal('auth-1');
    expect((await updateUri(page, 'auth-1')).uri).to.equal('auth-1');
    expect((await updateUri(page, 'Auth')).uri).to.equal('Auth-1');
  });

  it('Does not change uris which are not reserved', async () => {
    expect((await createPage('Authentication')).uri).to.equal('authentication');
    expect((await createPage('API reference')).uri).to.equal('api-reference');
    expect((await createPage('API reference')).uri).to.equal('api-reference-1');
    expect((await updateUri(await createPage('Untitled'), '')).uri).to.equal('');
  });
});
