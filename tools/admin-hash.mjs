#!/usr/bin/env node
// Print a scrypt "salt:hash" for ADMIN_PASSWORD_HASH.
// Usage: node tools/admin-hash.mjs '123Keith#'
import { randomBytes, scryptSync } from 'node:crypto';
const password = process.argv[2];
if (!password) {
  console.error("usage: node tools/admin-hash.mjs '<password>'");
  process.exit(1);
}
const salt = randomBytes(16).toString('hex');
console.log(`${salt}:${scryptSync(password, salt, 32).toString('hex')}`);
