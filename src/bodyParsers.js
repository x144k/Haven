'use strict';

// JSON and form body parsing for every HTTP route.
//
// body-parser reads a request body once: the first JSON or form parser to
// run marks the request as parsed (req._body), and every later one lets it
// through untouched. server.js installs these parsers before any route, so a
// route's own express.json({ limit }) is skipped and the global limit is the
// one that applies. A route that takes a bigger body than the global limit is
// listed below, so its parser runs before the global one. Where the route
// also sets a limit of its own, keep the two the same.
const express = require('express');

const GLOBAL_LIMIT = '16kb';

// [method, path, limit] for the routes that take more than GLOBAL_LIMIT.
const LARGE_JSON_ROUTES = [
  ['put', '/api/auth/user-servers', '96kb'],        // the saved server list, ~40kb at 100+ servers (#5347)
  ['post', '/api/import/discord/fetch', '1mb'],     // every picked channel and thread, with its topic and forum tags
  ['post', '/api/import/discord/execute', '1mb'],
  ['post', '/api/webhooks/:token', '64kb'],
  ['patch', '/api/webhooks/:token/messages/:messageId', '64kb'],
  ['post', '/api/automod/relay', '64kb'],
  ['post', '/api/user-sound-prefs', '128kb'],       // an entry for every sound once they are reordered
];

function installBodyParsers(app) {
  for (const [method, route, limit] of LARGE_JSON_ROUTES) app[method](route, express.json({ limit }));
  app.use(express.json({ limit: GLOBAL_LIMIT }));
  app.use(express.urlencoded({ extended: false, limit: GLOBAL_LIMIT }));
}

module.exports = { installBodyParsers, GLOBAL_LIMIT, LARGE_JSON_ROUTES };
