import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { openStore, DEFAULT_RETENTION } from '../store.js';

const moduleUrl = new URL('../store.js', import.meta.url).href;
const stamp = '2026-10-21T08:00:00.123456789Z';
const row = (text, eventTime = stamp, source = 'postfix') => ({ source, raw: Buffer.from(`${text}\n`), eventTime, observedAt: '2026-10-21T10:20:30.000Z' });

async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-store-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = await openStore({ root: path.join(dir, 'archive'), onDelete: () => {}, ...options });
  t.after(() => store.close());
  return { dir, store, root: store.root };
}

async function contents(store) {
  const { catalog } = await store.snapshot();
  const rows = [];
  for (const entry of catalog.hours) {
    const raw = await fs.readFile(path.join(store.root, entry.file));
    assert.equal(raw.length, entry.compressedBytes);
    rows.push(...gunzipSync(raw).toString('utf8').split('\n').slice(0, -1));
  }
  return rows.sort();
}

async function child(script, env = {}) {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, STORE_MODULE: moduleUrl, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [proc.stdout, proc.stderr]) stream.on('data', (chunk) => { output += chunk; });
  const result = await new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.once('close', (code, signal) => resolve({ code, signal, output }));
  });
  return result;
}

// Intercept real filesystem writes, including atomicJson's temporary-file writes
// and rename, so initialization crashes do not depend on transaction fault hooks.
const crashInitializer = `
  import { syncBuiltinESMExports } from 'node:module';
  import fs from 'node:fs/promises';
  import path from 'node:path';
  const steps = [];
  function step(label) {
    steps.push(label);
    if (steps.length === Number(process.env.CRASH_STEP)) process.kill(process.pid, 'SIGKILL');
  }
  const label = (file) => path.relative(process.env.ARCHIVE_ROOT, String(file)).replace(/\\.[^/.]+\\.tmp$/, '.tmp');
  for (const method of ['mkdir', 'chmod', 'rename']) {
    const original = fs[method];
    fs[method] = async (...args) => {
      const name = method + ':' + label(method === 'rename' ? args[1] : args[0]);
      step('before:' + name);
      const result = await original(...args);
      step('after:' + name);
      return result;
    };
  }
  const originalOpen = fs.open;
  fs.open = async (...args) => {
    const name = label(args[0]);
    if (args[1] === 'wx') step('before:open:' + name);
    const handle = await originalOpen(...args);
    if (args[1] === 'wx') step('after:open:' + name);
    for (const method of ['writeFile', 'sync']) {
      const original = handle[method].bind(handle);
      handle[method] = async (...values) => {
        step('before:' + method + ':' + name);
        if (method === 'writeFile' && name === process.env.CRASH_PARTIAL) {
          const bytes = Buffer.from(values[0]);
          await handle.write(bytes.subarray(0, Math.floor(bytes.length / 2)));
          process.kill(process.pid, 'SIGKILL');
        }
        const result = await original(...values);
        step('after:' + method + ':' + name);
        return result;
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  const {openStore} = await import(process.env.STORE_MODULE);
  const store = await openStore({root: process.env.ARCHIVE_ROOT});
  await store.close();
  console.log(JSON.stringify(steps));
`;

test('SIGKILL at every initial filesystem write recovers an empty archive without manual cleanup', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-init-crash-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const baseline = await child(crashInitializer, { ARCHIVE_ROOT: path.join(dir, 'baseline') });
  assert.equal(baseline.code, 0, baseline.output);
  const steps = JSON.parse(baseline.output);
  assert.ok(steps.includes('after:rename:state/catalog.json'));
  assert.ok(steps.includes('after:rename:state/checkpoint.json'));
  const cases = steps.map((name, index) => ({ name, CRASH_STEP: String(index + 1) }));
  for (const file of ['catalog', 'checkpoint']) cases.push({ name: `partial ${file} temporary write`, CRASH_PARTIAL: `state/${file}.json.tmp` });
  for (const [index, crash] of cases.entries()) {
    await t.test(crash.name, async () => {
      const root = path.join(dir, String(index));
      const result = await child(crashInitializer, { ARCHIVE_ROOT: root, ...crash });
      assert.equal(result.signal, 'SIGKILL', result.output);
      for (let reopen = 0; reopen < 2; reopen++) {
        const store = await openStore({ root });
        try {
          assert.deepEqual(await store.snapshot(), {
            transactionId: '0',
            catalog: { version: 1, transactionId: '0', hours: [] },
            checkpoint: { version: 1, transactionId: '0', generations: {} },
          });
          if (reopen === 1) {
            await store.commit({ records: [row('after recovered initialization')], checkpoints: { g: { offset: 31 } } });
            assert.deepEqual(await contents(store), ['after recovered initialization']);
          }
        } finally { await store.close(); }
      }
    });
  }
});

test('missing checkpoint only completes a pristine initial catalog without pending or data', async (t) => {
  const initial = { version: 1, transactionId: '0', hours: [] };
  for (const change of [
    { catalog: { ...initial, transactionId: 'previous-commit' } },
    { catalog: { ...initial, version: 2 } },
    { catalog: { ...initial, hours: [{ source: 'postfix' }] } },
    { data: true },
    { pending: true },
  ]) {
    const { store, root } = await fixture(t);
    await store.close();
    const catalog = JSON.stringify(change.catalog ?? initial);
    await fs.writeFile(path.join(root, 'state/catalog.json'), catalog);
    await fs.unlink(path.join(root, 'state/checkpoint.json'));
    if (change.data) await fs.mkdir(path.join(root, 'data'));
    if (change.pending) await fs.writeFile(path.join(root, 'state/pending.json'), '{}');
    await assert.rejects(openStore({ root }), { code: 'ARCHIVE_RECOVERY_FAILED' });
    assert.equal(await fs.readFile(path.join(root, 'state/catalog.json'), 'utf8'), catalog);
    await assert.rejects(fs.stat(path.join(root, 'state/checkpoint.json')), { code: 'ENOENT' });
  }
});

