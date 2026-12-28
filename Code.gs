const SHEET_NAME = 'Data';
// Phase 3: 환율 컬럼 추가
const HEADERS = ['Date', '구리', '납', '아연', '니켈', '알루미늄 합금', '주석', '환율(KRW/USD)'];

// Phase 3 알림 수신 대상 (고정 이메일)
const ALERT_EMAIL = 'greeme99@gmail.com';
const ANOMALY_THRESHOLD = 0.05; // ±5% 기준
const DASH_CACHE_KEY = 'lme_dash_v2';
const DASH_CACHE_SECONDS = 600; // 데이터는 일 1회 갱신이므로 10분 캐시로 충분
const CACHE_CHUNK_CHARS = 50000; // CacheService 값 1개 상한(100KB)보다 넉넉히 작게

/**
 * UrlFetchApp 호출을 최대 maxTries회 재시도한다(1초, 2초, 4초 대기).
 * 네트워크 예외, 429, 5xx 응답만 재시도하고 4xx 응답은 그대로 돌려준다.
 */
function fetchWithRetry_(url, options, maxTries) {
  const tries = maxTries || 3;
  const opts = Object.assign({ muteHttpExceptions: true }, options || {});
  let lastError = null;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = UrlFetchApp.fetch(url, opts);
      const code = res.getResponseCode();
      if (code !== 429 && code < 500) return res;
      lastError = new Error('HTTP ' + code);
    } catch (e) {
      lastError = e;
    }
    if (attempt < tries) {
      Logger.log('API 재시도 ' + attempt + '/' + (tries - 1) + ': ' + redactSecrets_(lastError));
      Utilities.sleep(1000 * Math.pow(2, attempt - 1));
    }
  }
  throw lastError;
}

function doGet(e) {
  // ?format=json 이면 대시보드와 같은 날짜 정렬 데이터를 JSON으로 돌려준다(다른 도구 연동용)
  if (e && e.parameter && e.parameter.format === 'json') {
    return ContentService.createTextOutput(getDashboardData()).setMimeType(ContentService.MimeType.JSON);
  }
  const possibleNames = ['Index', 'index', 'Index.html', 'index.html'];
  let htmlOutput;
  for (let i = 0; i < possibleNames.length; i++) {
    try { htmlOutput = HtmlService.createHtmlOutputFromFile(possibleNames[i]); break; } catch(err) { continue; }
  }
  if (!htmlOutput) {
    return HtmlService.createHtmlOutput('<h1>오류: HTML 파일을 찾을 수 없습니다.</h1>');
  }
  return htmlOutput.setTitle('LME 비철금속 시세 분석 랩').addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * [Phase 3] 한국은행 ECOS 원/달러 환율 데이터 페치 헬퍼
 */
function getBOKExchangeRates(startDateStr, endDateStr) {
  const bokKey = PropertiesService.getScriptProperties().getProperty('BOK_API_KEY');
  const rateMap = {};
  
  if (!bokKey) {
    Logger.log('BOK_API_KEY가 등록되지 않아 환율 수집을 건너뜜');
    return rateMap;
  }
  
  const start = startDateStr.replace(/-/g, '');
  const end = endDateStr.replace(/-/g, '');
  const url = `https://ecos.bok.or.kr/api/StatisticSearch/${bokKey}/json/kr/1/1000/731Y001/D/${start}/${end}/0000001`;
  
  try {
    const res = fetchWithRetry_(url);
    if (res.getResponseCode() === 200) {
       const json = JSON.parse(res.getContentText());
       if (json.StatisticSearch && json.StatisticSearch.row) {
         json.StatisticSearch.row.forEach(r => {
            const dStr = r.TIME.substring(0,4) + '-' + r.TIME.substring(4,6) + '-' + r.TIME.substring(6,8);
            rateMap[dStr] = Number(r.DATA_VALUE);
         });
       }
    }
  } catch(e) {
    Logger.log('환율 API 에러: ' + e);
  }
  return rateMap;
}

/**
 * 이상 감지(Anomaly Detection) 메일 발송 모듈
 */
function checkAnomaliesAndAlert(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 32) return; 
  
  const dataRange = sheet.getRange(lastRow - 30, 2, 31, HEADERS.length - 1).getValues(); 
  const latestData = dataRange[dataRange.length - 1]; 
  const historyData = dataRange.slice(0, 30); 
  
  const anomalies = [];
  for (let c = 0; c < HEADERS.length - 1; c++) {
     const metricName = HEADERS[c + 1];
     if (metricName === '환율(KRW/USD)') continue; 
     
     const currentVal = Number(latestData[c]);
     if (!currentVal) continue;
     
     let sum = 0, count = 0;
     for (let r = 0; r < historyData.length; r++) {
         const hVal = Number(historyData[r][c]);
         if (hVal > 0) { sum += hVal; count++; }
     }
     if (count === 0) continue;
     
     const avg30 = sum / count;
     const diffRatio = (currentVal - avg30) / avg30;
     
     if (Math.abs(diffRatio) >= ANOMALY_THRESHOLD) {
         anomalies.push({ metal: metricName, price: currentVal, avg: avg30, ratio: diffRatio * 100 });
     }
  }
  
  if (anomalies.length > 0) {
      let bodyHtml = '<h2>🚨 LME 비철금속 가격 급등락 모니터링 경보</h2>';
      bodyHtml += '<p>최근 30일 평균 대비 <b>±5% 이상</b>의 거대한 변동이 발생했습니다.</p>';
      bodyHtml += '<table border="1" cellpadding="8" cellspacing="0" style="border-collapse: collapse; text-align: center; border-color: #ddd;">';
      bodyHtml += '<tr style="background:#f1f5f9; color:#333;"><th>지수 / 품목</th><th>당일 종가</th><th>30일 평균가</th><th>등락률</th></tr>';
      
      anomalies.forEach(a => {
         const color = a.ratio > 0 ? '#ef4444' : '#3b82f6';
         const sign = a.ratio > 0 ? '▲ 폭등' : '▼ 폭락';
         bodyHtml += '<tr><td><b>' + a.metal + '</b></td><td>$' + a.price.toLocaleString() + '</td><td>$' + Math.round(a.avg).toLocaleString() + '</td><td style="color:' + color + '; font-weight:bold;">' + a.ratio.toFixed(2) + '% (' + sign + ')</td></tr>';
      });
      bodyHtml += '</table>';
      
      try {
        MailApp.sendEmail({
           to: ALERT_EMAIL,
           subject: '[LME 긴급경보] 비철금속 시세 급등락 감지 (' + anomalies.length + '건)',
           htmlBody: bodyHtml
        });
        Logger.log('이상 감지: 이메일 경고 발송 완료.');
      } catch(e) {
        Logger.log('이메일 발송 실패: ' + e);
      }
  }
}

