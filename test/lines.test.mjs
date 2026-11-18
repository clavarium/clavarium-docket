/* 18-11: events and acks read whole every 5 s by the server: read once, then only what was added. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, appendFileSync, writeFileSync, renameSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lines } from '../server/docket.mjs';

test('lines: read once, then only what was added; replaced, read again; never a link', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-lines-')); const f = join(dir, 'events.jsonl');
    assert.deepEqual(lines(f), []);
    appendFileSync(f, '{"n":1}\n{"n":2}\n');
    assert.deepEqual(lines(f).map((x) => x.n), [1, 2]);
    appendFileSync(f, 'junk\n{"n":3}\n{"n":4');
    assert.deepEqual(lines(f).map((x) => x.n), [1, 2, 3]);
    appendFileSync(f, '}\n');
    assert.deepEqual(lines(f).map((x) => x.n), [1, 2, 3, 4]);
    writeFileSync(`${f}.new`, '{"n":9}\n'); renameSync(`${f}.new`, f);
    assert.deepEqual(lines(f).map((x) => x.n), [9]);
    const link = join(dir, 'l.jsonl'); symlinkSync(f, link);
    assert.deepEqual(lines(link), []);
});
