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
 * 기준일 기준 Fallback 기능 탑재
 */
function getBOKExchangeRates(startDateStr, endDateStr) {
  const bokKey = PropertiesService.getScriptProperties().getProperty('BOK_API_KEY');
  const rateMap = {};
  let lastKnownRate = null;
  
  if (!bokKey) {
    Logger.log("BOK_API_KEY가 등록되지 않아 환율 수집을 건너뜁니다.");
    return rateMap;
  }
  
  const start = startDateStr.replace(/-/g, '');
  const end = endDateStr.replace(/-/g, '');
  // 한국은행 통계코드: 731Y001(일일환율), 항목: 0000001(원/달러)
  const url = `https://ecos.bok.or.kr/api/StatisticSearch/${bokKey}/json/kr/1/1000/731Y001/D/${start}/${end}/0000001`;
  
  try {
    const res = UrlFetchApp.fetch(url, {muteHttpExceptions: true});
    if (res.getResponseCode() === 200) {
       const json = JSON.parse(res.getContentText());
       if (json.StatisticSearch && json.StatisticSearch.row) {
         json.StatisticSearch.row.forEach(r => {
            const dStr = r.TIME; // YYYYMMDD
            const ds = dStr.substring(0,4) + "-" + dStr.substring(4,6) + "-" + dStr.substring(6,8);
            const val = Number(r.DATA_VALUE);
            rateMap[ds] = val;
            lastKnownRate = val; 
         });
       }
    }
  } catch(e) {
    Logger.log("환율 API 수집 에러: " + e);
  }
  
  // 만약 조회된 구간동안 아예 값이 없다면 예비값으로 1350 설정 (단순 에러방지)
  rateMap._lastKnown = lastKnownRate;
  return rateMap;
}

/**
 * 이상 감지(Anomaly Detection) 메일 발송 모듈
 */
function checkAnomaliesAndAlert(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 32) return; // 30일치 역사가 없으면 비교 불가
  
  // 마지막 31줄 (과거 30일 + 오늘 1일) 읽기
  const dataRange = sheet.getRange(lastRow - 30, 2, 31, HEADERS.length - 1).getValues(); 
  
  const latestData = dataRange[dataRange.length - 1]; // 방금 들어간 종가
  const historyData = dataRange.slice(0, 30); // 그 전 30일 배열
  
  const anomalies = [];
  
  // 각 금속열 순회 (환율은 이상감지에서 제외)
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
  
  // 폭등/폭락이 발생했을 시에만 메일 발송
  if (anomalies.length > 0) {
      let bodyHtml = `<h2>🚨 LME 비철금속 가격 급등락 모니터링 경보</h2>`;
      bodyHtml += `<p>최근 30일 평균 대비 <b>±5% 이상</b>의 거대한 변동이 발생했습니다. 즉시 시황을 점검해 주세요.</p>`;
      bodyHtml += `<table border="1" cellpadding="8" cellspacing="0" style="border-collapse: collapse; text-align: center; border-color: #ddd;">`;
      bodyHtml += `<tr style="background:#f1f5f9; color:#333;"><th>지수 / 품목</th><th>당일 종가</th><th>30일 평균가</th><th>등락률</th></tr>`;
      
      anomalies.forEach(a => {
         const color = a.ratio > 0 ? '#ef4444' : '#3b82f6';
         const sign = a.ratio > 0 ? '▲ 폭등' : '▼ 폭락';
         bodyHtml += `<tr>
            <td><b>${a.metal}</b></td>
            <td>$${a.price.toLocaleString()}</td>
            <td>$${Math.round(a.avg).toLocaleString()}</td>
            <td style="color:${color}; font-weight:bold;">${a.ratio.toFixed(2)}% (${sign})</td>
         </tr>`;
      });
      bodyHtml += `</table>`;
      bodyHtml += `<br><p>본 알림은 LME 시세 분석 대시보드 시스템(알림 봇)에 의해 자동 발송되었습니다.</p>`;
      
      try {
        MailApp.sendEmail({
           to: ALERT_EMAIL,
           subject: `[LME 긴급경보] 비철금속 시세 급등락 감지 (${anomalies.length}건)`,
           htmlBody: bodyHtml
        });
        Logger.log("폭등/폭락 이상 로그 감지: 이메일 경고 발송 완료.");
      } catch(e) {
        Logger.log("이메일 발송 실패 (권한 등의 문제): " + e);
      }
  }
}

