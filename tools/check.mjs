// Apps Script 소스 점검: 문법 검사 + 순수 함수 단위 테스트 (의존성 없음, node 20+)
// 실행: node tools/check.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const root = new URL('..', import.meta.url);
// Apps Script는 프로젝트의 .gs 파일을 하나의 전역 범위로 읽는다. 같은 순서로 이어 붙여 검사한다.
const GS_FILES = ['Code.gs', 'DailyIF.gs'];
const codeGs = GS_FILES.map(f => readFileSync(new URL(f, root), 'utf8')).join('\n');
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
  vm.runInContext(codeGs, ctx, { filename: 'Code.gs+DailyIF.gs' });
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

test('Code.gs·DailyIF.gs 문법', () => {
  GS_FILES.forEach(f => new vm.Script(readFileSync(new URL(f, root), 'utf8'), { filename: f }));
  new vm.Script(codeGs, { filename: 'all.gs' });
});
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

test('화면: ML 예측 모델 3종이 양수 30개를 돌려준다', () => {
  const ctx = loadClient();
  // 잡음이 섞인 완만한 상승 + 주기 패턴(결정적)
  const data = Array.from({ length: 120 }, (_, i) => 9000 * Math.exp(0.001 * i) * (1 + 0.01 * Math.sin(i / 3)));
  for (const m of ['ridge', 'knn', 'krr']) {
    const p = ctx.getForecast(data, m, 30);
    assert.equal(p.length, 30, m);
    assert.ok(p.every(v => Number.isFinite(v) && v > 0), m);
    // 하루 변동 상한(±5%) 안에서 이어진다
    let prev = data[data.length - 1];
    for (const v of p) { assert.ok(Math.abs(Math.log(v / prev)) <= 0.05 + 1e-12, m); prev = v; }
    // 같은 입력이면 같은 결과(결정적)
    assert.deepEqual(Array.from(ctx.getForecast(data, m, 30)), Array.from(p), m);
  }
});

test('화면: 릿지 자기회귀는 일정한 상승률을 이어 간다', () => {
  const ctx = loadClient();
  const data = Array.from({ length: 60 }, (_, i) => 1000 * Math.exp(0.002 * i));
  const p = ctx.getForecast(data, 'ridge', 5);
  const expected = data[data.length - 1] * Math.exp(0.002 * 5);
  assert.ok(Math.abs(p[4] - expected) / expected < 1e-6, String(p[4]));
});

test('화면: k-NN은 반복되는 패턴의 다음 움직임을 따른다', () => {
  const ctx = loadClient();
  // 수익률이 +1%,+1%,-1%,-1% 를 반복 → 마지막 4일 뒤에 올 움직임을 맞혀야 한다
  const pattern = [0.01, 0.01, -0.01, -0.01];
  const data = [1000];
  for (let i = 0; i < 80; i++) data.push(data[data.length - 1] * Math.exp(pattern[i % 4]));
  const p = ctx.getForecast(data, 'knn', 4);
  const next = [80, 81, 82, 83].map(i => pattern[i % 4]);
  let price = data[data.length - 1];
  next.forEach((r, i) => { price *= Math.exp(r); assert.ok(Math.abs(p[i] - price) / price < 1e-3, `${i}: ${p[i]} vs ${price}`); });
});

test('화면: ML 모델은 데이터 공백 같은 큰 점프에 끌려가지 않는다', () => {
  const ctx = loadClient();
  const data = Array.from({ length: 100 }, (_, i) => 1000 * (1 + 0.005 * Math.sin(i)));
  data.push(data[data.length - 1] * 0.85); // 몇 달 건너뛴 뒤 -15%
  for (const m of ['ridge', 'knn', 'krr']) {
    const p = ctx.getForecast(data, m, 30);
    const last = data[data.length - 1];
    assert.ok(Math.abs(p[29] / last - 1) < 0.08, `${m}: ${p[29]} vs ${last}`);
  }
});

