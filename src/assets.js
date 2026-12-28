'use strict';
// Versioned URLs for the site's own stylesheets and scripts: /public/js/store.js?v=<content hash>.
// The hash changes whenever the file does, so browsers can keep a copy for a year and still pick
// up every update straight away (the page asks for a new URL).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', 'public');
const versions = new Map();

function asset(url) {
  if (!versions.has(url)) {
    let v = '';
    try {
      const file = path.join(PUBLIC, url.replace(/^\/public\//, ''));
      if (file.startsWith(PUBLIC + path.sep)) v = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
    } catch {
      v = ''; // file not shipped with this build: fall back to the plain URL
    }
    versions.set(url, v);
  }
  const v = versions.get(url);
  return v ? `${url}?v=${v}` : url;
}

module.exports = { asset };