test('raw bytes, identical lines, nanosecond times, late hours and bounded members', async (t) => {
  const { store, root } = await fixture(t, { memberBytes: 80 });
  const records = [row('한글 같은 줄\r'), row('한글 같은 줄\r'), row('reversed', '2026-10-21T08:00:00.000000001Z'), row('other hour', '2026-10-21T07:00:00Z'), row('unparseable', null)];
  const result = await store.commit({ records, checkpoints: { 'dev:inode:g1': { offset: 456, fingerprint: 'synthetic-fingerprint' } } });
  assert.equal(result.transactionId, result.checkpoint.transactionId);
  assert.equal(result.catalog.transactionId, result.transactionId);
  assert.equal(result.checkpoint.generations['dev:inode:g1'].fingerprint, 'synthetic-fingerprint');
  assert.deepEqual(await contents(store), records.map((record) => record.raw.toString().slice(0, -1)).sort());
  const hour = result.catalog.hours.find((entry) => entry.hour.includes('T08:'));
  assert.equal(hour.minTime, '2026-10-21T08:00:00.000000001Z');
  assert.equal(hour.maxTime, stamp);
  const unknown = result.catalog.hours.find((entry) => entry.hour.includes('T10:'));
  assert.equal(unknown.unknownTimeCount, 1);
  assert.equal(unknown.minTime, records.at(-1).observedAt);
  for (const entry of result.catalog.hours) {
    const index = await store.readIndex(entry);
    const compressed = await fs.readFile(path.join(root, entry.file));
    let next = 0;
    for (const member of index.members) {
      assert.equal(member.start, next);
      next = member.end;
      const raw = gunzipSync(compressed.subarray(member.start, member.end));
      assert.equal(raw.length, member.uncompressedBytes);
      assert.ok(raw.length <= 80);
      assert.equal(raw.toString().split('\n').length - 1, member.lineCount);
    }
    assert.equal(next, entry.compressedBytes);
    assert.equal((await fs.stat(path.join(root, entry.file))).mode & 0o777, 0o600);
    assert.equal((await fs.stat(path.dirname(path.join(root, entry.file)))).mode & 0o777, 0o700);
  }
  assert.equal((await fs.stat(path.join(root, 'state/checkpoint.json'))).mode & 0o777, 0o600);
  const frozen = await store.snapshot();
  frozen.checkpoint.generations['dev:inode:g1'].offset = 99999;
  assert.equal((await store.snapshot()).checkpoint.generations['dev:inode:g1'].offset, 456);
});

test('100,000 synthetic physical JSON lines retain exact multiplicity and original bytes', async (t) => {
  const { store } = await fixture(t);
  const records = Array.from({ length: 100000 }, (_, index) => row(JSON.stringify({ time: stamp, stream: index % 2 ? 'stderr' : 'stdout', log: `합성 ${index % 1000} a@example.test 2001:db8::1\n` })));
  await store.commit({ records, checkpoints: { synthetic: { offset: records.reduce((sum, item) => sum + item.raw.length, 0) } } });
  assert.deepEqual(await contents(store), records.map((item) => item.raw.toString().slice(0, -1)).sort());
  const snapshot = await store.snapshot();
  const index = await store.readIndex(snapshot.catalog.hours[0]);
  assert.ok(index.members.length > 1);
  assert.ok(index.members.every((member) => member.uncompressedBytes <= 1048576));
});

test('oversize physical line gets its own streaming gzip member without byte changes', async (t) => {
  const { store, root } = await fixture(t);
  const records = [row('prefix'), row('x'.repeat(2 * 1024 * 1024)), row('suffix')];
  const result = await store.commit({ records });
  const entry = result.catalog.hours[0];
  const index = await store.readIndex(entry);
  assert.equal(index.members.length, 3);
  assert.equal(index.members[1].lineCount, 1);
  assert.equal(index.members[1].uncompressedBytes, records[1].raw.length);
  assert.deepEqual(gunzipSync(await fs.readFile(path.join(root, entry.file))), Buffer.concat(records.map((record) => record.raw)));
});