test('화면: ML 모델은 데이터가 적으면 이중 지수평활로 대신한다', () => {
  const ctx = loadClient();
  const data = [100, 101, 102, 103, 104, 105, 106, 107];
  for (const m of ['ridge', 'knn', 'krr']) {
    assert.deepEqual(Array.from(ctx.getForecast(data, m, 5)), Array.from(ctx.getForecast(data, 'des', 5)), m);
  }
});

test('화면: 피어슨 상관계수', () => {
  const ctx = loadClient();
  assert.ok(Math.abs(ctx.getPearson([1, 2, 3, 4], [2, 4, 6, 8]) - 1) < 1e-12);
  assert.ok(Math.abs(ctx.getPearson([1, 2, 3, 4], [8, 6, 4, 2]) + 1) < 1e-12);
});

// ---------- 2단계: 일일 시세·환율 연동 ----------
test('일일 연동: 직전 평일·수집 요일', () => {
  const { ctx } = loadServer();
  assert.equal(ctx.previousWeekdayKey_('2026-12-29'), '2026-12-28'); // 화 → 월
  assert.equal(ctx.previousWeekdayKey_('2026-12-28'), '2026-12-25'); // 월 → 금
  assert.equal(ctx.previousWeekdayKey_('2026-12-27'), '2026-12-25'); // 일 → 금
  assert.equal(ctx.previousWeekdayKey_('2027-01-01'), '2026-12-31');
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(d => ctx.isCollectDayKst_(d)), [false, false, true, true, true, true, true]);
  assert.equal(ctx.daysBetweenKeys_('2026-07-07', '2026-12-28'), 174);
});

test('일일 연동: Metals.Dev 응답 해석(LME 값 우선, 없으면 현물)', () => {
  const { ctx } = loadServer();
  const out = ctx.parseMetalsDev_({
    status: 'success', unit: 'mt', currency: 'USD',
    metals: { copper: 11800.123, lme_copper: 11850, lead: 2010, zinc: 3100, nickel: 15200, aluminum: 2900, gold: 4000 },
    currencies: { KRW: 0.00068 }, timestamps: { metal: '2026-12-28T00:00:00Z' },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(out.values)), { '구리': 11850, '납': 2010, '아연': 3100, '니켈': 15200, '알루미늄': 2900 });
  assert.throws(() => ctx.parseMetalsDev_({ status: 'failure', error_code: 1101, error_message: 'Unauthorized.' }), /1101 Unauthorized/);
  assert.throws(() => ctx.parseMetalsDev_({ status: 'success', unit: 'toz', metals: {} }), /톤/);
});

test('일일 연동: 주석 파운드→톤 환산과 OilPriceAPI 응답 모양', () => {
  const { ctx } = loadServer();
  assert.equal(ctx.tinToUsdPerMt_(15, 'lb'), 33069.34);
  assert.equal(ctx.tinToUsdPerMt_(33000, 'metric_ton'), 33000);
  assert.equal(ctx.tinToUsdPerMt_(15, 'troy_ounce'), null);
  assert.equal(ctx.tinToUsdPerMt_('', 'lb'), null);
  assert.equal(ctx.parseOilPriceTin_({ status: 'success', data: { code: 'TIN_USD', price: 15, unit: 'lb' } }), 33069.34);
  assert.equal(ctx.parseOilPriceTin_({ data: { prices: [{ code: 'COPPER_USD', price: 5 }, { code: 'TIN_USD', price: 15, unit: 'lb' }] } }), 33069.34);
  assert.equal(ctx.parseOilPriceTin_({ data: { TIN_USD: { price: 15 } } }), 33069.34);
  assert.equal(ctx.parseOilPriceTin_({ data: null }), null);
});

test('일일 연동: 환율 값 방향 판별과 행 합치기', () => {
  const { ctx } = loadServer();
  assert.equal(ctx.usdKrwFromCurrencies_({ KRW: 0.000680 }), 1470.6);
  assert.equal(ctx.usdKrwFromCurrencies_({ KRW: 1452.34 }), 1452.3);
  assert.equal(ctx.usdKrwFromCurrencies_({ KRW: 0.07701 }), null); // 범위 밖이면 쓰지 않음
  const H = ['Date', '구리', '주석', '환율(KRW/USD)'];
  assert.deepEqual(Array.from(ctx.mergeDailyRow_(H, ['2026-12-25', 1, 2, 3], '2026-12-25', { '구리': 9, '주석': null })), ['2026-12-25', 9, 2, 3]);
  assert.deepEqual(Array.from(ctx.mergeDailyRow_(H, null, '2026-12-28', { '환율(KRW/USD)': 1450 })), ['2026-12-28', '', '', 1450]);
});

