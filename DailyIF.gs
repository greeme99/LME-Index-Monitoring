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