test('snapshot index remains bounded after later append; publication waits for commit', async (t) => {
  let block;
  let arrived;
  const reached = new Promise((resolve) => { arrived = resolve; });
  const { store } = await fixture(t);
  await store.commit({ records: [row('first')] });
  const first = await store.snapshot();
  const oldIndex = await store.readIndex(first.catalog.hours[0]);
  store.fault = async (point) => {
    if (point === 'afterCatalog') { arrived(); await new Promise((resolve) => { block = resolve; }); }
  };
  const writing = store.commit({ records: [row('second')] });
  await reached;
  let visible = false;
  const snapshot = store.snapshot().then((value) => { visible = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(visible, false);
  block();
  await writing;
  const current = await snapshot;
  assert.equal(current.catalog.hours[0].lineCount, 2);
  assert.deepEqual(await store.readIndex(first.catalog.hours[0]), oldIndex);
});

const crashWriter = `
  import fs from 'node:fs/promises';
  const {openStore} = await import(process.env.STORE_MODULE);
  const store = await openStore({root:process.env.ARCHIVE_ROOT, onDelete:()=>{}, fault:async(point)=>{if(point===process.env.CRASH_POINT)process.kill(process.pid,'SIGKILL');}});
  const snap=await store.snapshot();
  const source=await fs.readFile(process.env.SOURCE_FILE);
  const offset=snap.checkpoint.generations.g?.offset??0;
  const records=source.subarray(offset).toString().split('\\n').slice(0,-1).map(raw=>({source:'postfix',raw:Buffer.from(raw+'\\n'),eventTime:JSON.parse(raw).time}));
  await store.commit({records,checkpoints:{g:{offset:source.length,fingerprint:'source-still-present'}}});
  await store.close();
`;

for (const point of ['beforePending', 'afterPending', 'appendPartial', 'afterAppendSync', 'afterIndex', 'afterCatalog', 'beforeCheckpoint', 'afterCheckpoint', 'beforePendingRemove', 'afterPendingRemove']) {
  test(`SIGKILL at ${point}: recovery and original replay lose/duplicate zero lines`, async (t) => {
    const { dir, root, store } = await fixture(t);
    const texts = [
      JSON.stringify({ time: stamp, log: 'original baseline' }),
      JSON.stringify({ time: stamp, log: 'identical 정상 줄' }),
      JSON.stringify({ time: stamp, log: 'identical 정상 줄' }),
      JSON.stringify({ time: '2026-10-21T09:00:00Z', log: 'new output file' }),
    ];
    const source = Buffer.from(`${texts.join('\n')}\n`);
    const sourceFile = path.join(dir, 'synthetic-original.log');
    await fs.writeFile(sourceFile, source);
    const hash = createHash('sha256').update(source).digest('hex');
    await store.commit({ records: [row(texts[0])], checkpoints: { g: { offset: Buffer.byteLength(`${texts[0]}\n`), fingerprint: 'source-still-present' } } });
    await store.close();
    const result = await child(crashWriter, { ARCHIVE_ROOT: root, SOURCE_FILE: sourceFile, CRASH_POINT: point });
    assert.equal(result.signal, 'SIGKILL', result.output);
    const recovered = await openStore({ root, onDelete: () => {} });
    const committed = ['afterCheckpoint', 'beforePendingRemove', 'afterPendingRemove'].includes(point);
    assert.equal((await contents(recovered)).length, committed ? 4 : 1);
    await recovered.close();
    const replayed = await child(crashWriter, { ARCHIVE_ROOT: root, SOURCE_FILE: sourceFile, CRASH_POINT: 'never' });
    assert.equal(replayed.code, 0, replayed.output);
    const final = await openStore({ root, onDelete: () => {} });
    try {
      assert.deepEqual(await contents(final), texts.sort());
      assert.equal((await final.snapshot()).checkpoint.generations.g.offset, source.length);
      await assert.rejects(fs.stat(path.join(root, 'state/pending.json')), { code: 'ENOENT' });
    } finally { await final.close(); }
    assert.equal(createHash('sha256').update(await fs.readFile(sourceFile)).digest('hex'), hash);
  });
}

test('actual gzip ENOSPC and atomic JSON rename failures do not advance checkpoint', async (t) => {
  for (const target of ['gzip', 'catalog.json', 'checkpoint.json']) {
    const { store, root } = await fixture(t);
    await store.commit({ records: [row('baseline')], checkpoints: { g: { offset: 9 } } });
    const originalOpen = fs.open;
    const originalRename = fs.rename;
    const code = target === 'gzip' ? 'ENOSPC' : 'EIO';
    let failed = false;
    fs.open = async (...args) => {
      const handle = await originalOpen(...args);
      if (target === 'gzip' && String(args[0]).endsWith('.log.gz') && args[1] === 'r+') {
        const originalWrite = handle.write.bind(handle);
        let writes = 0;
        handle.write = async (...writeArgs) => {
          if (++writes === 2) { failed = true; throw Object.assign(new Error('synthetic filesystem full'), { code }); }
          return originalWrite(...writeArgs);
        };
      }
      return handle;
    };
    fs.rename = async (...args) => {
      if (String(args[1]) === path.join(root, 'state', target)) {
        failed = true;
        throw Object.assign(new Error('synthetic filesystem I/O failure'), { code });
      }
      return originalRename(...args);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(store.commit({ records: [row('next')], checkpoints: { g: { offset: 14 } } }), { code });
      assert.equal(failed, true);
    } finally {
      fs.open = originalOpen;
      fs.rename = originalRename;
      syncBuiltinESMExports();
    }
    const checkpoint = JSON.parse(await fs.readFile(path.join(root, 'state/checkpoint.json')));
    assert.equal(checkpoint.generations.g.offset, 9);
    await store.close();
    const recovered = await openStore({ root, onDelete: () => {} });
    assert.deepEqual(await contents(recovered), ['baseline']);
    await recovered.close();
  }
});

test('committed corruption is a recovery failure rather than successful collection', async (t) => {
  const { store, root } = await fixture(t);
  store.fault = async (point) => { if (point === 'afterCheckpoint') throw new Error('synthetic crash'); };
  await assert.rejects(store.commit({ records: [row('committed with pending')] }));
  await store.close();
  const catalog = JSON.parse(await fs.readFile(path.join(root, 'state/catalog.json')));
  const file = path.join(root, catalog.hours[0].file);
  const bytes = await fs.readFile(file);
  bytes[bytes.length - 8] ^= 255; // CRC damage, keeping committed length unchanged.
  await fs.writeFile(file, bytes);
  await assert.rejects(openStore({ root }), { code: 'ARCHIVE_RECOVERY_FAILED' });
  assert.ok(await fs.stat(path.join(root, 'state/pending.json')));
});

test('damaged checkpoint never restarts collection from offset zero', async (t) => {
  const { store, root } = await fixture(t);
  await store.commit({ records: [row('preserved')], checkpoints: { g: { offset: 10 } } });
  await store.close();
  const before = await fs.readFile(path.join(root, (await readCatalog(root)).hours[0].file));
  await fs.writeFile(path.join(root, 'state/checkpoint.json'), '{broken');
  await assert.rejects(openStore({ root }), { code: 'ARCHIVE_RECOVERY_FAILED' });
  assert.deepEqual(await fs.readFile(path.join(root, (await readCatalog(root)).hours[0].file)), before);
});

test('missing checkpoint/catalog never resets an existing archive to zero', async (t) => {
  const { store, root } = await fixture(t);
  await store.commit({ records: [row('must not reset')], checkpoints: { g: { offset: 15 } } });
  await store.close();
  const entry = (await readCatalog(root)).hours[0];
  const before = await fs.readFile(path.join(root, entry.file));
  await fs.unlink(path.join(root, 'state/checkpoint.json'));
  await fs.unlink(path.join(root, 'state/catalog.json'));
  await assert.rejects(openStore({ root }), { code: 'ARCHIVE_RECOVERY_FAILED' });
  assert.deepEqual(await fs.readFile(path.join(root, entry.file)), before);
});

async function readCatalog(root) { return JSON.parse(await fs.readFile(path.join(root, 'state/catalog.json'))); }

test('policy expiration uses each source maximum timestamp; checkpoint remains after deletion', async (t) => {
  const deleted = [];
  const { store } = await fixture(t, { onDelete: (entry) => deleted.push(`${entry.source}/${entry.hour}`) });
  const now = new Date('2026-10-21T12:00:00Z');
  const records = [];
  for (const [source, days] of Object.entries(DEFAULT_RETENTION)) {
    records.push(row(`${source} expired`, new Date(+now - days * 86400000 - 3600000).toISOString(), source));
    records.push(row(`${source} keep`, new Date(+now - days * 86400000 + 3600000).toISOString(), source));
  }
  await store.commit({ records, checkpoints: { g: { offset: 1234, fingerprint: 'keep-input-position' } } });
  const snapshot = await store.snapshot();
  const oldEntry = snapshot.catalog.hours.find((entry) => entry.source === 'postfix' && entry.minTime < new Date(+now - 90 * 86400000).toISOString());
  const result = await store.expire({ now });
  assert.equal(result.deleted.length, 8);
  assert.equal(deleted.length, 8);
  assert.equal(new Set(deleted).size, 8);
  assert.equal((await store.snapshot()).checkpoint.generations.g.offset, 1234);
  assert.equal((await store.expire({ now })).deleted.length, 0);
  assert.equal(deleted.length, 8);
  assert.deepEqual(await contents(store), Object.keys(DEFAULT_RETENTION).map((source) => `${source} keep`).sort());
  await assert.rejects(store.readIndex(oldEntry), { code: 'ARCHIVE_SNAPSHOT_EXPIRED' });
});

test('retention override and late timestamp prevent premature whole-hour deletion', async (t) => {
  const { store } = await fixture(t, { retention: { postfix: 2 } });
  assert.equal(store.retention.dovecot, 90);
  await store.commit({ records: [row('early', '2026-10-19T08:01:00Z'), row('late', '2026-10-19T08:59:00Z')] });
  assert.equal((await store.expire({ now: '2026-10-21T08:30:00Z' })).deleted.length, 0);
  assert.equal((await store.expire({ now: '2026-10-21T09:00:00Z' })).deleted.length, 1);
});

test('retention rejects unknown names, zero, fractional, negative and infinite days', async (t) => {
  const { root } = await fixture(t);
  for (const retention of [{ 'npmplus-access': 90 }, { postfix: 0 }, { postfix: 1.5 }, { postfix: -1 }, { postfix: Infinity }]) {
    await assert.rejects(openStore({ root, retention }), TypeError);
  }
});

test('recreated hour has a new fileId and expires the original snapshot', async (t) => {
  const { store } = await fixture(t, { retention: { postfix: 2 } });
  const first = await store.commit({ records: [row('first event', '2026-10-19T08:01:00Z')] });
  const oldEntry = first.catalog.hours[0];
  await store.expire({ now: '2026-10-21T08:30:00Z' });
  const second = await store.commit({ records: [row('late arriving event'.repeat(100), '2026-10-19T08:59:00Z')] });
  assert.equal(second.catalog.hours[0].file, oldEntry.file);
  assert.notEqual(second.catalog.hours[0].fileId, oldEntry.fileId);
  await assert.rejects(store.readIndex(oldEntry), { code: 'ARCHIVE_SNAPSHOT_EXPIRED' });
});

for (const point of ['deleteAfterPending', 'deleteAfterCatalog', 'deleteAfterUnlink', 'beforePendingRemove', 'afterPendingRemove']) {
  test(`SIGKILL at ${point}: expiration completes idempotently and retains input cursor`, async (t) => {
    const { store, root, dir } = await fixture(t);
    const source = path.join(dir, 'original.log');
    await fs.writeFile(source, 'expired\nkeep\n');
    await store.commit({ records: [row('expired', '2026-01-01T00:00:00Z'), row('keep')], checkpoints: { g: { offset: 13 } } });
    await store.close();
    const result = await child(`
      const {openStore}=await import(process.env.STORE_MODULE);
      const s=await openStore({root:process.env.ARCHIVE_ROOT,onDelete:()=>console.log('DELETE_NOTICE'),fault:async(p)=>{if(p===process.env.CRASH_POINT)process.kill(process.pid,'SIGKILL');}});
      await s.expire({now:'2026-10-21T12:00:00Z'}); await s.close();
    `, { ARCHIVE_ROOT: root, CRASH_POINT: point });
    assert.equal(result.signal, 'SIGKILL', result.output);
    const notices = [];
    const recovered = await openStore({ root, onDelete: (entry) => notices.push(entry) });
    assert.deepEqual(await contents(recovered), ['keep']);
    assert.equal((await recovered.snapshot()).checkpoint.generations.g.offset, 13);
    assert.equal((await recovered.expire({ now: '2026-10-21T12:00:00Z' })).deleted.length, 0);
    assert.ok((result.output.match(/DELETE_NOTICE/g)?.length ?? 0) + notices.length >= 1);
    assert.ok(notices.every((entry) => entry.recovered === true));
    await recovered.close();
    const again = await openStore({ root, onDelete: () => {} });
    assert.deepEqual(await contents(again), ['keep']);
    await again.close();
    assert.equal(await fs.readFile(source, 'utf8'), 'expired\nkeep\n');
    const entries = await fs.readdir(path.join(root, 'data/postfix/2026/01/01'));
    assert.deepEqual(entries, []);
  });
}

test('same archive writer lock fails with EADDRINUSE in another process and releases on close', async (t) => {
  const { store, root } = await fixture(t);
  await assert.rejects(openStore({ root }), { code: 'EADDRINUSE' });
  const result = await child(`
    const {openStore}=await import(process.env.STORE_MODULE);
    try {const s=await openStore({root:process.env.ARCHIVE_ROOT});await s.close();process.exitCode=2;}
    catch(e){if(e.code!=='EADDRINUSE')throw e;}
  `, { ARCHIVE_ROOT: root });
  assert.equal(result.code, 0, result.output);
  await store.close();
  const next = await openStore({ root });
  await next.close();
});

test('rejects nonphysical lines, aliases, offset regression and unsafe source names', async (t) => {
  const { store } = await fixture(t);
  await store.commit({ checkpoints: { g: { offset: 100 } } });
  await assert.rejects(store.commit({ checkpoints: { g: { offset: 99 } } }), TypeError);
  for (const invalid of [row('unsafe', stamp, '../postfix'), row('alias', stamp, 'npmplus-access'), { ...row('line'), raw: Buffer.from('partial') }, { ...row('line'), raw: Buffer.from('a\nb\n') }]) {
    const other = await fixture(t);
    await assert.rejects(other.store.commit({ records: [invalid] }), TypeError);
  }
  assert.equal((await store.snapshot()).checkpoint.generations.g.offset, 100);
});

const compactNow = '2026-10-21T10:00:00Z';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function archivedBytes(store, entry) {
  return gunzipSync(await fs.readFile(store.file(entry.file)));
}

test('closed-hour compaction preserves raw hash/order/multiplicity, aggregates metadata and improves small-member compression', async (t) => {
  const { store, root } = await fixture(t, { memberBytes: 4096 });
  const records = Array.from({ length: 90 }, (_, index) => row(`synthetic queue-id=${index % 3} 동일 줄 a@example.test status=sent\r`));
  records.splice(5, 0, { ...row('binary'), raw: Buffer.from([255, 0, 13, 10]) });
  records.splice(10, 0, row(''));
  records.push(row('last original timestamp', '2026-10-21T08:59:59.999999999Z'));
  for (const [index, record] of records.entries()) {
    await store.commit({ records: [record], checkpoints: { g: { offset: index + 1, fingerprint: 'synthetic' } } });
  }
  // Include unknown-time lines in the same hour without parsing raw contents.
  const unknown = { ...row('unknown original', null), observedAt: '2026-10-21T08:30:00Z' };
  await store.commit({ records: [unknown] });
  const before = await store.snapshot();
  const old = before.catalog.hours[0];
  const original = Buffer.concat([...records, unknown].map(record => record.raw));
  assert.equal(digest(await archivedBytes(store, old)), digest(original));
  const { compacted } = await store.compact({ now: compactNow });
  assert.equal(compacted.length, 1);
  const entry = compacted[0];
  assert.notEqual(entry.fileId, old.fileId);
  assert.equal(entry.file, old.file);
  assert.equal(entry.compacted, true);
  assert.ok(entry.compressedBytes < old.compressedBytes * 0.3, `${entry.compressedBytes}/${old.compressedBytes}`);
  assert.equal(digest(await archivedBytes(store, entry)), digest(original));
  assert.deepEqual(await archivedBytes(store, entry), original);
  for (const field of ['lineCount', 'minTime', 'maxTime', 'unknownTimeCount']) assert.equal(entry[field], old[field]);
  const index = await store.readIndex(entry);
  assert.ok(index.members.length > 1);
  assert.ok(index.members.every(member => member.uncompressedBytes <= 4096));
  assert.equal(index.members.reduce((sum, member) => sum + member.lineCount, 0), old.lineCount);
  assert.equal(index.members.reduce((sum, member) => sum + member.unknownTimeCount, 0), 1);
  const after = await store.snapshot();
  assert.deepEqual(after.checkpoint.generations, before.checkpoint.generations);
  assert.notEqual(after.transactionId, before.transactionId);
  await assert.rejects(store.readIndex(old), { code: 'ARCHIVE_SNAPSHOT_EXPIRED' });
  assert.deepEqual(await store.compact({ now: compactNow }), { compacted: [] });
  assert.equal((await fs.stat(store.file(entry.file))).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readdir(path.join(root, 'state/staging')), []);
  await store.close();
  const reopened = await openStore({ root });
  try {
    assert.deepEqual(await archivedBytes(reopened, entry), original);
    assert.deepEqual(await reopened.compact({ now: compactNow }), { compacted: [] });
  } finally { await reopened.close(); }
});

test('compaction drains closed hours serially, skips current/future hours and keeps oversized members intact', async (t) => {
  const { store } = await fixture(t, { memberBytes: 16 });
  const records = [row('x'.repeat(200)), row('small'), row('other source', stamp, 'dovecot'), row('current', compactNow), row('future', '2026-10-21T11:00:00Z')];
  await store.commit({ records });
  const before = await store.snapshot();
  const { compacted } = await store.compact({ now: compactNow });
  assert.equal(compacted.length, 2);
  for (const entry of compacted) {
    assert.equal(entry.hour, '2026-10-21T08:00:00.000Z');
    const index = await store.readIndex(entry);
    for (const member of index.members) assert.ok(member.uncompressedBytes <= 16 || member.lineCount === 1);
  }
  assert.deepEqual(await store.compact({ now: compactNow }), { compacted: [] });
  const after = await store.snapshot();
  for (const old of before.catalog.hours.filter(entry => entry.hour >= compactNow)) {
    assert.deepEqual(after.catalog.hours.find(entry => entry.fileId === old.fileId), old);
  }
  assert.deepEqual(await contents(store), records.map(record => record.raw.toString().slice(0, -1)).sort());
});

for (const mutation of ['append', 'expire', 'recreate']) {
  test(`compaction outside publication queue discards stale output after concurrent ${mutation}`, async (t) => {
    const { store, root } = await fixture(t);
    await store.commit({ records: [row('baseline')], checkpoints: { g: { offset: 9 } } });
    const before = (await store.snapshot()).catalog.hours[0];
    let release, arrived;
    const blocked = new Promise(resolve => { arrived = resolve; });
    const barrier = new Promise(resolve => { release = resolve; });
    store.fault = async point => {
      if (point === 'compactAfterStageSync') { arrived(); await barrier; }
    };
    const compacting = store.compact({ now: compactNow });
    assert.equal(store.compact({ now: compactNow }), compacting, 'only one compression operation');
    await blocked;
    if (mutation === 'append') await store.commit({ records: [row('late')], checkpoints: { g: { offset: 14 } } });
    else {
      await store.expire({ now: '2027-10-21T00:00:00Z' });
      if (mutation === 'recreate') await store.commit({ records: [row('replacement')] });
    }
    release();
    assert.deepEqual(await compacting, { compacted: [] });
    assert.deepEqual(await contents(store), mutation === 'append' ? ['baseline', 'late'] : mutation === 'recreate' ? ['replacement'] : []);
    assert.deepEqual(await fs.readdir(path.join(root, 'state/staging')), []);
    if (mutation === 'append') {
      const entry = (await store.snapshot()).catalog.hours[0];
      assert.equal(entry.fileId, before.fileId);
      assert.equal(entry.compacted, undefined);
      store.fault = async () => {};
      assert.equal((await store.compact({ now: compactNow })).compacted.length, 1);
    }
  });
}

const crashCompactor = `
  const {openStore}=await import(process.env.STORE_MODULE);
  const store=await openStore({root:process.env.ARCHIVE_ROOT, fault:async point=>{
    if(point===process.env.CRASH_POINT)process.kill(process.pid,'SIGKILL');
  }});
  await store.compact({now:'${compactNow}'});
  await store.close();
`;
for (const point of ['compactPartial', 'compactAfterStageSync', 'compactBeforePending', 'compactAfterPending', 'compactAfterReplace', 'compactAfterIndex', 'compactAfterCatalog', 'compactBeforeCheckpoint', 'compactAfterCheckpoint', 'beforePendingRemove', 'afterPendingRemove']) {
  test(`SIGKILL at ${point}: compaction recovers exact original bytes and input positions`, async (t) => {
    const { store, root } = await fixture(t);
    const records = [row('same original\r'), row('same original\r'), row('last original')];
    for (const record of records) await store.commit({ records: [record], checkpoints: { g: { offset: 99, fingerprint: 'unchanged' } } });
    const original = Buffer.concat(records.map(record => record.raw));
    const before = await store.snapshot();
    await store.close();
    const result = await child(crashCompactor, { ARCHIVE_ROOT: root, CRASH_POINT: point });
    assert.equal(result.signal, 'SIGKILL', result.output);
    const committed = ['compactAfterCheckpoint', 'beforePendingRemove', 'afterPendingRemove'].includes(point);
    for (let attempt = 0; attempt < 2; attempt++) {
      const recovered = await openStore({ root });
      try {
        const snap = await recovered.snapshot();
        const entry = snap.catalog.hours[0];
        assert.equal(digest(await archivedBytes(recovered, entry)), digest(original));
        assert.equal(entry.lineCount, records.length);
        assert.deepEqual(snap.checkpoint.generations, before.checkpoint.generations);
        if (attempt === 0) assert.equal(entry.compacted === true, committed);
        await recovered.compact({ now: compactNow });
        assert.deepEqual(await archivedBytes(recovered, (await recovered.snapshot()).catalog.hours[0]), original);
        assert.deepEqual(await fs.readdir(path.join(root, 'state/staging')), []);
      } finally { await recovered.close(); }
    }
  });
}

// Kill around the real filesystem operations too, including JSON temporary
// writes/renames and crashes while a previous compaction is being rolled back.
const crashCompactionWrites = `
  import { syncBuiltinESMExports } from 'node:module';
  import fs from 'node:fs/promises';
  const {openStore}=await import(process.env.STORE_MODULE);
  let store;
  if (!process.env.RECOVER_ONLY) store=await openStore({root:process.env.ARCHIVE_ROOT});
  const steps=[];
  const step=label=>{
    steps.push(label);
    if(steps.length===Number(process.env.CRASH_STEP))process.kill(process.pid,'SIGKILL');
  };
  for(const method of ['link','rename','unlink','rm']){
    const original=fs[method];
    fs[method]=async(...args)=>{
      step('before:'+method);
      const result=await original(...args);
      step('after:'+method);
      return result;
    };
  }
  const originalOpen=fs.open;
  fs.open=async(...args)=>{
    if(args[1]==='wx')step('before:open');
    const handle=await originalOpen(...args);
    if(args[1]==='wx')step('after:open');
    for(const method of ['write','writeFile','sync']){
      const original=handle[method].bind(handle);
      handle[method]=async(...values)=>{
        step('before:'+method);
        const result=await original(...values);
        step('after:'+method);
        return result;
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  if(process.env.RECOVER_ONLY)store=await openStore({root:process.env.ARCHIVE_ROOT});
  else await store.compact({now:'${compactNow}'});
  await store.close();
  console.log(JSON.stringify(steps));
`;

test('SIGKILL before/after every compaction filesystem mutation and rollback mutation loses/duplicates zero bytes', async (t) => {
  const { store, root, dir } = await fixture(t);
  const records = [row('identical\r'), row('identical\r'), row('original last')];
  for (const record of records) await store.commit({ records: [record], checkpoints: { g: { offset: 42, fingerprint: 'original' } } });
  const before = await store.snapshot();
  const original = Buffer.concat(records.map(record => record.raw));
  await store.close();
  const seed = path.join(dir, 'seed');
  await fs.cp(root, seed, { recursive: true });
  const pendingSeed = path.join(dir, 'pending-seed');
  await fs.cp(seed, pendingSeed, { recursive: true });
  const interrupted = await child(crashCompactor, { ARCHIVE_ROOT: pendingSeed, CRASH_POINT: 'compactAfterReplace' });
  assert.equal(interrupted.signal, 'SIGKILL', interrupted.output);
  for (const recoverOnly of [false, true]) {
    const fixtureRoot = recoverOnly ? pendingSeed : seed;
    const baselineRoot = path.join(dir, recoverOnly ? 'rollback-baseline' : 'compact-baseline');
    await fs.cp(fixtureRoot, baselineRoot, { recursive: true });
    const env = { ARCHIVE_ROOT: baselineRoot, ...(recoverOnly ? { RECOVER_ONLY: '1' } : {}) };
    const baseline = await child(crashCompactionWrites, env);
    assert.equal(baseline.code, 0, baseline.output);
    const steps = JSON.parse(baseline.output);
    assert.ok(steps.includes('after:rename'));
    assert.ok(steps.includes('after:link'));
    for (let index = 0; index < steps.length; index++) {
      await t.test(`${recoverOnly ? 'rollback' : 'compact'} ${index + 1} ${steps[index]}`, async () => {
        const target = path.join(dir, `${recoverOnly ? 'rollback' : 'compact'}-${index}`);
        await fs.cp(fixtureRoot, target, { recursive: true });
        const result = await child(crashCompactionWrites, { ...env, ARCHIVE_ROOT: target, CRASH_STEP: String(index + 1) });
        assert.equal(result.signal, 'SIGKILL', result.output);
        for (let attempt = 0; attempt < 2; attempt++) {
          const recovered = await openStore({ root: target });
          try {
            const snapshot = await recovered.snapshot();
            assert.deepEqual(snapshot.checkpoint.generations, before.checkpoint.generations);
            assert.deepEqual(await archivedBytes(recovered, snapshot.catalog.hours[0]), original);
            assert.equal(snapshot.catalog.hours[0].lineCount, records.length);
          } finally { await recovered.close(); }
        }
      });
    }
  }
});

test('compaction rejects damaged original members without publishing a replacement', async (t) => {
  const { store } = await fixture(t);
  const { catalog } = await store.commit({ records: [row('original')] });
  const entry = catalog.hours[0];
  const file = store.file(entry.file);
  const bytes = await fs.readFile(file);
  bytes[bytes.length - 8] ^= 255;
  await fs.writeFile(file, bytes);
  await assert.rejects(store.compact({ now: compactNow }));
  assert.deepEqual((await store.snapshot()).catalog, catalog);
  assert.deepEqual(await fs.readFile(file), bytes);
  assert.deepEqual(await fs.readdir(store.file('state/staging')), []);
});

test('compaction committed member corruption fails recovery instead of silently accepting data', async (t) => {
  const { store, root } = await fixture(t);
  await store.commit({ records: [row('original')], checkpoints: { g: { offset: 42 } } });
  store.fault = async point => { if (point === 'compactAfterCheckpoint') throw new Error('synthetic interruption'); };
  await assert.rejects(store.compact({ now: compactNow }));
  await store.close();
  const entry = (await readCatalog(root)).hours[0];
  const file = path.join(root, entry.file);
  const bytes = await fs.readFile(file);
  bytes[bytes.length - 8] ^= 255;
  await fs.writeFile(file, bytes);
  await assert.rejects(openStore({ root }), { code: 'ARCHIVE_RECOVERY_FAILED' });
  assert.ok(await fs.stat(path.join(root, 'state/pending.json')));
});

const stateJson = async (root, name) => JSON.parse(await fs.readFile(path.join(root, 'state', name + '.json')));
const putState = (root, name, value) => fs.writeFile(path.join(root, 'state', name + '.json'), JSON.stringify(value));
const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(name => [name, canonical(value[name])]));
  return value;
};
const checkpointHash = ({ transactionId, generations }) => digest(JSON.stringify(canonical({ version: 1, transactionId, generations })));
const snapshotHashes = ({ catalog, checkpoint }) => ({ catalog: digest(JSON.stringify(canonical(catalog))), checkpoint: checkpointHash(checkpoint) });

