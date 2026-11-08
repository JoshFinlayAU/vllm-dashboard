import { text } from 'node:stream/consumers';
import { hashPassword, passwordProblem } from './api/password.js';

// Reads from stdin so that the password stays out of shell history and process listings.
const password = (await text(process.stdin)).replace(/\r?\n$/, '');
if (!password) {
  console.error('Pipe the password in on stdin.');
  process.exit(1);
}
const problem = passwordProblem(password);
if (problem) {
  console.error(problem);
  process.exit(1);
}
console.log(await hashPassword(password));