function testAnomalyEmail() {
  const bodyHtml = '<h2>🚨 [테스트] 이메일 발송 테스트</h2>';
  MailApp.sendEmail({
     to: ALERT_EMAIL,
     subject: '[LME 시스템 테스트] 이메일 발송 기능 확인',
     htmlBody: bodyHtml
  });
}

function fetchHistoricalLMEData() {
  const apiKey = PropertiesService.getScriptProperties().getProperty('API_KEY');
  if (!apiKey) { Logger.log('API_KEY 미등록'); return false; }
  
  const baseUrl = 'https://api.odcloud.kr/api/15151558/v1/uddi:e377eebd-ce29-4807-a362-90f4a0f5c486';
  let items = [];
  for (let page = 1; page <= 5; page++) {
    const url = baseUrl + '?serviceKey=' + apiKey + '&page=' + page + '&perPage=500&returnType=JSON';
    try {
      const res = fetchWithRetry_(url);
      if (res.getResponseCode() === 200) {
        const data = JSON.parse(res.getContentText()).data;
        if (data && data.length > 0) items = items.concat(data);
        else break;
      }
    } catch(e) { break; }
  }
  
  if (items.length === 0) return false;
  const groupedByDate = {};
  
  const nameMap = {
    '구리': '구리',
    '납': '납',
    '아연': '아연',
    '니켈': '니켈',
    '알루미늄': '알루미늄 합금',
    '주석': '주석'
  };

  items.forEach(itm => {
    let dStr = itm['조사일자'] || itm['공표일자'] || itm['일자'] || itm['고시일자'];
    if (!dStr) return;
    dStr = dStr.replace(/\./g, '-').split(' ')[0];

    const rawName = itm['물품분류이름'] || itm['품목명'] || itm['지수명'];
    if (!rawName) return;

    let matchedHeader = null;
    for (const [apiName, headerName] of Object.entries(nameMap)) {
      if (rawName.includes(apiName)) {
        matchedHeader = headerName;
        break;
      }
    }

    if (matchedHeader) {
      const price = Number(String(itm['종가'] || itm['가격'] || itm['지수값']).replace(/,/g, ''));
      if (!isNaN(price) && price > 0) {
        if (!groupedByDate[dStr]) groupedByDate[dStr] = {};
        groupedByDate[dStr][matchedHeader] = price;
      }
    }
  });
  
  return true;
}