/**
 * 사용자 강제 테스트용 이상 알림 봇 (모의 테스트)
 */
function testAnomalyEmail() {
  let bodyHtml = `<h2>🚨 [테스트 로그] 비철금속 가격 급등락 경보 봇 동작 </h2>`;
  bodyHtml += `<p>이 이메일은 MailApp 연동 승인 및 형식 테스트를 위한 모의 이메일입니다.</p>`;
  bodyHtml += `<table border="1" cellpadding="8" cellspacing="0" style="border-collapse: collapse; text-align: center;">`;
  bodyHtml += `<tr style="background:#f1f5f9; color:#333;"><th>품목</th><th>당일 종가</th><th>30일 평균가</th><th>등락률</th></tr>`;
  bodyHtml += `<tr><td><b>테스트금속</b></td><td>$10,500</td><td>$9,200</td><td style="color:#ef4444; font-weight:bold;">+14.13% (▲ 폭등)</td></tr>`;
  bodyHtml += `</table>`;
  
  MailApp.sendEmail({
     to: ALERT_EMAIL,
     subject: `[LME 시스템 테스트] 이메일 발송 기능 정상 확인`,
     htmlBody: bodyHtml
  });
}


/**
 * [과거 영업일 데이터 수집]
 */
function fetchHistoricalLMEData() {
  const apiKey = PropertiesService.getScriptProperties().getProperty('API_KEY');
  if (!apiKey) {
    Logger.log("API_KEY가 등록되지 않았습니다.");
    return false;
  }
  
  const baseUrl = "https://api.odcloud.kr/api/15151558/v1/uddi:e377eebd-ce29-4807-a362-90f4a0f5c486";
  let items = [];
  
  for (let page = 1; page <= 5; page++) {
    const url = `${baseUrl}?serviceKey=${apiKey}&page=${page}&perPage=500&returnType=JSON`;
    let pageSuccess = false;
    let responseData = null;
    for (let i = 0; i < 3; i++) {
       try {
         const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
         if (response.getResponseCode() === 200) { responseData = JSON.parse(response.getContentText()); pageSuccess = true; break; }
       } catch(e) { } 
       if (!pageSuccess) Utilities.sleep(Math.pow(2, i) * 1000); 
    }
    if (pageSuccess && responseData && responseData.data) {
      if (responseData.data.length > 0) items = items.concat(responseData.data);
      else break; 
    }
  }
  
  if (items.length === 0) return false;

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if(!sheet) { sheet = ss.insertSheet(SHEET_NAME); sheet.appendRow(HEADERS); }
  
  const groupedByDate = {};
  const fallbackDateStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  
  let minDate = '2099-12-31'; let maxDate = '2000-01-01';

  items.forEach(itm => {
    let dStr = itm['기준일자'] || itm['고시일자'] || itm['게시일자'] || itm['조사일자'] || itm['날짜'] || itm['일자'] || itm['Date'] || itm['등록일자'];
    if (!dStr) dStr = fallbackDateStr;
    
    if (dStr < minDate) minDate = dStr;
    if (dStr > maxDate) maxDate = dStr;

    let isNm = itm['물품분류이름'];       
    if (isNm) {
      const cleanNm = isNm.replace(/\s/g, ''); 
      if (cleanNm.includes('알루미늄')) isNm = '알루미늄 합금';
      if (cleanNm.includes('구리') || cleanNm.includes('동')) isNm = '구리';
      if (cleanNm.includes('납')) isNm = '납';
      if (cleanNm.includes('아연')) isNm = '아연';
      if (cleanNm.includes('니켈')) isNm = '니켈';
      if (cleanNm.includes('주석')) isNm = '주석';
    }

    const priceRaw = itm['종가'] || itm['가격']; 
    if (isNm && priceRaw !== undefined) {
      const price = Number(String(priceRaw).replace(/,/g, ''));
      if (!isNaN(price)) {
        if (!groupedByDate[dStr]) groupedByDate[dStr] = {};
        groupedByDate[dStr][isNm] = price;
      }
    }
  });

  // 환율 통계 병합 처리
  const rateMap = getBOKExchangeRates(minDate, maxDate);
  let globalFallbackRate = rateMap._lastKnown || 1350; 
  
  for (let date in groupedByDate) {
    if (rateMap[date]) globalFallbackRate = rateMap[date];
    groupedByDate[date]['환율(KRW/USD)'] = rateMap[date] || globalFallbackRate;
  }
  
  const lastRow = sheet.getLastRow();
  const existingDates = new Set();
  if (lastRow > 1) {
    const dateCol = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    dateCol.forEach(r => {
      let d = r[0];
      if (d instanceof Date) d = Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyyMMdd');
      else if (typeof d === 'string') d = d.replace(/-/g, ''); 
      existingDates.add(String(d));
    });
  }

  const rowsToAppend = [];
  for (const date in groupedByDate) {
    const normalizedDate = String(date).replace(/-/g, '');
    if (!existingDates.has(normalizedDate)) {
      const row = [date];
      for (let i = 1; i < HEADERS.length; i++) {
        const p = groupedByDate[date][HEADERS[i]];
        row.push(p !== undefined ? p : ""); 
      }
      rowsToAppend.push(row);
    }
  }
  
  if (rowsToAppend.length > 0) {
    rowsToAppend.sort((a, b) => a[0] > b[0] ? 1 : -1);
    sheet.getRange(lastRow + 1, 1, rowsToAppend.length, HEADERS.length).setValues(rowsToAppend);
  }
  return true;
}

