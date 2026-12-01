import { ImapFlow } from 'imapflow';
import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { checkServerIdentity } from 'node:tls';
import { AppError } from '../errors.js';
import { decodeRef, assertUidValidity } from './ref.js';

export function mailTlsOptions(config) {
  const options = { servername: config.mailTlsServername, rejectUnauthorized: true };
  if (config.mailTlsMode === 'pin') {
    const pem = readFileSync(config.mailTlsPinFile);
    const pin = new X509Certificate(pem).fingerprint256;
    options.ca = pem;
    options.checkServerIdentity = (name, cert) => {
      const nameError = checkServerIdentity(name, cert);
      if (nameError) return nameError;
      if (cert.fingerprint256 !== pin) return new Error('메일 서버 인증서가 고정한 인증서와 다릅니다.');
    };
  } else if (config.mailTlsMode !== 'verify') {
    throw new Error('메일 서버 TLS 모드를 확인해 주세요.');
  }
  return options;
}

const unavailable = () => new AppError(503, 'MAIL_UNAVAILABLE', '메일 서버에 연결할 수 없어요. 잠시 뒤 다시 시도해 주세요.');
const budgetExhausted = () => Object.assign(unavailable(), { budgetExhausted: true });
const expired = () => new AppError(403, 'SESSION_EXPIRED', '로그인이 만료됐어요. 다시 로그인해 주세요.');
const authRejected = error => error?.authenticationFailed === true || error?.code === 'AUTH_FAILED';

function deadline(promise, ms, client) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      client.close();
      reject(unavailable());
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// The caller supplies one monotonic request budget, shared across all mailboxes.
async function budgetDeadline(operation, maximumMs, budget, onTimeout = () => {}, deferTimeout = () => false) {
  const remaining = budget.remainingMs();
  if (remaining <= 0) throw budgetExhausted();
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      // A sent mutation retains its lock until ACK, transport failure or its own cap.
      if (deferTimeout()) return;
      onTimeout();
      reject(remaining <= maximumMs ? budgetExhausted() : unavailable());
    }, Math.min(maximumMs, remaining));
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      if (budget.remainingMs() <= 0) throw budgetExhausted();
      return operation();
    }), timeout]);
  } finally { clearTimeout(timer); }
}

