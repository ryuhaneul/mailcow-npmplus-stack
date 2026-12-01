import { test } from 'node:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import preact from '@preact/preset-vite';
import { chromium, expect } from '@playwright/test';
import { createFakeApi } from '../../web/dev/fake-api.js';

await test('search progress appears in the mail list and is replaced by search results', async t => {
  const fake = createFakeApi({ authenticated: true });
  const cacheDir = await mkdtemp(join(tmpdir(), 'webmail-search-job-vite-'));
  const server = await createServer({
    configFile: false, cacheDir, root: fileURLToPath(new URL('../../web', import.meta.url)), logLevel: 'error',
    plugins: [preact(), { name: 'search-job-test-api', configureServer(server) { server.middlewares.use(fake.middleware); } }],
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  t.after(async () => {
    fake.close();
    await server.close();
    await rm(cacheDir, { recursive: true, force: true });
  });
  const browser = await chromium.launch({
    headless: true, args: ['--no-sandbox'],
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}),
  });
  t.after(() => browser.close());
  const captures = process.env.SEARCH_JOB_CAPTURE_DIR;
  if (captures) await mkdir(captures, { recursive: true });
  const result = { ...fake.state.mail[0], subject: '합성 검색 결과' };
  for (const width of [1280, 768, 375]) {
    await t.test(String(width), async () => {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      try {
        const progress = { jobId: 'browser-test-job', state: 'running', elapsedMs: 0, indexing: null };
        let indexing = false, finish = false;
        await page.route(url => url.pathname === '/api/messages' && url.searchParams.get('q') === 'fixture',
          route => {
            expect(route.request().method()).toBe('POST');
            return route.fulfill({ status: 202, json: progress });
          });
        await page.route('**/api/messages/search-jobs/browser-test-job', route => route.fulfill({ json: finish
          ? { total: 1, page: 1, pageSize: 50, items: [result] }
          : indexing ? { ...progress, elapsedMs: 2000, indexing: { percent: 34, etaSeconds: 127 } } : progress,
        }));
        await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/#inbox`);
        await expect(page.locator('.mailview .scroll')).toHaveAttribute('aria-busy', 'false', { timeout: 15000 });
        await page.evaluate(() => { location.hash = 'search/fixture'; });
        const status = page.locator('.list li[role="status"]');
        await expect(status).toHaveText('메일 검색 중… (0초 경과)', { timeout: 10000 });
        indexing = true;
        await expect(status).toHaveText('메일함 검색 색인을 만드는 중… 34% · 남은 시간 약 2:07');
        if (captures) await page.screenshot({ path: `${captures}/progress-${width}.png` });
        finish = true;
        await expect(page.locator('.list').getByText(result.subject)).toBeVisible();
        await expect(status).toHaveCount(0);
        if (captures) await page.screenshot({ path: `${captures}/results-${width}.png` });
      } finally {
        await page.close();
      }
    });
  }
});