test('일일 연동: 키 값은 로그와 오류에서 가린다', () => {
  const { ctx } = loadServer();
  assert.equal(ctx.redactSecrets_('GET https://api.metals.dev/v1/latest?api_key=ABC123&currency=USD'), 'GET https://api.metals.dev/v1/latest?api_key=***&currency=USD');
  assert.equal(ctx.redactSecrets_('Authorization: Token abc.DEF-1'), 'Authorization: Token ***');
});

function fakeSheet(rows) {
  const data = rows.map(r => r.slice());
  return {
    data,
    getLastRow: () => data.length,
    getLastColumn: () => data[0].length,
    appendRow: (r) => data.push(r.slice()),
    insertSheet: null,
    getRange(row, col, nRows = 1, nCols = 1) {
      return {
        getValues: () => data.slice(row - 1, row - 1 + nRows).map(r => r.slice(col - 1, col - 1 + nCols)),
        setValues: (vals) => vals.forEach((v, i) => { data[row - 1 + i] = data[row - 1 + i] || []; v.forEach((x, j) => { data[row - 1 + i][col - 1 + j] = x; }); }),
        sort: () => { const body = data.splice(row - 1, nRows); body.sort((a, b) => String(a[0]).localeCompare(String(b[0]))); data.splice(row - 1, 0, ...body); },
      };
    },
    deleteRows: (start, n) => data.splice(start - 1, n),
  };
}

function loadDaily({ props, responses, now = '2026-12-29T00:30:00Z', dataRows }) {
  const sheets = {
    Data: fakeSheet(dataRows || [['Date', '구리', '납', '아연', '니켈', '알루미늄', '주석', '환율(KRW/USD)'],
      ['2026-12-23', 1, 1, 1, 1, 1, 1, 1], ['2026-12-24', 1, 1, 1, 1, 1, 1, 1]]),
  };
  const fetched = [];
  const mails = [];
  const { ctx } = loadServer({
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] || null }) },
    UrlFetchApp: {
      fetch: (url, opts) => {
        fetched.push({ url, opts });
        const hit = responses.find(r => url.includes(r.match));
        if (!hit) throw new Error('unexpected ' + url);
        return { getResponseCode: () => hit.code || 200, getContentText: () => JSON.stringify(hit.body) };
      },
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({
        getSheetByName: (n) => sheets[n] || null,
        insertSheet: (n) => (sheets[n] = fakeSheet([])),
      }),
    },
    Session: { getScriptTimeZone: () => 'UTC' },
    CacheService: { getScriptCache: () => ({ get: () => null, removeAll: () => {} }) },
    MailApp: { sendEmail: (m) => mails.push(m) },
    Utilities: {
      sleep: () => {},
      formatDate: (d, tz, fmt) => {
        const t = new Date(d.getTime() + (tz === 'Asia/Seoul' ? 9 * 3600000 : 0));
        if (fmt === 'u') return String(((t.getUTCDay() + 6) % 7) + 1);
        if (fmt === 'yyyy-MM-dd HH:mm:ss') return t.toISOString().slice(0, 19).replace('T', ' ');
        return t.toISOString().slice(0, 10);
      },
    },
  });
  ctx.Date = Date;
  vm.runInContext(`Date = class extends Date { constructor(...a) { super(...(a.length ? a : [${JSON.stringify(now)}])); } static now() { return new Date().getTime(); } }`, ctx);
  return { ctx, sheets, fetched, mails };
}

const MD_OK = { match: 'api.metals.dev', body: { status: 'success', unit: 'mt', currency: 'USD', metals: { copper: 11800, lead: 2000, zinc: 3100, nickel: 15000, aluminum: 2900 }, currencies: { KRW: 0.00069 } } };
const TIN_OK = { match: 'oilpriceapi', body: { status: 'success', data: { code: 'TIN_USD', price: 15, unit: 'lb' } } };

