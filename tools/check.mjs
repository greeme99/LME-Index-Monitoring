// Apps Script 소스 점검: 문법 검사 + 순수 함수 단위 테스트 (의존성 없음, node 20+)
// 실행: node tools/check.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const root = new URL('..', import.meta.url);
const codeGs = readFileSync(new URL('Code.gs', root), 'utf8');
const indexHtml = readFileSync(new URL('Index.html', root), 'utf8');
const inlineScripts = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
const appScript = inlineScripts[inlineScripts.length - 1];

function loadServer(overrides = {}) {
  const logs = [];
  const ctx = vm.createContext({
    Logger: { log: (m) => logs.push(String(m)) },
    Utilities: {
      formatDate: (d) => d.toISOString().slice(0, 10),
      sleep: () => {},
    },
    ...overrides,
  });
  vm.runInContext(codeGs, ctx, { filename: 'Code.gs' });
  return { ctx, logs };
}

function loadClient() {
  const ctx = vm.createContext({
    document: { readyState: 'loading', addEventListener() {}, getElementById() { return null; } },
    console,
  });
  vm.runInContext(appScript, ctx, { filename: 'Index.html' });
  return ctx;
}

test('Code.gs 문법', () => { new vm.Script(codeGs, { filename: 'Code.gs' }); });
test('Index.html 인라인 스크립트 문법', () => {
  assert.ok(inlineScripts.length >= 1);
  inlineScripts.forEach((s, i) => new vm.Script(s, { filename: `Index.html#script${i}` }));
});

test('buildDashboardPayload_: 금속별 결측이 있어도 날짜 순서로 정렬·정렬된 같은 길이 배열', () => {
  const { ctx } = loadServer();
  const headers = ['Date', '구리', '납', '환율(KRW/USD)', '빈열'];
  const rows = [
    ['2026-01-05', 9100, '', 1350, ''],
    [vm.runInContext("new Date('2026-01-02T00:00:00Z')", ctx), 9000, 2000, '', ''], // 시트의 날짜 셀(같은 실행 환경의 Date)
    ['2026.01.06', '', 2050, 1360, ''],
    ['', 1, 1, 1, ''],               // 날짜 없음 → 제외
    ['2026-01-05', 9150, 2010, 1355, ''], // 같은 날짜 → 마지막 줄 사용
  ];
  const out = JSON.parse(JSON.stringify(ctx.buildDashboardPayload_(headers, rows, 'UTC')));
  assert.deepEqual(out.dates, ['2026-01-02', '2026-01-05', '2026-01-06']);
  assert.deepEqual(out.series['구리'], [9000, 9150, null]);
  assert.deepEqual(out.series['납'], [2000, 2010, 2050]);
  assert.deepEqual(out.series['환율(KRW/USD)'], [null, 1355, 1360]);
  assert.equal(out.series['빈열'], undefined);
});

test('캐시: 100KB가 넘는 결과도 조각으로 저장·복원·삭제', () => {
  const { ctx } = loadServer();
  const store = new Map();
  const cache = {
    get: (k) => store.has(k) ? store.get(k) : null,
    getAll: (ks) => Object.fromEntries(ks.filter(k => store.has(k)).map(k => [k, store.get(k)])),
    putAll: (obj) => { for (const [k, v] of Object.entries(obj)) { assert.ok(v.length <= 50000); store.set(k, v); } },
    removeAll: (ks) => ks.forEach(k => store.delete(k)),
  };
  const big = 'x'.repeat(230000);
  ctx.cachePutLarge_(cache, 'k', big, 600);
  assert.equal(store.get('k'), '5');
  assert.equal(ctx.cacheGetLarge_(cache, 'k'), big);
  store.delete('k_2'); // 조각 하나가 만료되면 캐시 미스로 처리
  assert.equal(ctx.cacheGetLarge_(cache, 'k'), null);
  ctx.cacheRemoveLarge_(cache, 'k');
  assert.equal(store.size, 0);
});

test('fetchWithRetry_: 5xx는 3회까지 재시도, 4xx는 바로 반환', () => {
  let calls = 0;
  const codes = [503, 500, 200];
  const { ctx } = loadServer({
    UrlFetchApp: { fetch: () => { const c = codes[calls++]; return { getResponseCode: () => c }; } },
  });
  assert.equal(ctx.fetchWithRetry_('https://example.test').getResponseCode(), 200);
  assert.equal(calls, 3);

  calls = 0; codes.splice(0, 3, 404);
  assert.equal(ctx.fetchWithRetry_('https://example.test').getResponseCode(), 404);
  assert.equal(calls, 1);

  let thrown = 0;
  const { ctx: ctx2 } = loadServer({ UrlFetchApp: { fetch: () => { thrown++; throw new Error('timeout'); } } });
  assert.throws(() => ctx2.fetchWithRetry_('https://example.test'), /timeout/);
  assert.equal(thrown, 3);
});

test('화면: 예측 날짜는 주말을 건너뛴 영업일', () => {
  const ctx = loadClient();
  const days = ctx.nextBusinessDays('2026-12-24', 4); // 목
  assert.deepEqual(Array.from(days), ['2026-12-25', '2026-12-28', '2026-12-29', '2026-12-30']);
});

test('화면: 예측 모델이 숫자 30개를 돌려준다', () => {
  const ctx = loadClient();
  const data = Array.from({ length: 30 }, (_, i) => 9000 + i * 10);
  for (const m of ['lr', 'ma', 'des', 'tes']) {
    const p = ctx.getForecast(data, m, 30);
    assert.equal(p.length, 30, m);
    assert.ok(p.every(Number.isFinite), m);
  }
  const lr = ctx.getForecast(data, 'lr', 1)[0];
  assert.ok(Math.abs(lr - 9300) < 1e-6);
});

test('화면: 피어슨 상관계수', () => {
  const ctx = loadClient();
  assert.ok(Math.abs(ctx.getPearson([1, 2, 3, 4], [2, 4, 6, 8]) - 1) < 1e-12);
  assert.ok(Math.abs(ctx.getPearson([1, 2, 3, 4], [8, 6, 4, 2]) + 1) < 1e-12);
});