for (const interrupted of [false, true]) {
  test(`legacy checkpoint migration (interrupted=${interrupted}) preserves all generations and gaps`, async t => {
    const { store, root } = await fixture(t);
    await store.commit({ checkpoints: {
      z: { offset: 1, closed: true, gaps: [{ start: stamp, end: stamp }] },
      b: { offset: 2 }, y: { offset: 3, closed: true }, a: { offset: 4 }, x: { offset: 5, closed: true },
    } });
    const before = await store.snapshot();
    await store.close();
    await putState(root, 'checkpoint', before.checkpoint);
    await fs.rm(path.join(root, 'state/checkpoint-closed.json'));
    if (interrupted) {
      const result = await child(crashInitializer, { ARCHIVE_ROOT: root, CRASH_PARTIAL: 'state/checkpoint.json.tmp' });
      assert.equal(result.signal, 'SIGKILL', result.output);
      assert.equal((await stateJson(root, 'checkpoint')).version, 1);
      assert.equal((await stateJson(root, 'checkpoint-closed')).transactionId, before.transactionId);
    }
    const reopened = await openStore({ root });
    try {
      assert.deepEqual(snapshotHashes(await reopened.snapshot()), snapshotHashes(before));
      const open = await stateJson(root, 'checkpoint');
      const closed = await stateJson(root, 'checkpoint-closed');
      assert.equal(open.version, 2);
      assert.equal(open.closedTransactionId, closed.transactionId);
      assert.deepEqual(Object.keys(open.generations).sort(), ['a', 'b']);
      assert.deepEqual(Object.keys(closed.generations).sort(), ['x', 'y', 'z']);
    } finally { await reopened.close(); }
  });
}

