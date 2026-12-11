'use strict';

// The resident bot's Anthropic API key, kept in this module and nowhere else.
//
// takeApiKey() runs once at startup, right after the .env files load. A key
// in ANTHROPIC_API_KEY (from a .env file or the server's environment) moves
// here and leaves process.env: the programs Haven starts (tunnels, media
// tools, the voice relay's npm) copy the server's environment, and none of
// them needs it. A key set in the environment the server was started with
// stays readable to the user's other programs (ps eww) for as long as the
// server runs, so a .env file or the Keychain is the better place for it.
//
// With no such key, on macOS, and only when the data folder holds a resident
// bot profile (so a test server never asks), the key is read from the login
// Keychain item "haven-anthropic-api-key" through the security tool. It comes
// back over a pipe, never through an environment or arguments, and a server
// that restarts itself after an update reads it again.
//
// The admin page asks hasApiKey(); only the Claude client asks apiKey().

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { profileDir } = require('./profile');

const KEYCHAIN_ITEM = 'haven-anthropic-api-key';
let key = null;

// The Keychain item's password, or null when there is none or the Keychain
// is locked. The tool gets no environment, so nothing of the server's leaks
// into it.
function readKeychain() {
  try {
    const out = execFileSync('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_ITEM, '-w'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: {},
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

// Takes the key from env, or the Keychain as above. Returns whether a key is
// now held.
function takeApiKey({ env = process.env, dataDir = null, platform = process.platform, keychain = readKeychain } = {}) {
  const value = typeof env.ANTHROPIC_API_KEY === 'string' ? env.ANTHROPIC_API_KEY.trim() : '';
  delete env.ANTHROPIC_API_KEY;
  if (value) key = value;
  else if (key === null && platform === 'darwin' && dataDir && fs.existsSync(path.join(profileDir(dataDir), 'profile.json'))) {
    key = keychain();
  }
  return key !== null;
}

function apiKey() {
  return key;
}

function hasApiKey() {
  return key !== null;
}

module.exports = { KEYCHAIN_ITEM, takeApiKey, apiKey, hasApiKey };
