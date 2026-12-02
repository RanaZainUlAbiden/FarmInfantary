// The password lock on an owner backup file (runs the same code the browser uses). Made-up data only.
import assert from 'node:assert/strict';
import { encryptBackup, decryptBackup } from '../../src/app/shared/utils/backup-crypto.ts';
const plain = JSON.stringify({ rows: Array.from({ length: 20000 }, (_, i) => ({ i, name: 'Customer ' + i, note: 'ڈیٹا' })) });
const file = await encryptBackup(plain, 'a long enough password');
assert.ok(file.length < plain.length / 3, 'compressed');
assert.equal(await decryptBackup(file, 'a long enough password'), plain);
await assert.rejects(decryptBackup(file, 'a different password!'), /Wrong password/);
const tampered = JSON.parse(file); tampered.data = tampered.data.slice(0, -8) + 'AAAAAAAA';
await assert.rejects(decryptBackup(JSON.stringify(tampered), 'a long enough password'), /Wrong password|damaged/);
const header = JSON.parse(file); header.rounds = 100001;
await assert.rejects(decryptBackup(JSON.stringify(header), 'a long enough password'), /Wrong password/);
await assert.rejects(decryptBackup('{"format":"x"}', 'a long enough password'), /not a FarmInfantary/);
await assert.rejects(encryptBackup('x', 'short'), /at least 10/);
console.log('ALL CHECKS PASSED — 7 backup file lock checks');