test('일일 연동: 화요일 아침 실행 → 월요일 행 추가, 키는 로그에 남지 않음', () => {
  const { ctx, sheets, fetched } = loadDaily({ props: { METALS_DEV_API_KEY: 'SECRET1', OILPRICE_API_TOKEN: 'SECRET2' }, responses: [MD_OK, TIN_OK] });
  assert.equal(ctx.fetchDailyMarketData(), '2026-12-28 추가');
  const last = sheets.Data.data[sheets.Data.data.length - 1];
  assert.deepEqual(last, ['2026-12-28', 11800, 2000, 3100, 15000, 2900, 33069.34, 1449.3]);
  assert.equal(fetched[1].opts.headers.Authorization, 'Token SECRET2');
  const log = sheets.IF_Log.data;
  assert.equal(log[1][1], 'WARN'); // BOK 키가 없어 Metals.Dev 환율 사용
  assert.ok(!JSON.stringify(log).includes('SECRET'));
  // 같은 날 다시 실행하면 행을 늘리지 않고 갱신
  assert.equal(ctx.runDailyFetchNow(), '2026-12-28 갱신');
  assert.equal(sheets.Data.data.length, 4);
});

test('일일 연동: 일·월 아침은 건너뛰고, 키가 없거나 실패하면 FAIL 기록 후 오류', () => {
  const mon = loadDaily({ props: {}, responses: [], now: '2026-12-28T00:30:00Z' });
  assert.equal(mon.ctx.fetchDailyMarketData(), '건너뜀');
  assert.equal(mon.fetched.length, 0);

  const noKey = loadDaily({ props: {}, responses: [] });
  assert.throws(() => noKey.ctx.runDailyFetchNow(), /METALS_DEV_API_KEY/);
  assert.equal(noKey.sheets.IF_Log.data[1][1], 'FAIL');

  const bad = loadDaily({ props: { METALS_DEV_API_KEY: 'SECRET1' }, responses: [{ match: 'api.metals.dev', code: 401, body: { status: 'failure', error_code: 1101, error_message: 'Unauthorized.' } }] });
  assert.throws(() => bad.ctx.runDailyFetchNow(), /Metals\.Dev HTTP 401 Unauthorized/);
  assert.equal(bad.sheets.Data.data.length, 3);
});

test('일일 연동: 주석 실패여도 5종은 저장, 오래 비었던 뒤 첫 값은 급등락 메일 생략', () => {
  const { ctx, sheets, mails } = loadDaily({
    props: { METALS_DEV_API_KEY: 'K', OILPRICE_API_TOKEN: 'T' },
    responses: [MD_OK, { match: 'oilpriceapi', code: 429, body: { error: 'rate limit' } }],
    dataRows: [['Date', '구리', '납', '아연', '니켈', '알루미늄', '주석', '환율(KRW/USD)'],
      ...Array.from({ length: 40 }, (_, i) => [`2026-05-${String(i % 28 + 1).padStart(2, '0')}`, 5000, 1000, 1000, 1000, 1000, 1000, 1300]).slice(0, 28),
      ['2026-07-07', 5000, 1000, 1000, 1000, 1000, 1000, 1300]],
  });
  ctx.runDailyFetchNow();
  const last = sheets.Data.data[sheets.Data.data.length - 1];
  assert.equal(last[6], '');
  assert.equal(last[1], 11800);
  assert.ok(sheets.IF_Log.data[1][3].includes('주석 실패'));
  assert.equal(mails.length, 0);
});

