import express, { Request, Response } from 'express';
import ogs from 'open-graph-scraper';
import { safeFetch, UnsafeUrlError } from '../../utils/safeHttpFetch.js';

const router = express.Router();

interface ResponseData {
  success: number;
  meta?: {
    title: string | undefined;
    description: string | undefined;
    siteName: string | undefined;
    image: { url: string | undefined }
  }
}

/**
 * Accept file url to fetch
 */
router.get('/fetchUrl', async (req: Request, res: Response) => {
  const response: ResponseData = {
    success: 0,
  };

  if (!req.query.url || typeof req.query.url !== 'string') {
    res.status(400).json(response);

    return;
  }

  try {
    const fetchedPage = await safeFetch(req.query.url);
    const html = await fetchedPage.text();

    /**
     * open-graph-scraper typings require `url`, but the runtime accepts `html` alone
     */
    const scrapeResult = await ogs({ html } as Parameters<typeof ogs>[0]);
    const linkData = scrapeResult.result;

    if (!linkData.success) {
      res.status(400).json(response);

      return;
    }

    response.success = 1;
    response.meta = {
      title: linkData.ogTitle,
      description: linkData.ogDescription,
      siteName: linkData.ogSiteName,
      image: {
        url: undefined,
      },
    };

    const image = linkData.ogImage;

    if (image) {
      if (Array.isArray(image)) {
        response.meta.image = { url: image[0].url };
      } else {
        response.meta.image = { url: image.url };
      }
    }

    res.status(200).json(response);
  } catch (e) {
    if (e instanceof UnsafeUrlError) {
      res.status(400).json(response);

      return;
    }

    console.log(e);
    res.status(500).json(response);
  }
});

export default router;
