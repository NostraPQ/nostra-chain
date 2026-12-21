// A home folder of its own for the tests that run the wallet: it keeps its list of checked wallet files in the user's home folder
// (wallet-file.js), and tests leave nothing in a real one. Import it before anything runs.
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export const HOME = mkdtempSync(join(import.meta.dirname, '.tmp-home-'));
process.env.HOME = process.env.USERPROFILE = HOME; // Windows reads the second one
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }));
