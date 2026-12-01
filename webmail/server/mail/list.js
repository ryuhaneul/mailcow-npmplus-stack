import { AppError } from '../errors.js';
import { randomUUID } from 'node:crypto';
import { decodeRef, assertUidValidity } from './ref.js';
import { allmail, listOptions, resolveListScope, sortUids, resolveCandidateSources, matchesFolderFilters, checkBudget } from './list-query.js';
export { listOptions } from './list-query.js';

const unavailable = () => new AppError(503, 'MAIL_UNAVAILABLE', '메일 서버에 연결할 수 없어요. 잠시 뒤 다시 시도해 주세요.');
const searchMissing = () => new AppError(404, 'SEARCH_JOB_NOT_FOUND', '검색 작업이 종료됐어요. 다시 검색해 주세요.');
const searchIdleMs = 10 * 60_000;
function attachment(headers) {
  const text = Buffer.isBuffer(headers) ? headers.toString('utf8') : headers ?? '';
  return /^content-type:\s*multipart\/mixed(?:\s*;|\s*$)/im.test(text.replace(/\r?\n[ \t]+/g, ' '));
}
function address(value) { return { name: value?.name ?? '', address: value?.address ?? '' }; }
export function item(message, source) {
  const date = new Date(message.internalDate);
  if (!Number.isFinite(date.getTime())) throw unavailable();
  const envelope = message.envelope ?? {};
  return {
    ref: source.ref, folder: source.path, folderName: source.path.split('/').at(-1),
    from: address(envelope.from?.[0]), to: (envelope.to ?? []).map(address), subject: envelope.subject ?? '',
    date: date.toISOString(), size: message.size, seen: message.flags?.has('\\Seen') ?? false,
    flagged: message.flags?.has('\\Flagged') ?? false, answered: message.flags?.has('\\Answered') ?? false,
    hasAttachment: attachment(message.headers),
  };
}

async function fetchMetadata(client, uids, { budget } = {}) {
  const fetched = new Map();
  if (!uids.length) return fetched;
  checkBudget(budget);
  for await (const message of client.fetch(uids.join(','), { envelope: true, flags: true, internalDate: true, size: true, headers: ['CONTENT-TYPE'] }, { uid: true })) fetched.set(message.uid, message);
  return fetched;
}

