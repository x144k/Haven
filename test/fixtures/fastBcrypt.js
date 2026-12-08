'use strict';

// Loaded into the test server with --require: every bcrypt salt is made at
// the lowest cost, 4, instead of the server's 12, so hashing a test
// account's password does 1/256 of the work. bcryptjs's hash and hashSync
// both get their salt from genSaltSync, and compare reads the cost back
// from the hash, so logins still work.

const bcrypt = require('bcryptjs');

const genSaltSync = bcrypt.genSaltSync;
bcrypt.genSaltSync = () => genSaltSync(4);