/**
 * [일일 데이터 수집 (스케줄러)] - 수집 후 이상감지(알람) 작동
 */
function fetchLMEData() {
  const apiKey = PropertiesService.getScriptProperties().getProperty('API_KEY');
  if (!apiKey) return false;
  
  const baseUrl = "https://api.odcloud.kr/api/15151558/v1/uddi:e377eebd-ce29-4807-a362-90f4a0f5c486";
  const url = `${baseUrl}?serviceKey=${apiKey}&page=1&perPage=50&returnType=JSON`;
  
  let success = false;
  let responseData = null;
  for (let i = 0; i < 3; i++) {
    try {
      const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
      if (response.getResponseCode() === 200) { responseData = JSON.parse(response.getContentText()); success = true; break; }
    } catch(e) {}
    if (i < 2) Utilities.sleep(Math.pow(2, i) * 1000); 
  }
  
  if (!success || !responseData || !responseData.data) return false;
  
  const items = responseData.data;
  if (!Array.isArray(items) || items.length === 0) return false;

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if(!sheet) { sheet = ss.insertSheet(SHEET_NAME); sheet.appendRow(HEADERS); }
  
  const groupedByDate = {};
  const fallbackDateStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  
  items.forEach(itm => {
    let dStr = itm['기준일자'] || itm['날짜'] || itm['일자'] || itm['Date'] || itm['등록일자'] || fallbackDateStr;
    let isNm = itm['물품분류이름'];       
    if (isNm) {
      const cleanNm = isNm.replace(/\s/g, ''); 
      if (cleanNm.includes('알루미늄')) isNm = '알루미늄 합금';
      else if (cleanNm.includes('구리') || cleanNm.includes('동')) isNm = '구리';
      else if (cleanNm.includes('납')) isNm = '납';
      else if (cleanNm.includes('아연')) isNm = '아연';
      else if (cleanNm.includes('니켈')) isNm = '니켈';
      else if (cleanNm.includes('주석')) isNm = '주석';
    }
    const priceRaw = itm['종가'] || itm['가격']; 
    if (isNm && priceRaw !== undefined) {
      const price = Number(String(priceRaw).replace(/,/g, ''));
      if (!isNaN(price)) {
        if (!groupedByDate[dStr]) groupedByDate[dStr] = {};
        groupedByDate[dStr][isNm] = price;
      }
    }
  });
  
  // 오늘 날짜 기준 1주일 전까지의 환율 데이터 긁기 (어제 Fallback 용이성)
  let dMinus7 = new Date(); dMinus7.setDate(dMinus7.getDate() - 7);
  const dM7Str = Utilities.formatDate(dMinus7, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const rateMap = getBOKExchangeRates(dM7Str, fallbackDateStr);
  const todaysFXRate = rateMap._lastKnown || 1350; 

  for (let date in groupedByDate) {
    if (rateMap[date]) groupedByDate[date]['환율(KRW/USD)'] = rateMap[date];
    else groupedByDate[date]['환율(KRW/USD)'] = todaysFXRate; // 게시 지연 시 예비 Fallback
  }
  
  const lastRow = sheet.getLastRow();
  const existingDates = new Set();
  if (lastRow > 1) {
    const dateCol = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    dateCol.forEach(r => {
      let d = r[0]; 
      if(d instanceof Date) d = Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyyMMdd'); 
      else if (typeof d === 'string') d = d.replace(/-/g, ''); 
      existingDates.add(String(d));
    });
  }

  const rowsToAppend = [];
  for (const date in groupedByDate) {
    const normalizedDate = String(date).replace(/-/g, '');
    if (!existingDates.has(normalizedDate)) {
      const row = [date];
      for (let i = 1; i < HEADERS.length; i++) { 
        const p = groupedByDate[date][HEADERS[i]];
        row.push(p !== undefined ? p : ""); 
      }
      rowsToAppend.push(row);
    }
  }
  
  if (rowsToAppend.length > 0) {
    rowsToAppend.sort((a, b) => a[0] > b[0] ? 1 : -1);
    sheet.getRange(lastRow + 1, 1, rowsToAppend.length, HEADERS.length).setValues(rowsToAppend);
    
    // 삽입된 후 이상 감지 로직 즉시 실행
    Utilities.sleep(1000); 
    checkAnomaliesAndAlert(sheet);
  }
  return true;
}

/**
 * 1. 더미 데이터 생성기 (테스트용)
 */
function generateDummyData() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(SHEET_NAME);
  else sheet.clear();
  
  sheet.appendRow(HEADERS);
  const basePrices = [9000, 2100, 2500, 16000, 2200, 26000, 1330]; // 마지막 인덱스는 환율(KRW/USD) 더미 초기값
  const volatilities = [0.02, 0.015, 0.018, 0.03, 0.015, 0.025, 0.005];
  const today = new Date();
  const data = [];
  
  for (let i = 90; i >= 0; i--) {
    let d = new Date(today);
    d.setDate(today.getDate() - i);
    const day = d.getDay();
    if (day === 0 || day === 6) continue;
    const dateStr = Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    const row = [dateStr];
    for (let m = 0; m < basePrices.length; m++) {
      const change = 1 + (Math.random() * 2 - 1) * volatilities[m];
      basePrices[m] = basePrices[m] * change;
      let priceFin = Math.round(basePrices[m] * 100) / 100;
      if (m === basePrices.length - 1) priceFin = Math.round(basePrices[m] * 10) / 10; // 환율 소수점 1자리
      row.push(priceFin);
    }
    data.push(row);
  }
  
  if (data.length > 0) sheet.getRange(2, 1, data.length, HEADERS.length).setValues(data);
  return `더미 데이터 생성 완료 (환율포함 ${HEADERS.length - 1}개 지수)`;
}

