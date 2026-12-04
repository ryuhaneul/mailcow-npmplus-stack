import * as nativeFs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { addressPattern } from './sieve-team.js';

const KST = 9 * 3_600_000;
const day = time => new Date(time + KST).toISOString().slice(0, 10);
const normalize = value => typeof value === 'string' ? value.toLowerCase().trim() : '';
const address = value => typeof value === 'string' && value.length <= 254 && addressPattern.test(value) && !/\s/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const valid = value => value && Object.keys(value).length === 8 &&
  typeof value.checkedAt === 'string' && Number.isFinite(Date.parse(value.checkedAt)) &&
  typeof value.complete === 'boolean' && ['aclPairs', 'dictPairs', 'missingCount', 'extraInDict'].every(key => count(value[key])) &&
  Array.isArray(value.missingFromDict) && value.missingFromDict.length === Math.min(value.missingCount, 50) &&
  value.missingCount <= value.aclPairs && value.extraInDict <= value.dictPairs &&
  value.missingFromDict.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(address)) &&
  Array.isArray(value.inactiveOwners) && value.inactiveOwners.every(address);
export function usableAclAudit(state, now = Date.now()) {
  const age = now - Date.parse(state?.checkedAt);
  return valid(state) && state.complete && state.missingCount === 0 && age >= 0 && age <= 36 * 3_600_000;
}

export function createAclAudit({ dir = '/data/acl-audit', aclFolders, mailcow, enabled, logger, now = Date.now, fs = nativeFs,
  setInterval: schedule = globalThis.setInterval, clearInterval: cancel = globalThis.clearInterval }) {
  const path = join(dir, 'state.json');
  let running = false, stopped = false, timer = null, lastDay = null, latest = null;
  async function read() {
    if (latest) return latest;
    try {
      if ((await fs.stat(path)).size > 64 * 1024) return latest;
      const state = JSON.parse(await fs.readFile(path, 'utf8'));
      return latest ?? (valid(state) ? state : null);
    } catch { return latest; }
  }
  async function write(state) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, `.state-${randomUUID()}.tmp`);
    try {
      const file = await fs.open(temp, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(state) + '\n'); await file.sync(); } finally { await file.close(); }
      await fs.rename(temp, path);
      const folder = await fs.open(dir, 'r');
      try { await folder.sync(); } finally { await folder.close(); }
    } finally { await fs.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }
  async function runOnce() {
    latest = { checkedAt: new Date(now()).toISOString(), complete: false, aclPairs: 0, dictPairs: 0,
      missingFromDict: [], missingCount: 0, extraInDict: 0, inactiveOwners: [] };
    try { await fs.unlink(path); }
    catch (error) {
      if (error.code !== 'ENOENT') logger?.warn({ code: 'ACL_AUDIT_CLEAR_FAILED' }, '이전 공유 사전 감사 결과를 지우지 못했어요.');
    }
    const acl = new Set(), dict = new Set(), inactiveOwners = new Set();
    let complete = true, owners = [];
    try {
      const boxes = await mailcow.call(mailcow.createApiContext({ permission: 'read' }), 'GET', '/api/v1/get/mailbox/all');
      if (!Array.isArray(boxes)) throw new Error();
      for (const box of boxes) {
        const owner = normalize(box.username);
        if (!address(owner) || ![0, 1, 2, '0', '1', '2'].includes(box.active)) { complete = false; continue; }
        if (box.active === 0 || box.active === '0') { inactiveOwners.add(owner); continue; }
        owners.push(owner);
      }
    } catch { complete = false; }
    owners = [...new Set(owners)];
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, owners.length) }, async () => {
      while (cursor < owners.length && !stopped) {
        const owner = owners[cursor++];
        try {
          for (const row of await aclFolders.readOwned(owner)) {
            const grantee = normalize(row.id);
            if (normalize(row.user) === owner && address(grantee) && grantee !== owner) acl.add(JSON.stringify([grantee, owner]));
          }
        } catch { complete = false; }
      }
    }));
    try {
      if (!owners.length || stopped) throw new Error();
      for (const pair of await aclFolders.sharedPairs(owners[0])) {
        const [grantee, owner] = pair.map(normalize);
        if (grantee !== owner) dict.add(JSON.stringify([grantee, owner]));
      }
    } catch { complete = false; }
    if (stopped) return;
    const missing = [...acl].filter(pair => !dict.has(pair)).sort();
    const state = { checkedAt: new Date(now()).toISOString(), complete, aclPairs: acl.size, dictPairs: dict.size,
      missingFromDict: missing.slice(0, 50).map(JSON.parse), missingCount: missing.length, extraInDict: [...dict].filter(pair => !acl.has(pair)).length, inactiveOwners: [...inactiveOwners].sort() };
    latest = state;
    try { await write(state); }
    catch { logger?.warn({ code: 'ACL_AUDIT_SAVE_FAILED' }, '공유 사전 감사 결과를 저장하지 못했어요.'); }
    return state;
  }
  async function tick() {
    if (!enabled || stopped || running) return;
    const time = now(), local = new Date(time + KST), today = day(time);
    if (local.getUTCHours() * 60 + local.getUTCMinutes() < 270 || lastDay === today) return;
    running = true;
    try {
      const stored = await read();
      lastDay = today;
      if (stored && day(Date.parse(stored.checkedAt)) === today || stopped) return;
      return await runOnce();
    } catch { logger?.warn({ code: 'ACL_AUDIT_FAILED' }, '공유 사전 감사를 확인해 주세요.'); }
    finally { running = false; }
  }
  function start() {
    if (!enabled || stopped || timer !== null) return;
    timer = schedule(() => { void tick(); }, 60_000);
    timer.unref?.();
    void tick();
  }
  function stop() {
    stopped = true;
    if (timer !== null) cancel(timer);
    timer = null;
  }
  return { read, tick, start, stop };
}
