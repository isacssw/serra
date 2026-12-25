/**
 * Import for its side effect: `fsync` does nothing in this test file's process. On macOS Node flushes the whole drive
 * for each one (about 4 ms, two per atomic write), so test files writing at once queue behind each other for minutes.
 * No test can see whether a flush happened; the temp file and the rename of an atomic write still run for real.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

fs.fsyncSync = () => {};
syncBuiltinESMExports();