function fetchPublicDataAPI() {
  const apiKey = PropertiesService.getScriptProperties().getProperty('API_KEY');
  if (!apiKey) {
    Logger.log('오류: API_KEY가 Script Properties에 등록되지 않았습니다.');
    return null;
  }
  
  // 조달청 비철금속 일일가격 (최신 시세 6종 제공)
  const url = 'https://api.odcloud.kr/api/15151558/v1/uddi:e377eebd-ce29-4807-a362-90f4a0f5c486?page=1&perPage=10&serviceKey=' + apiKey;
  
  try {
    Logger.log('공공데이터 API 호출 중...');
    const res = fetchWithRetry_(url);
    const responseCode = res.getResponseCode();
    
    if (responseCode === 200) {
      const json = JSON.parse(res.getContentText());
      const data = json.data;
      
      if (!data || data.length === 0) {
        Logger.log('API 응답에 데이터가 없습니다.');
        return null;
      }

      Logger.log('데이터 수신 성공: ' + data.length + '건 확인됨.');
      const grouped = {};
      
      if (!hasDatedLMEPayload(data)) {
        Logger.log('수집 중단: API 응답에 날짜 컬럼이 없습니다. 이 API는 1회성 6개 가격 파일이라 매일 LME 시계열 수집 용도로 사용할 수 없습니다.');
        logPublicDataSample(data);
        return null;
      }
      
      data.forEach(itm => {
        let dStr = getApiDate(itm);
        if (!dStr) return;
        dStr = dStr.replace(/\./g, '-').split(' ')[0];
        if (dStr.length < 10) return;

        const rawName = itm['물품분류이름'] || itm['품목명'] || itm['지수명'] || '';
        const matchedHeader = matchMetalName(rawName);
        
        if (matchedHeader) {
          const price = Number(String(itm['종가'] || itm['가격'] || itm['지수값']).replace(/,/g, ''));
          if (!isNaN(price) && price > 0) {
            if (!grouped[dStr]) grouped[dStr] = {};
            grouped[dStr][matchedHeader] = price;
            Logger.log(`매칭 성공: [${rawName}] -> [${matchedHeader}] (값: ${price})`);
          }
        } else {
          Logger.log(`매칭 대상 아님: [${rawName}]`);
        }
      });
      
      if (Object.keys(grouped).length > 0) {
        Logger.log('수집 및 매칭 완료');
        return grouped;
      }
    } else {
      Logger.log('API 응답 오류: ' + responseCode);
    }
  } catch(e) {
    Logger.log('호출 에러: ' + e);
  }
  return null;
}

function getApiDate(item) {
  return item['조사일자'] || item['공표일자'] || item['일자'] || item['고시일자'] || '';
}

function hasDatedLMEPayload(data) {
  return data.some(item => Boolean(getApiDate(item)));
}

function matchMetalName(rawName) {
  if (!rawName) return null;
  const normalized = String(rawName).replace(/\s/g, '');
  const exactMap = {
    '구리': '구리',
    '동': '구리',
    '납': '납',
    '연': '납',
    '아연': '아연',
    '전기아연': '아연',
    '아연괴': '아연',
    '니켈': '니켈',
    '알루미늄': '알루미늄 합금',
    '알루미늄합금': '알루미늄 합금',
    '주석': '주석'
  };
  if (exactMap[normalized]) return exactMap[normalized];

  const containsRules = [
    ['전기아연', '아연'],
    ['아연괴', '아연'],
    ['아연', '아연'],
    ['알루미늄', '알루미늄 합금'],
    ['구리', '구리'],
    ['니켈', '니켈'],
    ['주석', '주석'],
    ['납', '납']
  ];
  const found = containsRules.find(([keyword]) => normalized.includes(keyword));
  return found ? found[1] : null;
}

function logPublicDataSample(data) {
  const sample = data.slice(0, 6).map(item => {
    const name = item['물품분류이름'] || item['품목명'] || item['지수명'] || '';
    const price = item['종가'] || item['가격'] || item['지수값'] || '';
    return name + '=' + price;
  }).join(', ');
  Logger.log('현재 API 샘플: ' + sample);
}

