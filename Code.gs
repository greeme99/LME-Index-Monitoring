const SHEET_NAME = 'Data';
// Phase 3: 환율 컬럼 추가
const HEADERS = ['Date', '구리', '납', '아연', '니켈', '알루미늄 합금', '주석', '환율(KRW/USD)'];

// Phase 3 알림 수신 대상 (고정 이메일)
const ALERT_EMAIL = 'greeme99@gmail.com';
const ANOMALY_THRESHOLD = 0.05; // ±5% 기준

function doGet(e) {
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
    const res = UrlFetchApp.fetch(url, {muteHttpExceptions: true});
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
      const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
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
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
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
  
  let updatedCount = 0;
  let appendedCount = 0;

  dates.forEach(date => {
    let rowIndex = -1;
    // 시트에 해당 날짜가 있는지 확인
    for (let i = 1; i < values.length; i++) {
      let d = values[i][0];
      if (d instanceof Date) d = Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
      if (String(d) === date) {
        rowIndex = i + 1;
        break;
      }
    }

    if (rowIndex !== -1) {
      // 이미 날짜가 있는 경우: 비어있는 칸을 찾아 업데이트
      let rowRange = sheet.getRange(rowIndex, 1, 1, HEADERS.length);
      let rowValues = rowRange.getValues()[0];
      let changed = false;

      for (let i = 1; i < HEADERS.length - 1; i++) {
        // 기존 값이 비어있고 수집된 데이터가 있는 경우에만 채움
        if (!rowValues[i] && groupedByDate[date][HEADERS[i]]) {
          rowValues[i] = groupedByDate[date][HEADERS[i]];
          changed = true;
        }
      }
      
      // 환율도 비어있으면 채움
      if (!rowValues[HEADERS.length - 1] && exchangeRates[date]) {
        rowValues[HEADERS.length - 1] = exchangeRates[date];
        changed = true;
      }

      if (changed) {
        rowRange.setValues([rowValues]);
        updatedCount++;
      }
    } else {
      // 날짜가 없는 경우: 새 행 추가
      const newRow = [date];
      for (let i = 1; i < HEADERS.length - 1; i++) {
        newRow.push(groupedByDate[date][HEADERS[i]] || '');
      }
      // 환율 추가
      newRow.push(exchangeRates[date] || '');
      
      sheet.appendRow(newRow);
      appendedCount++;
    }
  });
  
  Logger.log(`작업 결과: ${updatedCount}건 업데이트, ${appendedCount}건 신규 추가`);
  if (updatedCount > 0 || appendedCount > 0) {
    checkAnomaliesAndAlert(sheet);
    // 신규 데이터 반영 시 케시 무효화
    try { CacheService.getScriptCache().remove('lme_dash_v1'); Logger.log('대시보드 케시 지움'); } catch(e) {}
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

function getDashboardData() {
  // CacheService: 반복 요청 시 Sheets 재독기 없이 캐시에서 반환 (~100-200ms)
  const cache = CacheService.getScriptCache();
  const CACHE_KEY = 'lme_dash_v1';
  const cached = cache.get(CACHE_KEY);
  if (cached) {
    Logger.log('파시보드 케시 히트 → 빠른 반환');
    return cached;
  }

  Logger.log('케시 미스 → Sheets에서 직접 읽기');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) return JSON.stringify({error: 'No data'});
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return JSON.stringify({error: 'Empty'});
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const raw = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  const res = {};
  for (let i = 1; i < headers.length; i++) res[headers[i]] = [];
  raw.forEach(row => {
    let dStr = row[0];
    if (dStr instanceof Date) dStr = Utilities.formatDate(dStr, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    for (let c = 1; c < headers.length; c++) {
      if (row[c]) res[headers[c]].push({date: dStr, price: row[c]});
    }
  });
  const result = JSON.stringify(res);
  // 10분 케시 (데이터는 일 1회 업데이트 주기이므로 안전함)
  try { cache.put(CACHE_KEY, result, 600); } catch(e) { Logger.log('케시 저장 실패 (케이터 크기 초과 가능): ' + e); }
  return result;
}