const writePoints = ['beforePending', 'afterPending', 'appendPartial', 'afterAppendSync', 'afterIndex', 'afterCatalog', 'beforeCheckpoint', 'afterCheckpoint', 'beforePendingRemove', 'afterPendingRemove'];
const compactPoints = ['compactPartial', 'compactAfterStageSync', 'compactBeforePending', 'compactAfterPending', 'compactAfterReplace', 'compactAfterIndex', 'compactAfterCatalog', 'compactBeforeCheckpoint', 'compactAfterCheckpoint', 'beforePendingRemove', 'afterPendingRemove'];
const deletePoints = ['deleteAfterPending', 'deleteAfterCatalog', 'deleteAfterUnlink', 'beforePendingRemove', 'afterPendingRemove'];
for (const [type, points, changesClosed, reordered = false] of [
  ['write', writePoints, false], ['write', [...writePoints, 'afterClosed'], true],
  ['compact', compactPoints, false], ['delete', deletePoints, false],
  ['write', [...writePoints, 'afterClosed'], true, true], ['compact', compactPoints, false, true],
]) {
  for (const point of points) {
    test(`v2 ${type} closed-change=${changesClosed} reordered=${reordered} recovery at ${point} matches state digests`, async t => {
      let { store, root } = await fixture(t);
      await store.commit({ records: [row('baseline')], checkpoints: { g: { offset: 1 }, c: { offset: 2, closed: true }, r: { offset: 3, closed: true } } });
      const before = await store.snapshot();
      const reverseKeys = value => {
        if (Array.isArray(value)) return value.map(reverseKeys);
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse().map(([name, item]) => [name, reverseKeys(item)]));
        return value;
      };
      if (reordered) {
        await store.close();
        await putState(root, 'catalog', reverseKeys(before.catalog));
        store = await openStore({ root, onDelete: () => {} });
        t.after(() => store.close());
      }
      let pending;
      store.fault = async phase => {
        if (['afterPending', 'compactAfterPending', 'deleteAfterPending'].includes(phase)) pending = await stateJson(root, 'pending');
        if (phase === point) throw new Error('synthetic interruption');
      };
      const operation = type === 'write' ? store.commit({ records: [row('append'), row('new hour', '2026-10-21T09:00:00Z')], checkpoints: changesClosed ?
        { g: { offset: 2, closed: true }, c: { offset: 3, closed: true }, r: { offset: 4 }, n: { offset: 1, closed: true } } : { g: { offset: 2 } } }) :
        type === 'compact' ? store.compact({ now: compactNow }) : store.expire({ now: '2027-10-21T00:00:00Z' });
      await assert.rejects(operation, /synthetic interruption/);
      await store.close();
      if (reordered) {
        // Also reorder persisted metadata after the journal recorded its digests.
        for (const name of ['catalog', 'checkpoint', 'checkpoint-closed']) {
          await putState(root, name, reverseKeys(await stateJson(root, name)));
        }
      }
      const committed = type === 'delete' || ['afterCheckpoint', 'compactAfterCheckpoint', 'beforePendingRemove', 'afterPendingRemove'].includes(point);
      const expected = !committed ? snapshotHashes(before) : type === 'delete' ?
        { catalog: pending.afterCatalogDigest, checkpoint: checkpointHash(before.checkpoint) } : pending.afterDigest;
      // Interrupt the rollback again after the closed file has been restored (or
      // interrupt any pending recovery just before its marker is removed).
      if (point === 'afterClosed' || point === 'compactAfterReplace' || point === 'deleteAfterUnlink') {
        await assert.rejects(openStore({ root, onDelete: () => {}, fault: async p => {
          if (p === 'beforePendingRemove') throw new Error('second interruption');
        } }), { code: 'ARCHIVE_RECOVERY_FAILED' });
      }
      const reopened = await openStore({ root, onDelete: () => {} });
      try {
        assert.deepEqual(snapshotHashes(await reopened.snapshot()), expected);
        assert.deepEqual(await contents(reopened), type === 'delete' ? [] : type === 'write' && committed ? ['append', 'baseline', 'new hour'] : ['baseline']);
        for (const entry of (await reopened.snapshot()).catalog.hours) await reopened.readIndex(entry);
        await assert.rejects(fs.stat(path.join(root, 'state/pending.json')), { code: 'ENOENT' });
      } finally { await reopened.close(); }
    });
  }
}