function fetchLMEData() {
  // 공공데이터 API만 사용 (네이버 제거)
  const groupedByDate = fetchPublicDataAPI();
  
  if (!groupedByDate) {
    Logger.log('최종 금속 시세 수집 실패 (공공데이터 전용 모드)');
    return false; 
  }
  
  const dates = Object.keys(groupedByDate).sort();
  if (dates.length === 0) return false;
  
  // 환율 데이터 함께 수집
  const exchangeRates = getBOKExchangeRates(dates[0], dates[dates.length-1]);
  
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) { sheet = ss.insertSheet(SHEET_NAME); sheet.appendRow(HEADERS); }
  
  const lastRow = sheet.getLastRow();
  const values = sheet.getRange(1, 1, lastRow, HEADERS.length).getValues();
  const tz = Session.getScriptTimeZone();

  // 날짜 → 시트 행 번호 색인 (날짜마다 전체 행을 다시 훑지 않도록 한 번만 만든다)
  const rowByDate = {};
  for (let i = 1; i < values.length; i++) {
    rowByDate[toDateKey_(values[i][0], tz)] = i;
  }

  let updatedCount = 0;
  const newRows = [];

  dates.forEach(date => {
    const idx = rowByDate[date];
    if (idx !== undefined) {
      // 이미 날짜가 있는 경우: 비어있는 칸만 채움
      const rowValues = values[idx];
      let changed = false;
      for (let i = 1; i < HEADERS.length - 1; i++) {
        if (!rowValues[i] && groupedByDate[date][HEADERS[i]]) {
          rowValues[i] = groupedByDate[date][HEADERS[i]];
          changed = true;
        }
      }
      if (!rowValues[HEADERS.length - 1] && exchangeRates[date]) {
        rowValues[HEADERS.length - 1] = exchangeRates[date];
        changed = true;
      }
      if (changed) {
        sheet.getRange(idx + 1, 1, 1, HEADERS.length).setValues([rowValues]);
        updatedCount++;
      }
    } else {
      // 날짜가 없는 경우: 모아서 한 번에 추가
      const newRow = [date];
      for (let i = 1; i < HEADERS.length - 1; i++) {
        newRow.push(groupedByDate[date][HEADERS[i]] || '');
      }
      newRow.push(exchangeRates[date] || '');
      newRows.push(newRow);
    }
  });

  if (newRows.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, newRows.length, HEADERS.length).setValues(newRows);
  }
  const appendedCount = newRows.length;

  Logger.log(`작업 결과: ${updatedCount}건 업데이트, ${appendedCount}건 신규 추가`);
  if (updatedCount > 0 || appendedCount > 0) {
    checkAnomaliesAndAlert(sheet);
    // 신규 데이터 반영 시 케시 무효화
    try { cacheRemoveLarge_(CacheService.getScriptCache(), DASH_CACHE_KEY); Logger.log('대시보드 캐시 지움'); } catch(e) {}
  }
  return true;
}

function generateDummyData() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(SHEET_NAME);
  else sheet.clear();
  sheet.appendRow(HEADERS);
  const data = [];
  const today = new Date();
  for (let i = 30; i >= 0; i--) {
    let d = new Date(today); d.setDate(today.getDate() - i);
    if (d.getDay() === 0 || d.getDay() === 6) continue;
    const dStr = Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    data.push([dStr, 9000, 2100, 2500, 16000, 2200, 26000, 1350]);
  }
  if (data.length > 0) sheet.getRange(2, 1, data.length, HEADERS.length).setValues(data);
  return '더미 데이터 생성 완료';
}

function backfillExchangeRates() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) return '시트가 없습니다.';
  
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return '데이터가 없습니다.';
  
  const dataRange = sheet.getRange(2, 1, lastRow - 1, HEADERS.length);
  const values = dataRange.getValues();
  
  let firstDate = null;
  let lastDate = null;
  const missingRows = [];
  
  values.forEach((row, idx) => {
    if (!row[HEADERS.length - 1]) { // 환율 컬럼이 비어있으면
      let d = row[0];
      if (d instanceof Date) d = Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
      if (!firstDate || d < firstDate) firstDate = d;
      if (!lastDate || d > lastDate) lastDate = d;
      missingRows.push(idx);
    }
  });
  
  if (missingRows.length === 0) return '백필할 데이터가 없습니다.';
  
  const rates = getBOKExchangeRates(firstDate, lastDate);
  let updatedCount = 0;
  let lastKnownRate = null;
  
  // 전체를 다시 돌며 환율 채우기 (Fallback 적용을 위해 순차 처리)
  for (let i = 0; i < values.length; i++) {
    let d = values[i][0];
    if (d instanceof Date) d = Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    
    if (rates[d]) {
      values[i][HEADERS.length - 1] = rates[d];
      lastKnownRate = rates[d];
      updatedCount++;
    } else if (lastKnownRate) {
      values[i][HEADERS.length - 1] = lastKnownRate;
      updatedCount++;
    }
  }
  
  dataRange.setValues(values);
  return `${updatedCount}건의 환율 데이터가 업데이트되었습니다.`;
}

