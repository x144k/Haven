'use strict';

// app.html with the running version stamped into its ?v= cache-busting query
// strings, so client files are never served stale after an update (above all
// in the desktop app). The page is built again only when the file changes,
// rather than reading about 490 KB and running a regex on every page load.
// Its ETag lets a browser that already holds this exact page get a 304.

const crypto = require('crypto');
const fs = require('fs');

function createAppPage(file, version) {
  let page = null;
  return function appPage() {
    const { mtimeMs, size } = fs.statSync(file);
    if (!page || page.mtimeMs !== mtimeMs || page.size !== size) {
      const html = fs.readFileSync(file, 'utf8').replace(/(\?v=)[^"']*/g, `$1${version}`);
      const body = Buffer.from(html, 'utf8');
      const hash = crypto.createHash('sha1').update(body).digest('base64').slice(0, 27);
      page = { mtimeMs, size, body, etag: `W/"${body.length.toString(16)}-${hash}"` };
    }
    return page;
  };
}

module.exports = { createAppPage };
