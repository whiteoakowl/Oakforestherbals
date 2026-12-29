'use strict';
// Daily backup and monthly practice restore (src/backups.js). Scheduled every 10 minutes in
// netlify.toml: each run works for up to ~20 seconds and the next one carries on; once the day's
// backup is finished and checked, runs return straight away.
const { ready } = require('../../src/db');
const settings = require('../../src/settings');
const backups = require('../../src/backups');

exports.handler = async () => {
  await ready;
  await settings.refresh();
  const result = await backups.tick();
  return { statusCode: 200, body: JSON.stringify(result) };
};