/**
 * [수동 배치] 과거 실제 환율데이터(KRW/USD)를 한 번에 끌어와서 시트의 빈칸(과거 누락분)을 채워넣는 기능
 * 사용법: 스크립트 에디터에서 backfillExchangeRates를 선택 후 '실행'
 */
function backfillExchangeRates() {
  const bokKey = PropertiesService.getScriptProperties().getProperty('BOK_API_KEY');
  if (!bokKey) {
    Logger.log("BOK_API_KEY가 등록되지 않았습니다. 속성에서 키를 등록해주세요.");
    return false;
  }
  
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) return false;
  
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  
  const actualHeaders = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const fxIndex = actualHeaders.indexOf('환율(KRW/USD)'); 
  if (fxIndex === -1) {
    Logger.log("시트에 '환율(KRW/USD)' 헤더가 존재하지 않습니다.");
    return false;
  }
  
  const dataRange = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  let minDate = '2099-12-31'; let maxDate = '2000-01-01';
  const dateObjs = [];
  
  // 시트에 기록된 첫 기록일(1/12 등)부터 가장 최신 날짜까지 자동 파악
  dataRange.forEach(row => {
    let d = row[0];
    if (d instanceof Date) d = Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    if (typeof d === 'string' && d.length >= 8) {
      if (d < minDate) minDate = d;
      if (d > maxDate) maxDate = d;
      dateObjs.push(d);
    } else {
      dateObjs.push(null);
    }
  });
  
  if (minDate > maxDate) {
    Logger.log("유효한 날짜가 없습니다.");
    return false;
  }
  
  // 한국은행 API로 해당 구간 전체 호출 (한 번에 1000개까지 지원되므로 90일치는 가뿐히 소화)
  const rateMap = getBOKExchangeRates(minDate, maxDate);
  let globalFallbackRate = rateMap._lastKnown || 1350;
  
  const currentFxValues = sheet.getRange(2, fxIndex + 1, lastRow - 1, 1).getValues();
  const updates = [];
  
  for (let i = 0; i < dateObjs.length; i++) {
    const dStr = dateObjs[i];
    let rate = Number(currentFxValues[i][0]);
    if (dStr && rateMap[dStr]) {
      rate = rateMap[dStr];
      globalFallbackRate = rate; 
    } else if (!rate || rate === 0) {
      rate = globalFallbackRate; // 휴일이거나 값이 없으면 최신 환율로 메꾸기
    }
    updates.push([rate]);
  }
  
  sheet.getRange(2, fxIndex + 1, updates.length, 1).setValues(updates);
  Logger.log(`총 ${updates.length}개의 일자 필드에 최신 환율 정보가 동기화되었습니다.`);
  return true;
}

/**
 * 3. 기 수집된 시트의 데이터를 프론트엔드 분석 대시보드로 전달
 */
function getDashboardData() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) return JSON.stringify({ error: "데이터가 없습니다." });
  
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return JSON.stringify({ error: "조회할 데이터가 없습니다." });
  
  // 헤더를 시트 1행에서 읽어와 혹시 열 개수가 늘어났어도 안전하게 대응
  const actualHeaders = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const rawData = sheet.getRange(2, 1, lastRow - 1, actualHeaders.length).getValues();
  const result = {};
  
  for (let i = 1; i < actualHeaders.length; i++) {
    result[actualHeaders[i]] = [];
  }
  
  rawData.forEach(row => {
    let dateStr = row[0];
    if (typeof dateStr === 'object') {
      dateStr = Utilities.formatDate(dateStr, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    }
    for (let c = 1; c < actualHeaders.length; c++) {
      const metricNm = actualHeaders[c];
      const val = Number(row[c]);
      if (val > 0) result[metricNm].push({ date: dateStr, price: val });
    }
  });
  
  for (const key in result) {
    if (result[key].length === 0) delete result[key];
  }
  
  return JSON.stringify(result);
}
