'use strict';

// The app page's scripts and styles at URLs tied to the files they name.
// /app links public/js and public/css under /v/<id>/, where the id is a hash
// of the path, size and mtime of every file in those two folders (size and
// mtime are what express.static's ETags are made of). Any edit, pull or
// update gives a new id and so new URLs, which lets the browser keep these
// files for good instead of asking about each of them (over 180) on every
// load.
//
// app.js imports its modules by relative path, so they load under the same
// prefix. style.css names its parts by absolute /css/ URLs, so it is served
// with those rewritten to the prefix. A page holding an id that is no longer
// current still gets every file, revalidated as before.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');

const FOLDERS = ['js', 'css'];

function createAppAssets(publicDir) {
  let currentId = null;
  const forever = express.static(publicDir, { dotfiles: 'deny', maxAge: '1y', immutable: true });
  const revalidate = express.static(publicDir, { dotfiles: 'deny', maxAge: 0 });

  // About 1 ms for some 190 files, run once per app page.
  function refresh() {
    const hash = crypto.createHash('sha1');
    for (const folder of FOLDERS) {
      const dir = path.join(publicDir, folder);
      for (const rel of fs.readdirSync(dir, { recursive: true }).sort()) {
        const stat = fs.statSync(path.join(dir, rel));
        if (stat.isFile()) hash.update(`${folder}/${rel}\0${stat.size}\0${stat.mtimeMs}\n`);
      }
    }
    currentId = hash.digest('hex').slice(0, 12);
    return currentId;
  }

  function stampPage(html) {
    let id;
    try {
      id = refresh();
    } catch {
      // A file went missing mid-walk (an update replacing files, a dangling
      // link). Send the page unprefixed, so every file revalidates as before.
      currentId = null;
      return html;
    }
    return html.replace(/(src|href)="\/(js|css)\//g, `$1="/v/${id}/$2/`);
  }

  // Mounted at /v/:id.
  function serve(req, res, next) {
    if (!/^\/(js|css)\//.test(req.path)) return next();
    if (req.params.id !== currentId) return revalidate(req, res, next);
    if (req.path === '/css/style.css') {
      const css = fs.readFileSync(path.join(publicDir, 'css', 'style.css'), 'utf8');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.type('css').send(css.replace(/url\((['"]?)\/css\//g, `url($1/v/${currentId}/css/`));
    }
    return forever(req, res, next);
  }

  return { stampPage, serve };
}

module.exports = { createAppAssets };