/**
 * 시트 값(첫 열 = 날짜)을 날짜 정렬된 열 묶음으로 바꾼다.
 * 반환: { dates: ['yyyy-MM-dd', ...], series: { 헤더: [값 또는 null, ...] } }
 * 모든 시계열은 dates와 같은 길이·같은 순서라서 화면에서 날짜가 어긋나지 않는다.
 */
function buildDashboardPayload_(headers, rows, tz) {
  const byDate = {};
  rows.forEach(row => {
    const key = toDateKey_(row[0], tz);
    if (!key) return;
    byDate[key] = row; // 같은 날짜가 여러 줄이면 마지막 줄을 쓴다
  });
  const dates = Object.keys(byDate).sort();
  const series = {};
  for (let c = 1; c < headers.length; c++) {
    const name = String(headers[c] || '').trim();
    if (!name) continue;
    series[name] = dates.map(d => {
      const v = Number(byDate[d][c]);
      return byDate[d][c] === '' || byDate[d][c] === null || !isFinite(v) || v === 0 ? null : v;
    });
  }
  // 값이 하나도 없는 열은 뺀다
  Object.keys(series).forEach(k => { if (series[k].every(v => v === null)) delete series[k]; });
  return { dates: dates, series: series };
}

function toDateKey_(value, tz) {
  if (value instanceof Date) return Utilities.formatDate(value, tz, 'yyyy-MM-dd');
  const s = String(value || '').trim().replace(/\./g, '-').split(' ')[0];
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

/** 100KB를 넘는 문자열도 여러 조각으로 나눠 캐시한다. */
function cachePutLarge_(cache, key, text, seconds) {
  const parts = {};
  const count = Math.ceil(text.length / CACHE_CHUNK_CHARS) || 1;
  for (let i = 0; i < count; i++) {
    parts[key + '_' + i] = text.substring(i * CACHE_CHUNK_CHARS, (i + 1) * CACHE_CHUNK_CHARS);
  }
  parts[key] = String(count);
  cache.putAll(parts, seconds);
}

function cacheGetLarge_(cache, key) {
  const count = Number(cache.get(key));
  if (!count) return null;
  const keys = [];
  for (let i = 0; i < count; i++) keys.push(key + '_' + i);
  const got = cache.getAll(keys);
  let text = '';
  for (let i = 0; i < count; i++) {
    const part = got[key + '_' + i];
    if (part === undefined || part === null) return null; // 일부 조각이 만료됨
    text += part;
  }
  return text;
}

function cacheRemoveLarge_(cache, key) {
  const count = Number(cache.get(key)) || 0;
  const keys = [key];
  for (let i = 0; i < count; i++) keys.push(key + '_' + i);
  cache.removeAll(keys);
}

function getDashboardData() {
  const cache = CacheService.getScriptCache();
  const cached = cacheGetLarge_(cache, DASH_CACHE_KEY);
  if (cached) return cached;

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) return JSON.stringify({error: '데이터 시트가 없습니다.'});
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return JSON.stringify({error: '저장된 시세가 없습니다.'});
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const rows = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  const result = JSON.stringify(buildDashboardPayload_(headers, rows, Session.getScriptTimeZone()));
  try { cachePutLarge_(cache, DASH_CACHE_KEY, result, DASH_CACHE_SECONDS); } catch(e) { Logger.log('캐시 저장 실패: ' + e); }
  return result;
}

/* =====================================================================
 * 2단계: LME 시세·USD 환율 일일 자동 연동(I/F)
 * - 구리·납·아연·니켈·알루미늄: Metals.Dev /v1/latest (USD, 톤 단위)
 * - 주석: OilPriceAPI TIN_USD (파운드 단위 → 톤 환산)
 * - 환율: 한국은행 ECOS 매매기준율(BOK_API_KEY), 없으면 Metals.Dev 환율
 * - 키는 코드에 넣지 않고 스크립트 속성에 둔다:
 *   METALS_DEV_API_KEY, OILPRICE_API_TOKEN, BOK_API_KEY(선택)
 * ===================================================================== */