for (const committed of [false, true]) {
  test(`legacy v1 pending recovery before migration (committed=${committed})`, async t => {
    const { store, root } = await fixture(t);
    await store.commit({ records: [row('before')], checkpoints: { g: { offset: 1 } } });
    const before = await store.snapshot();
    store.fault = async p => { if (p === (committed ? 'afterCheckpoint' : 'afterCatalog')) throw new Error('interruption'); };
    await assert.rejects(store.commit({ records: [row('after')], checkpoints: { g: { offset: 2, closed: true } } }));
    const pending = await stateJson(root, 'pending');
    const afterCheckpoint = { version: 1, transactionId: pending.transactionId, generations: { g: { offset: 2, closed: true } } };
    const afterCatalog = await readCatalog(root);
    await store.close();
    await putState(root, 'checkpoint', committed ? afterCheckpoint : before.checkpoint);
    await putState(root, 'pending', { version: 1, type: 'write', previousTransactionId: before.transactionId, transactionId: pending.transactionId,
      beforeCheckpoint: before.checkpoint, afterCheckpoint, beforeCatalog: before.catalog, afterCatalog, changes: pending.changes });
    const reopened = await openStore({ root });
    try {
      assert.deepEqual(snapshotHashes(await reopened.snapshot()), committed ? pending.afterDigest : pending.beforeDigest);
      assert.equal((await stateJson(root, 'checkpoint')).version, 2);
    } finally { await reopened.close(); }
  });
}