export function createImapPool({ config, destroySession, clientFactory = options => new ImapFlow(options), logger }) {
  const resources = new WeakMap();
  const delays = [5000, 10000, 30000, 60000];

  async function connect(credentials, watching, onClient, budget) {
    if (budget && budget.remainingMs() <= 0) throw budgetExhausted();
    const client = clientFactory({
      host: config.imapHost, port: config.imapPort, secure: true,
      servername: config.mailTlsServername, tls: mailTlsOptions(config),
      auth: { user: credentials.email, pass: credentials.password.toString('utf8') },
      clientInfo: { name: 'mailstack-webmail', 'x-originating-ip': credentials.ip },
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 60000,
      disableAutoIdle: !watching, logger: false, emitLogs: false, logRaw: false,
    });
    client.on('error', () => {});
    onClient?.(client);
    try {
      // Keep native connect/greeting at 10s; allow the 15s auth penalty + 2s failure delay below the 60s proxy limit.
      if (budget) await budgetDeadline(() => client.connect(), 40000, budget, () => client.close());
      else await deadline(client.connect(), 40000, client);
      return client;
    } catch (error) {
      client.close();
      throw error;
    } finally {
      // imapflow가 인증 문자열 사본을 연결 옵션에 계속 보관하지 않게 한다.
      if (client.options?.auth) client.options.auth.pass = '';
    }
  }

  async function closeState(state) {
    if (state.closed) return;
    state.closed = true;
    state.listeners.clear();
    clearTimeout(state.timer);
    state.monitor?.close();
    state.monitor = null;
    for (const client of state.fresh) client.close();
    state.fresh.clear();
    state.finishRefresh?.();
    const work = state.work;
    state.work = null;
    if (work) {
      try {
        if (work.usable) await deadline(work.logout(), 60000, work);
      } finally { work.close(); }
    }
  }

  async function verifyLogin(credentials) {
    const work = await connect(credentials, false);
    const state = { ...credentials, work, monitor: null, workPending: null, monitorPending: null, timer: null, attempt: 0, listeners: new Set(), fresh: new Set(), sharedOwners: null, workActive: 0, workRefresh: null, finishRefresh: null, closed: false };
    const connection = { logout: () => closeState(state) };
    resources.set(connection, state);
    return { name: credentials.email, connection };
  }
  function stateFor(session) {
    const state = resources.get(session.connection);
    if (!state || state.closed) throw expired();
    return state;
  }
  async function connectionFailure(error, session) {
    if (error?.budgetExhausted) throw error;
    if (authRejected(error)) {
      await destroySession(session, 'SESSION_EXPIRED');
      throw expired();
    }
    throw unavailable();
  }
  async function verifySessionLogin(session) {
    let verified;
    try {
      verified = await verifyLogin({ email: session.email, password: session.password, ip: session.ip });
    } catch (error) {
      return connectionFailure(error, session);
    }
    await verified.connection.logout();
  }
  async function workFor(session, state, budget) {
    if (state.work?.usable) return state.work;
    if (!state.workPending) {
      state.work?.close();
      state.workPending = (async () => {
        try {
          const client = await connect(state, false, client => { state.work = client; }, budget);
          if (state.closed) { client.close(); throw expired(); }
          return client;
        } catch (error) {
          if (state.closed) throw expired();
          return connectionFailure(error, session);
        } finally { state.workPending = null; }
      })();
    }
    return state.workPending;
  }
  function retireWork(state) {
    state.work?.close();
    state.work = null;
    const finish = state.finishRefresh;
    state.workRefresh = null;
    state.finishRefresh = null;
    finish?.();
  }
  function refreshShared(session, paths) {
    const state = stateFor(session);
    const owners = JSON.stringify([...new Set(paths.filter(path => path.startsWith('Shared/')).map(path => path.split('/')[1]))].sort());
    if (state.sharedOwners === owners) return;
    state.sharedOwners = owners;
    if (state.workActive) {
      if (!state.workRefresh) state.workRefresh = new Promise(resolve => { state.finishRefresh = resolve; });
    } else retireWork(state);
    clearTimeout(state.timer);
    state.timer = null;
    state.attempt = 0;
    state.monitor?.close();
    state.monitor = null;
    scheduleMonitor(session, state);
  }
  async function withFreshConnection(session, operation) {
    const state = stateFor(session);
    let client;
    try {
      client = await connect(state, false, value => { client = value; state.fresh.add(value); });
      if (state.closed) throw expired();
      const result = await deadline(Promise.resolve().then(() => operation(client)), 60000, client);
      if (state.closed) throw expired();
      return result;
    } catch (error) {
      if (state.closed) throw expired();
      if (authRejected(error)) return connectionFailure(error, session);
      if (!(error instanceof AppError)) throw unavailable();
      throw error;
    } finally {
      if (client) {
        try { if (client.usable) await deadline(client.logout(), 60000, client); } catch { /* The request has already completed. */ }
        finally { client.close(); state.fresh.delete(client); }
      }
    }
  }
  async function withSearchConnection(session, signal, operation) {
    const state = stateFor(session);
    let client;
    const cancel = () => client?.close();
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      client = await connect(state, false, value => { client = value; state.fresh.add(value); });
      signal.throwIfAborted();
      if (state.closed) throw expired();
      // A silent SORT can outlast the normal IMAP timeout. The job owns this socket.
      client.socket?.setTimeout(0);
      return await operation(client);
    } catch (error) {
      if (state.closed) throw expired();
      if (!signal.aborted && authRejected(error)) return connectionFailure(error, session);
      throw error instanceof AppError ? error : unavailable();
    } finally {
      signal.removeEventListener('abort', cancel);
      if (client) {
        client.close();
        state.fresh.delete(client);
      }
    }
  }
  async function withMailbox(session, path, operation, options = {}) {
    const state = stateFor(session);
    while (state.workRefresh && !state.closed) {
      if (options.budget) await budgetDeadline(() => state.workRefresh, Infinity, options.budget);
      else await state.workRefresh;
    }
    if (state.closed) throw expired();
    state.workActive++;
    let client, lock;
    try {
      if (options.budget) return await withBudgetMailbox(session, state, path, operation, options);
      client = await workFor(session, state);
      lock = await client.getMailboxLock(path, { ...options, acquireTimeout: 60000 });
      return await deadline(Promise.resolve().then(() => operation(client)), 60000, client);
    } catch (error) {
      if (authRejected(error)) return connectionFailure(error, session);
      if (client && !client.usable && !(error instanceof AppError)) throw unavailable();
      throw error;
    } finally {
      lock?.release();
      state.workActive--;
      if (!state.workActive && state.workRefresh) retireWork(state);
    }
  }

  async function withBudgetMailbox(session, state, path, operation, { budget, mutation, ...lockOptions }) {
    // Waiting for another caller's reconnect or lock must not close its connection.
    const client = await budgetDeadline(() => workFor(session, state, budget), Infinity, budget);
    let lock;
    let cancelled = false;
    try {
      await budgetDeadline(async () => {
        const acquired = await client.getMailboxLock(path, {
          ...lockOptions, acquireTimeout: Math.min(60000, budget.remainingMs()),
        });
        if (cancelled || budget.remainingMs() <= 0) {
          acquired.release();
          throw budgetExhausted();
        }
        lock = acquired;
      }, 60000, budget, () => { cancelled = true; });
      return await budgetDeadline(() => operation(client), 60000, budget, () => client.close(), () => mutation?.active === true);
    } catch (error) {
      if (authRejected(error)) return connectionFailure(error, session);
      if (!client.usable && !(error instanceof AppError)) throw unavailable();
      throw error;
    } finally {
      cancelled = true;
      lock?.release();
    }
  }

  function withRef(session, token, operation) {
    const ref = decodeRef(token);
    return withMailbox(session, ref.path, client => {
      assertUidValidity(client, ref);
      return operation(client, ref);
    });
  }

  function scheduleMonitor(session, state) {
    if (state.closed || !state.listeners.size || state.timer) return;
    const delay = delays[Math.min(state.attempt++, delays.length - 1)];
    state.timer = setTimeout(() => {
      state.timer = null;
      startMonitor(session, state);
    }, delay);
    state.timer.unref?.();
  }
  function startMonitor(session, state) {
    if (state.closed || !state.listeners.size || state.monitorPending || state.monitor?.usable) return;
    state.monitorPending = (async () => {
      try {
        const client = await connect(state, true, client => { state.monitor = client; });
        if (state.closed || !state.listeners.size || state.monitor !== client) { client.close(); return; }
        await deadline(client.mailboxOpen('INBOX', { readOnly: true }), 60000, client);
        if (state.closed || !state.listeners.size || state.monitor !== client) { client.close(); return; }
        state.attempt = 0;
        for (const type of ['exists', 'flags', 'expunge']) {
          client.on(type, event => {
            for (const listener of state.listeners) {
              try { listener({ ...event, type }); } catch {
                logger?.error({ code: 'IMAP_EVENT_HANDLER' }, '메일 알림 처리에 실패했습니다.');
              }
            }
          });
        }
        client.once('close', () => {
          if (state.monitor === client) state.monitor = null;
          scheduleMonitor(session, state);
        });
        client.idle().catch(() => { client.close(); });
      } catch (error) {
        state.monitor?.close();
        state.monitor = null;
        if (state.closed || !state.listeners.size) return;
        if (authRejected(error)) {
          await destroySession(session, 'SESSION_EXPIRED');
          return;
        }
        scheduleMonitor(session, state);
      } finally {
        state.monitorPending = null;
        if (!state.monitor?.usable) scheduleMonitor(session, state);
      }
    })();
  }
  function watch(session, listener) {
    const state = stateFor(session);
    state.listeners.add(listener);
    startMonitor(session, state);
    return () => {
      state.listeners.delete(listener);
      if (!state.listeners.size) {
        clearTimeout(state.timer);
        state.timer = null;
        state.attempt = 0;
        state.monitor?.close();
        state.monitor = null;
      }
    };
  }
  return { verifyLogin, verifySessionLogin, withMailbox, withRef, watch, withFreshConnection, withSearchConnection, refreshShared };
}