const LB_PER_MT = 2204.62262;
const IF_LOG_SHEET = 'IF_Log';
const IF_LOG_MAX_ROWS = 500;
const DAILY_TRIGGER_HANDLER = 'fetchDailyMarketData';
const DAILY_TRIGGER_HOUR_KST = 9;
const ALERT_MAX_GAP_DAYS = 10; // 직전 데이터와 이보다 멀면 30일 평균 비교가 무의미하므로 경보 생략
const METALS_DEV_KEYS = {
  '구리': ['lme_copper', 'copper'],
  '납': ['lme_lead', 'lead'],
  '아연': ['lme_zinc', 'zinc'],
  '니켈': ['lme_nickel', 'nickel'],
  '알루미늄 합금': ['lme_aluminum', 'aluminum'],
};

/** 'yyyy-MM-dd' 기준으로 바로 앞 평일(월~금) 날짜를 돌려준다. */
function previousWeekdayKey_(dateKey) {
  const d = new Date(dateKey + 'T00:00:00Z');
  do { d.setUTCDate(d.getUTCDate() - 1); } while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

/** 두 'yyyy-MM-dd' 사이 일수 */
function daysBetweenKeys_(a, b) {
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
}

/**
 * 한국 시간 아침 실행 기준: 화~토 아침에 직전 평일(런던 장 마감분)을 기록한다.
 * 일·월 아침에는 새 장이 없으므로 건너뛴다. dayOfWeek는 0=일 ~ 6=토.
 */
function isCollectDayKst_(dayOfWeek) {
  return dayOfWeek >= 2 && dayOfWeek <= 6;
}

function positiveNumber_(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Metals.Dev latest 응답 → { values: {헤더: 톤당 USD}, currencies, timestamp } */
function parseMetalsDev_(json) {
  if (!json || json.status !== 'success' || !json.metals) {
    const msg = json && (json.error_message || json.error_code) ? (json.error_code + ' ' + (json.error_message || '')) : '응답 형식 오류';
    throw new Error('Metals.Dev 실패: ' + String(msg).trim());
  }
  if (json.unit && String(json.unit).toLowerCase() !== 'mt') {
    throw new Error('Metals.Dev 단위가 톤(mt)이 아님: ' + json.unit);
  }
  const values = {};
  Object.keys(METALS_DEV_KEYS).forEach(header => {
    const keys = METALS_DEV_KEYS[header];
    for (let i = 0; i < keys.length; i++) {
      const n = positiveNumber_(json.metals[keys[i]]);
      if (n) { values[header] = Math.round(n * 100) / 100; break; }
    }
  });
  return {
    values: values,
    currencies: json.currencies || {},
    timestamp: json.timestamps ? json.timestamps.metal : json.timestamp,
  };
}

/** 주석 가격을 톤당 USD로 바꾼다. 파운드면 환산, 톤이면 그대로, 그 밖의 단위는 null */
function tinToUsdPerMt_(price, unit) {
  const p = positiveNumber_(price);
  if (!p) return null;
  const u = String(unit || '').toLowerCase().replace(/[\s-]/g, '_');
  if (u === 'lb' || u === 'lbs' || u === 'pound' || u === 'pounds') return Math.round(p * LB_PER_MT * 100) / 100;
  if (u === 'mt' || u === 'metric_ton' || u === 'metric_tonne' || u === 'tonne' || u === 't') return Math.round(p * 100) / 100;
  return null;
}

/** OilPriceAPI latest 응답에서 TIN_USD 항목을 찾아 톤당 USD로 돌려준다. */
function parseOilPriceTin_(json) {
  const data = json && json.data;
  if (!data) return null;
  let item = null;
  if (Array.isArray(data.prices)) item = data.prices.find(p => p && p.code === 'TIN_USD') || null;
  else if (data.TIN_USD) item = data.TIN_USD;
  else if (data.code === 'TIN_USD' || data.price !== undefined) item = data;
  if (!item) return null;
  // 단위가 없으면 OilPriceAPI 기본 금속 단위인 파운드로 본다
  return tinToUsdPerMt_(item.price, item.unit || 'lb');
}

/**
 * Metals.Dev currencies의 KRW 값 → 1달러당 원(KRW/USD).
 * 문서에 방향이 적혀 있지 않아, 값과 역수 중 상식적 범위(800~3000원)에 드는 쪽만 쓴다.
 */
function usdKrwFromCurrencies_(currencies) {
  const v = positiveNumber_(currencies && currencies.KRW);
  if (!v) return null;
  const candidates = [v, 1 / v];
  for (let i = 0; i < candidates.length; i++) {
    if (candidates[i] >= 800 && candidates[i] <= 3000) return Math.round(candidates[i] * 10) / 10;
  }
  return null;
}

/** 기존 행과 새 값을 합친다. 새 값이 있으면 덮어쓰고, 없으면 기존 값을 둔다. */
function mergeDailyRow_(headers, existingRow, dateKey, incoming) {
  const row = existingRow ? existingRow.slice() : headers.map(() => '');
  row[0] = dateKey;
  for (let i = 1; i < headers.length; i++) {
    const v = incoming[headers[i]];
    if (v !== undefined && v !== null && v !== '') row[i] = v;
  }
  return row;
}

/** 로그·오류 문장에서 키 값을 가린다(주소의 api_key, 인증 헤더 토큰). */
function redactSecrets_(text) {
  return String(text)
    .replace(/(api_key=)[^&\s"']+/gi, '$1***')
    .replace(/(Token\s+)[A-Za-z0-9._\-]+/g, '$1***');
}

function fetchJson_(url, options, label) {
  let res;
  try {
    res = fetchWithRetry_(url, options);
  } catch (e) {
    throw new Error(label + ' 연결 실패: ' + redactSecrets_(e && e.message ? e.message : e));
  }
  const code = res.getResponseCode();
  const text = res.getContentText();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* 아래에서 처리 */ }
  if (code !== 200) {
    const detail = json && (json.error_message || json.message || json.error) ? (json.error_message || json.message || json.error) : '';
    throw new Error(label + ' HTTP ' + code + (detail ? ' ' + String(detail).slice(0, 200) : ''));
  }
  if (!json) throw new Error(label + ' 응답이 JSON이 아님');
  return json;
}

function getScriptProp_(name) {
  return PropertiesService.getScriptProperties().getProperty(name);
}

/** 트리거가 부르는 함수: 한국 시간 화~토 아침에만 수집한다. */
function fetchDailyMarketData() {
  const dow = Number(Utilities.formatDate(new Date(), 'Asia/Seoul', 'u')) % 7; // u: 1=월 ~ 7=일
  if (!isCollectDayKst_(dow)) {
    Logger.log('오늘은 새 LME 장 마감분이 없어 건너뜀');
    return '건너뜀';
  }
  return runDailyFetchNow();
}

/** 수동 실행용: 요일과 상관없이 지금 바로 수집한다(편집기에서 실행해 확인할 때 사용). */
function runDailyFetchNow() {
  const todayKst = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  const tradeDate = previousWeekdayKey_(todayKst);
  const notes = [];
  try {
    // 1) 5종: Metals.Dev
    const mdKey = getScriptProp_('METALS_DEV_API_KEY');
    if (!mdKey) throw new Error('스크립트 속성 METALS_DEV_API_KEY가 없습니다.');
    const md = parseMetalsDev_(fetchJson_(
      'https://api.metals.dev/v1/latest?api_key=' + encodeURIComponent(mdKey) + '&currency=USD&unit=mt',
      {}, 'Metals.Dev'));
    const incoming = Object.assign({}, md.values);
    const missing = Object.keys(METALS_DEV_KEYS).filter(h => !incoming[h]);
    if (missing.length === Object.keys(METALS_DEV_KEYS).length) throw new Error('Metals.Dev 응답에 금속 값이 없습니다.');
    if (missing.length) notes.push('값 없음: ' + missing.join(', '));

    // 2) 주석: OilPriceAPI (실패해도 나머지는 저장)
    const opToken = getScriptProp_('OILPRICE_API_TOKEN');
    if (!opToken) {
      notes.push('주석 건너뜀(OILPRICE_API_TOKEN 없음)');
    } else {
      try {
        const tin = parseOilPriceTin_(fetchJson_('https://api.oilpriceapi.com/v1/prices/latest?by_code=TIN_USD',
          { headers: { Authorization: 'Token ' + opToken } }, 'OilPriceAPI'));
        if (tin) incoming['주석'] = tin; else notes.push('주석 값 없음');
      } catch (err) {
        notes.push('주석 실패: ' + err.message);
      }
    }

    // 3) 환율: 한국은행 우선, 없으면 Metals.Dev
    const fxHeader = HEADERS[HEADERS.length - 1];
    const bok = getBOKExchangeRates(tradeDate, tradeDate)[tradeDate];
    if (bok) {
      incoming[fxHeader] = bok;
    } else {
      const fx = usdKrwFromCurrencies_(md.currencies);
      if (fx) { incoming[fxHeader] = fx; notes.push('환율은 Metals.Dev 값'); }
      else notes.push('환율 값 없음');
    }

    // 4) Data 시트에 날짜 기준으로 반영
    const result = upsertDailyRow_(tradeDate, incoming);
    const summary = Object.keys(incoming).map(h => h + ' ' + incoming[h]).join(', ');
    logIf_(notes.length ? 'WARN' : 'OK', tradeDate, result + ' | ' + summary + (notes.length ? ' | ' + notes.join(' / ') : ''));
    return tradeDate + ' ' + result;
  } catch (err) {
    logIf_('FAIL', tradeDate, err.message + (notes.length ? ' | ' + notes.join(' / ') : ''));
    throw err; // 트리거 실패 메일이 가도록 다시 던진다
  }
}

/** 날짜 행이 있으면 갱신, 없으면 날짜 순서를 지켜 추가한다. */
function upsertDailyRow_(dateKey, incoming) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) { sheet = ss.insertSheet(SHEET_NAME); sheet.appendRow(HEADERS); }
  const tz = Session.getScriptTimeZone();
  const lastRow = sheet.getLastRow();
  const values = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues() : [];

  let idx = -1;
  let lastKey = '';
  for (let i = 0; i < values.length; i++) {
    const k = toDateKey_(values[i][0], tz);
    if (k === dateKey) idx = i;
    if (k && k > lastKey) lastKey = k;
  }

  let result;
  if (idx >= 0) {
    sheet.getRange(idx + 2, 1, 1, HEADERS.length).setValues([mergeDailyRow_(HEADERS, values[idx], dateKey, incoming)]);
    result = '갱신';
  } else {
    sheet.getRange(lastRow + 1, 1, 1, HEADERS.length).setValues([mergeDailyRow_(HEADERS, null, dateKey, incoming)]);
    if (lastKey && lastKey > dateKey) {
      sheet.getRange(2, 1, sheet.getLastRow() - 1, HEADERS.length).sort({ column: 1, ascending: true });
    }
    result = '추가';
  }

  try { cacheRemoveLarge_(CacheService.getScriptCache(), DASH_CACHE_KEY); } catch (e) { /* 캐시는 10분 뒤 자연 만료 */ }
  if (lastKey && lastKey < dateKey && daysBetweenKeys_(lastKey, dateKey) > ALERT_MAX_GAP_DAYS) {
    Logger.log('직전 데이터(' + lastKey + ')와 간격이 커서 급등락 경보를 생략');
  } else {
    checkAnomaliesAndAlert(sheet);
  }
  return result;
}

/** IF_Log 시트에 실행 결과를 남긴다(최근 IF_LOG_MAX_ROWS건만 보관). 키 값은 남기지 않는다. */
function logIf_(status, tradeDate, message) {
  message = redactSecrets_(message);
  Logger.log('[' + status + '] ' + tradeDate + ' ' + message);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let sheet = ss.getSheetByName(IF_LOG_SHEET);
    if (!sheet) { sheet = ss.insertSheet(IF_LOG_SHEET); sheet.appendRow(['실행시각(KST)', '결과', '거래일', '내용']); }
    sheet.appendRow([Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss'), status, tradeDate, String(message).slice(0, 1000)]);
    const extra = sheet.getLastRow() - 1 - IF_LOG_MAX_ROWS;
    if (extra > 0) sheet.deleteRows(2, extra);
  } catch (e) {
    Logger.log('IF_Log 기록 실패: ' + e);
  }
}

/** 매일 한국 시간 9시 트리거를 한 개만 만든다(다시 실행해도 중복되지 않음). */
function setupDailyTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === DAILY_TRIGGER_HANDLER)
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger(DAILY_TRIGGER_HANDLER).timeBased().everyDays(1).atHour(DAILY_TRIGGER_HOUR_KST).inTimezone('Asia/Seoul').create();
  const all = ScriptApp.getProjectTriggers().map(t => t.getHandlerFunction());
  const msg = '일일 트리거 설정 완료(' + DAILY_TRIGGER_HOUR_KST + '시 KST). 현재 트리거: ' + all.join(', ');
  Logger.log(msg);
  return msg;
}

/** 연동 준비 상태 점검: 키 등록 여부만 보여주고 값은 출력하지 않는다. */
function checkMarketIfSetup() {
  const names = ['METALS_DEV_API_KEY', 'OILPRICE_API_TOKEN', 'BOK_API_KEY'];
  const lines = names.map(n => n + ': ' + (getScriptProp_(n) ? '등록됨' : '없음'));
  lines.push('일일 트리거: ' + (ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === DAILY_TRIGGER_HANDLER) ? '있음' : '없음'));
  const msg = lines.join('\n');
  Logger.log(msg);
  return msg;
}
