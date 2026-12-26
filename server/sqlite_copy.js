'use strict';
// Child process of the daily (copyDatabase in backup.js): copy one SQLite database
// with SQLite's backup API, every page in ONE step — one read transaction, so a
// consistent snapshot even while its program writes (WAL mode does not block it) —
// then read the copy back. A child, so copying a large database never blocks the
// dashboard's server. better-sqlite3's own SQLite is used on purpose: Apple's
// (macOS's sqlite3 and /usr/bin/python3, 3.54) refuses a read-only WAL database.
//
//   node sqlite_copy.js <source> <target>   prints "<source tables> <copy tables>"
//   exit 0: copied, the table counts agree · 3: they differ · 1: anything else
const fs = require('fs');
const Database = require('better-sqlite3');

const [src, dst] = process.argv.slice(2);
const TABLES = "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'";

(async () => {
  const source = new Database(src, { readonly: true, fileMustExist: true });
  await source.backup(dst, { progress: () => 0x7fffffff });   // all remaining pages at once
  const a = source.prepare(TABLES).get().n;
  source.close();
  const copy = new Database(dst, { readonly: true, fileMustExist: true });
  const b = copy.prepare(TABLES).get().n;
  copy.close();
  // Reading the copy made its (empty) -wal and -shm; they are not part of it.
  for (const extra of ['-wal', '-shm']) { try { fs.unlinkSync(dst + extra); } catch {} }
  console.log(a, b);
  process.exit(a === b && b > 0 ? 0 : 3);
})().catch((e) => { console.error(String((e && e.message) || e)); process.exit(1); });
