import chai from 'chai';
import chaiHTTP from 'chai-http';
import express from 'express';
import links from '../../backend/routes/api/links.js';

const {expect} = chai;
const app = express();

app.use('/api', links);
chai.use(chaiHTTP);

describe('Links REST: ', () => {
  it('Responds 400 when url is missing', async () => {
    const res = await chai.request(app).get('/api/fetchUrl');

    expect(res).to.have.status(400);
    expect(res.body).to.deep.equal({ success: 0 });
  });

  it('Responds 400 when url is not a single string', async () => {
    const res = await chai.request(app).get('/api/fetchUrl?url[]=https://example.com');

    expect(res).to.have.status(400);
    expect(res.body).to.deep.equal({ success: 0 });
  });

  it('Responds 400 for http URLs', async () => {
    const res = await chai.request(app).get('/api/fetchUrl?url=http://example.com/');

    expect(res).to.have.status(400);
    expect(res.body).to.deep.equal({ success: 0 });
  });

  it('Responds 400 for IP-literal SSRF targets', async () => {
    const res = await chai.request(app).get('/api/fetchUrl?url=https://127.0.0.1/');

    expect(res).to.have.status(400);
    expect(res.body).to.deep.equal({ success: 0 });
  });

  it('Responds 400 for cloud metadata IP targets', async () => {
    const res = await chai.request(app).get('/api/fetchUrl?url=https://169.254.169.254/latest/meta-data/');

    expect(res).to.have.status(400);
    expect(res.body).to.deep.equal({ success: 0 });
  });

  it('Responds 400 for non-https schemes', async () => {
    const res = await chai.request(app).get('/api/fetchUrl?url=file:///etc/passwd');

    expect(res).to.have.status(400);
    expect(res.body).to.deep.equal({ success: 0 });
  });
});
