import { createActionService } from '../mail/actions.js';
import { createScopedActionService } from '../mail/scoped-actions.js';
import { AppError, safeStatus } from '../errors.js';
import { finished } from 'node:stream/promises';

export default async function messageRoutes(app, { service, reader }) {
  const actions = createActionService({ imap: app.imap });
  const scoped = createScopedActionService({ imap: app.imap });
  let searchOrder = 0;
  const pendingStarts = new Set();
  const latestStarts = new Map();
  app.decorateRequest('searchOrder', 0);
  async function trackSearchStart(request) {
    // Stamp arrivals before asynchronous session and OTP checks.
    const order = ++searchOrder;
    request.searchOrder = order;
    pendingStarts.add(order);
  }
  function finishSearchStart(request) {
    const wasOldest = pendingStarts.values().next().value === request.searchOrder;
    pendingStarts.delete(request.searchOrder);
    if (!wasOldest) return;
    const oldest = pendingStarts.values().next().value;
    // Keep account order only while an older request can still reach the handler.
    for (const [email, order] of latestStarts) {
      if (oldest === undefined || order <= oldest) latestStarts.delete(email);
    }
  }
  async function scopedResponse(reply, operation) {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof AppError && error.detail) {
        return reply.code(safeStatus(error.statusCode, app.log)).send({
          error: { code: error.code, message: error.message, detail: error.detail },
        });
      }
      throw error;
    }
  }
  app.post('/api/messages/selections', (request, reply) =>
    scopedResponse(reply, () => scoped.prepare(request.session, request.body)));
  app.post('/api/messages/actions/scope', (request, reply) => scopedResponse(reply, async () => {
    try {
      return await scoped.execute(request.session, request.body);
    } finally {
      service.invalidate(request.session);
    }
  }));
  app.get('/api/messages/selections/:id/failed', (request, reply) =>
    scopedResponse(reply, () => scoped.failures(request.session, request.params.id, request.query)));
  app.post('/api/messages/actions', async request => {
    const result = await actions.run(request.session, request.body);
    service.invalidate(request.session);
    return result;
  });
  app.get('/api/messages', request => {
    if (typeof request.query.q === 'string' && request.query.q.trim()) {
      throw new AppError(400, 'SEARCH_START_REQUIRED', '검색을 시작하는 요청을 다시 보내 주세요.');
    }
    return service.messages(request.session, request.query);
  });
  app.post('/api/messages', {
    onRequest: trackSearchStart,
    onError: async request => finishSearchStart(request),
    onRequestAbort: async request => finishSearchStart(request),
  }, (request, reply) => {
    const { searchOrder, session, query } = request;
    try {
      if (!pendingStarts.has(searchOrder) || searchOrder < (latestStarts.get(session.email) ?? 0)) {
        throw new AppError(409, 'SEARCH_SUPERSEDED', '새 검색이 이미 시작됐어요.');
      }
      if (typeof query.q !== 'string' || !query.q.trim()) {
        throw new AppError(400, 'SEARCH_QUERY_INVALID', '검색어 형식을 확인해 주세요.');
      }
      const job = service.startSearch(session, query);
      latestStarts.set(session.email, searchOrder);
      return reply.code(202).send(job);
    } finally {
      finishSearchStart(request);
    }
  });
  app.get('/api/messages/search-jobs/:id', request => service.pollSearch(request.session, request.params.id));
  app.delete('/api/messages/search-jobs/:id', (request, reply) => {
    service.cancelSearch(request.session, request.params.id);
    return reply.code(204).send();
  });
  app.get('/api/messages/:ref', request => reader.read(request.session, request.params.ref, request.query));
  app.get('/api/messages/:ref/parts/:partId', async (request, reply) => {
    await reader.part(request.session, request.params.ref, request.params.partId, request.query, async (stream, headers) => {
      const abort = () => { if (!stream.readableEnded) stream.destroy(); };
      reply.raw.once('close', abort);
      const complete = finished(stream, { cleanup: true });
      reply.headers(headers).send(stream);
      try { await complete; } finally { reply.raw.off('close', abort); }
    });
    return reply;
  });
}