test('그래프: 배경 환율은 1200~1700 고정 크기의 숨은 축, 최대·중간·최저 표시', () => {
  const ctx = loadClient();
  const axis = vm.runInContext('RATE_BG_AXIS', ctx);
  assert.equal(axis.min, 1200);
  assert.equal(axis.max, 1700);
  assert.match(appScript, /y_rate: \{ type: 'linear', display: false, position: 'right', min: RATE_BG_AXIS\.min, max: RATE_BG_AXIS\.max \}/);
  assert.doesNotMatch(appScript, /RATE_AXIS\b/);
  const stats = ctx.rateStats_([1335.4, null, 1360, 1310, undefined]);
  assert.deepEqual({ ...stats }, { max: 1360, mid: 1335, min: 1310 });
  assert.equal(ctx.rateStats_([null, null]), null);
  assert.equal(ctx.rateStats_(undefined), null);
  // 그리기: y_rate 축 위치에 점선 3개와 값 3개를 쓴다
  const texts = [];
  const fake = { save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, setLineDash() {}, fillText: (t) => texts.push(t) };
  const chart = { ctx: fake, chartArea: { left: 0, right: 100, top: 0, bottom: 100 }, scales: { y_rate: { getPixelForValue: (v) => 1700 - v } } };
  vm.runInContext('rateMarkerPlugin_', ctx).afterDatasetsDraw(chart, {}, { stats });
  assert.equal(texts.length, 3);
  assert.ok(texts[0].includes('최대') && texts[0].includes('1,360'));
  assert.ok(texts[1].includes('중간') && texts[1].includes('1,335'));
  assert.ok(texts[2].includes('최저') && texts[2].includes('1,310'));
  // 통계가 없으면 아무것도 그리지 않는다
  vm.runInContext('rateMarkerPlugin_', ctx).afterDatasetsDraw(chart, {}, { stats: null });
  assert.equal(texts.length, 3);
});

test('그래프: 조회 기간은 달력 기준 1·3·6개월·전체·직접 입력(개월)', () => {
  assert.match(indexHtml, /<option value="1">최근 1개월<\/option>/);
  assert.match(indexHtml, /<option value="3" selected>최근 3개월<\/option>/);
  assert.match(indexHtml, /<option value="6">최근 6개월<\/option>/);
  assert.match(indexHtml, /<option value="custom">기타 \(직접 입력\)<\/option>/);
  assert.match(indexHtml, /id="trendRangeCustom" type="number"/);
  assert.doesNotMatch(indexHtml, /최근 2주|최근 2개월/);
  const ctx = loadClient();
  const dates = ['2026-06-30', '2026-09-28', '2026-09-29', '2026-11-27', '2026-11-30', '2026-12-28'];
  assert.equal(ctx.rangeStartIdx_(dates, 0), 0);
  assert.equal(ctx.rangeStartIdx_(dates, 1), 4);   // 11-28 이후 → 11-30
  assert.equal(ctx.rangeStartIdx_(dates, 3), 1);   // 컷 09-28, 같은 날 포함
  assert.equal(ctx.rangeStartIdx_(dates, 120), 0);
  assert.equal(ctx.rangeStartIdx_(['2026-03-31', '2026-03-02', '2026-03-31'].sort(), 1), 0); // 2월 말일 컷
  assert.equal(ctx.rangeStartIdx_(['2026-12-01', '2026-12-28'], 1), 0); // 최소 2개 점
  // 직접 입력: 범위 밖 값은 1~120으로
  const vals = { trendRange: 'custom', trendRangeCustom: '0' };
  ctx.document.getElementById = (id) => ({ value: vals[id] });
  assert.equal(ctx.trendRangeMonths_(), 1);
  vals.trendRangeCustom = '999'; assert.equal(ctx.trendRangeMonths_(), 120);
  vals.trendRangeCustom = '9'; assert.equal(ctx.trendRangeMonths_(), 9);
  vals.trendRange = '6'; assert.equal(ctx.trendRangeMonths_(), 6);
  vals.trendRange = '0'; assert.equal(ctx.trendRangeMonths_(), 0);
});

test('그래프: 통합 트렌드 모니터 기본값은 릿지 자기회귀·최근 3개월', () => {
  const sel = (id) => indexHtml.match(new RegExp('<select id="' + id + '"[\\s\\S]*?</select>'))[0];
  const picked = (id) => [...sel(id).matchAll(/<option value="([^"]+)" selected>/g)].map(m => m[1]);
  assert.deepEqual(picked('forecastModel'), ['ridge']);
  assert.deepEqual(picked('trendRange'), ['3']);
});