test('split checkpoint without closed file fails recovery', async t => {
  const { store, root } = await fixture(t);
  await store.close();
  await fs.unlink(path.join(root, 'state/checkpoint-closed.json'));
  await assert.rejects(openStore({ root }), { code: 'ARCHIVE_RECOVERY_FAILED' });
});

test('unchanged closed checkpoint keeps inode and mtime', async t => {
  const { store, root } = await fixture(t);
  await store.commit({ checkpoints: { c: { offset: 1, closed: true } } });
  const file = path.join(root, 'state/checkpoint-closed.json');
  const before = await fs.stat(file, { bigint: true });
  await store.commit({ records: [row('next')], checkpoints: { g: { offset: 2 }, c: { offset: 1, closed: true } } });
  const after = await fs.stat(file, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
});

test('one-line commit at 5000 hours / 1200 closed / 30 open generations meets state byte budget', async t => {
  const { store, root } = await fixture(t);
  const checkpoints = Object.fromEntries(Array.from({ length: 1230 }, (_, i) => [`generation-${i}`, { offset: i, closed: i < 1200, fingerprint: 'x'.repeat(800) }]));
  await store.commit({ records: [row('baseline')], checkpoints });
  // Synthetic historical catalog metadata: only the current hour is accessed
  // during this write-budget test.
  const entry = store.catalog.hours[0];
  for (let i = 1; i < 5000; i++) {
    const hour = new Date(Date.parse(entry.hour) - i * 3600000).toISOString();
    store.catalog.hours.push({ ...entry, hour, fileId: `synthetic-${i}`, file: `data/synthetic-${i}.log.gz`, indexFile: `data/synthetic-${i}.index.json` });
  }
  store.catalog.hours.sort((a, b) => a.hour.localeCompare(b.hour));
  await putState(root, 'catalog', store.catalog);
  const bytes = {};
  const original = fs.open;
  fs.open = async (...args) => {
    const handle = await original(...args);
    const filename = path.relative(path.join(root, 'state'), String(args[0]));
    if (/^[^/]+\.json\.[^/]+\.tmp$/.test(filename)) {
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = async value => {
        const name = filename.split('.json.')[0];
        bytes[name] = (bytes[name] ?? 0) + Buffer.byteLength(value);
        return writeFile(value);
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try {
    await store.commit({ records: [row('one line')], checkpoints: { 'generation-1200': { offset: 1201, closed: false, fingerprint: 'x'.repeat(800) } } });
  } finally { fs.open = original; syncBuiltinESMExports(); }
  assert.equal((await readCatalog(root)).hours.length, 5000);
  const catalogBytes = (await fs.stat(path.join(root, 'state/catalog.json'))).size;
  assert.equal(bytes.catalog, catalogBytes);
  assert.ok(bytes.pending > 0 && bytes.pending <= 200000, JSON.stringify(bytes));
  assert.ok(Object.values(bytes).reduce((a, b) => a + b, 0) <= catalogBytes + 200000, JSON.stringify(bytes));
  t.diagnostic(JSON.stringify(bytes));
});

test('orphaned nonempty closed checkpoint prevents pristine initialization and is preserved', async t => {
  const { store, root } = await fixture(t);
  await store.commit({ checkpoints: { closed: { offset: 12, closed: true, gaps: [{ start: stamp, end: stamp }] } } });
  await store.close();
  const file = path.join(root, 'state/checkpoint-closed.json');
  const before = await fs.readFile(file);
  await fs.unlink(path.join(root, 'state/catalog.json'));
  await fs.unlink(path.join(root, 'state/checkpoint.json'));
  await assert.rejects(openStore({ root }), { code: 'ARCHIVE_RECOVERY_FAILED' });
  assert.deepEqual(await fs.readFile(file), before);
  await assert.rejects(fs.stat(path.join(root, 'state/catalog.json')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(root, 'state/checkpoint.json')), { code: 'ENOENT' });
});