export function createListService({ imap, now = Date.now, searchNow = () => performance.now() }) {
  const sessions = new WeakMap();
  const searches = new Map();
  const invalidate = session => sessions.delete(session);
  async function messages(session, query = {}, { imap: listImap = imap, signal, onProgress } = {}) {
    const { page, pageSize } = listOptions(query);
    let mailbox;
    try {
      const options = await resolveListScope(session, query, { imap: listImap });
      mailbox = options.mailbox;
      return await listImap.withMailbox(session, mailbox, async client => {
        const key = JSON.stringify([mailbox, options.imap, options.filters]);
        let cache = sessions.get(session);
        if (!cache) { cache = new Map(); sessions.set(session, cache); }
        let result = cache.get(key);
        const validity = Number(client.mailbox.uidValidity);
        if (!result || now() - result.at >= 60000 || result.validity !== validity) {
          let uids = await sortUids(client, options.imap, options.searching, { onProgress });
          const originals = new Map();
          if (options.filters.length && mailbox === allmail) {
            for (let start = 0; start < uids.length; start += 1000) {
              const rows = await resolveCandidateSources(client, session, uids.slice(start, start + 1000), options, { now });
              for (const row of rows) originals.set(row.virtualUid, row);
            }
            uids = uids.filter(uid => originals.has(uid));
          } else if (!matchesFolderFilters(mailbox, options.filters)) uids = [];
          signal?.throwIfAborted();
          result = { at: now(), validity, uids, originals };
          for (const [oldKey, old] of cache) if (now() - old.at >= 60000) cache.delete(oldKey);
          cache.set(key, result);
        }
        const selected = result.uids.slice((page - 1) * pageSize, page * pageSize);
        if (!selected.length) return { total: result.uids.length, page, pageSize, items: [] };
        if (mailbox === allmail) {
          const missing = selected.filter(uid => !result.originals.has(uid));
          if (missing.length) for (const row of await resolveCandidateSources(client, session, missing, options, { now })) result.originals.set(row.virtualUid, row);
        }
        const fetched = await fetchMetadata(client, selected);
        const direct = mailbox === allmail ? null : new Map((await resolveCandidateSources(client, session, selected, options)).map(source => [source.uid, source]));
        const items = [];
        for (const uid of selected) {
          const message = fetched.get(uid);
          if (!message) continue; // 다른 IMAP 클라이언트가 그 사이 지운 메시지.
          const source = mailbox === allmail ? result.originals.get(uid) : direct.get(uid);
          if (!source) throw unavailable();
          items.push(item(message, source));
        }
        return { total: result.uids.length, page, pageSize, items };
      });
    } catch (error) {
      if (mailbox === allmail && (error.code === 'NotFound' || error.serverResponseCode === 'NONEXISTENT')) throw new AppError(503, 'ALLMAIL_UNAVAILABLE', '전체편지함을 사용할 수 없어요. 관리자에게 문의해 주세요.');
      if (error instanceof AppError) throw error;
      throw unavailable();
    }
  }
  function dropSearch(job) {
    if (searches.get(job.session.email) !== job) return;
    searches.delete(job.session.email);
    clearTimeout(job.timer);
    job.session.scanAbort?.signal.removeEventListener('abort', job.onSessionEnd);
    job.controller.abort();
  }
  function renewSearch(job) {
    clearTimeout(job.timer);
    job.expiresAt = searchNow() + searchIdleMs;
    job.timer = setTimeout(() => dropSearch(job), searchIdleMs);
    job.timer.unref?.();
  }
  function searchStatus(job) {
    return {
      jobId: job.id,
      state: 'running',
      elapsedMs: Math.floor(searchNow() - job.startedAt),
      indexing: job.indexing,
    };
  }
  function startSearch(session, query) {
    listOptions(query);
    if (session.scanAbort?.signal.aborted) throw new AppError(403, 'SESSION_EXPIRED', '로그인이 만료됐어요. 다시 로그인해 주세요.');
    const previous = searches.get(session.email);
    if (previous) dropSearch(previous);
    const controller = new AbortController(), { signal } = controller;
    const job = { id: randomUUID(), session, controller, startedAt: searchNow(), indexing: null };
    job.onSessionEnd = () => dropSearch(job);
    session.scanAbort?.signal.addEventListener('abort', job.onSessionEnd, { once: true });
    searches.set(session.email, job);
    renewSearch(job);
    void (async () => {
      try {
        job.result = await imap.withSearchConnection(session, signal, client => messages(session, query, {
          signal,
          onProgress: progress => { job.indexing = progress; },
          imap: {
            async withMailbox(_session, path, operation) {
              signal.throwIfAborted();
              const lock = await client.getMailboxLock(path);
              try {
                signal.throwIfAborted();
                return await operation(client);
              } finally { lock.release(); }
            },
          },
        }));
      } catch (error) { job.error = error; }
    })();
    return searchStatus(job);
  }
  function findSearch(session, id) {
    const job = searches.get(session.email);
    if (job?.session === session && job.id === id) {
      if (searchNow() < job.expiresAt) return job;
      dropSearch(job);
    }
    throw searchMissing();
  }
  function pollSearch(session, id) {
    const job = findSearch(session, id);
    if (job.error) throw job.error;
    if (job.result) return job.result;
    renewSearch(job);
    return searchStatus(job);
  }
  const cancelSearch = (session, id) => dropSearch(findSearch(session, id));
  async function metadata(session, refs, { budget } = {}) {
    const groups = new Map(), items = new Map();
    for (const token of refs) {
      const source = { ...decodeRef(token), ref: token };
      if (!groups.has(source.path)) groups.set(source.path, []);
      groups.get(source.path).push(source);
    }
    for (const [path, sources] of groups) {
      checkBudget(budget);
      try {
        await imap.withMailbox(session, path, async client => {
          for (const source of sources) assertUidValidity(client, source);
          const fetched = await fetchMetadata(client, sources.map(source => source.uid), { budget });
          for (const source of sources) {
            const message = fetched.get(source.uid);
            if (message) items.set(source.ref, item(message, source));
          }
        }, { budget });
      } catch (error) {
        if (error.code === 'NotFound' || error.serverResponseCode === 'NONEXISTENT') throw new AppError(409, 'STALE_REF', '메일함이 바뀌었어요. 화면을 새로 고쳐 주세요.');
        throw error;
      }
    }
    return refs.filter(ref => items.has(ref)).map(ref => items.get(ref));
  }
  return { messages, metadata, invalidate, startSearch, pollSearch, cancelSearch };
}
