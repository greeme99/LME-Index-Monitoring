const SHEET_NAME = 'Data';
const HEADERS = ['Date', '구리', '납', '아연', '니켈', '알루미늄 합금', '주석'];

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
 * [Phase 1: 기능 확장] 과거 영업일 데이터 수집 (ODCloud API 전용)
 */
function fetchHistoricalLMEData() {
  const apiKey = PropertiesService.getScriptProperties().getProperty('API_KEY');
  if (!apiKey) {
    Logger.log("API_KEY가 등록되지 않았습니다.");
    return false;
  }
  
  // ODCloud API URL 명세
  const baseUrl = "https://api.odcloud.kr/api/15151558/v1/uddi:e377eebd-ce29-4807-a362-90f4a0f5c486";
  let items = [];
  
  // ODCloud는 한 번에 1000개까지도 보통 요청 가능하므로 perPage 500으로 과거 페이지를 긁어옵니다.
  for (let page = 1; page <= 5; page++) {
    const url = `${baseUrl}?serviceKey=${apiKey}&page=${page}&perPage=500&returnType=JSON`;
    let pageSuccess = false;
    let responseData = null;
    
    for (let i = 0; i < 3; i++) {
      try {
        const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
        if (response.getResponseCode() === 200) {
          responseData = JSON.parse(response.getContentText());
          pageSuccess = true;
          break;
        }
      } catch(e) { } 
      if (!pageSuccess) Utilities.sleep(Math.pow(2, i) * 1000); 
    }
    
    if (pageSuccess && responseData && responseData.data) {
      if (responseData.data.length > 0) {
        items = items.concat(responseData.data);
      } else {
        break; // 더 이상 가져올 데이터가 없음 (마지막 페이지 도달)
      }
    }
  }
  
  if (items.length === 0) {
    Logger.log("수집된 과거 데이터가 없습니다. 서비스 키 또는 공공데이터 서버를 점검해주세요.");
    return false;
  }

  // >>> [디버깅 로그] 어떤 필드가 오는지 첫 번째 아이템 속살을 그대로 찍어봅니다. <<<
  Logger.log(`[디버그] 서버에서 가져온 전체 데이터 개수: ${items.length}개`);
  Logger.log(`[디버그] 데이터 구조 샘플 (첫번째 품목): ${JSON.stringify(items[0])}`);

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if(!sheet) {
     sheet = ss.insertSheet(SHEET_NAME);
     sheet.appendRow(HEADERS);
  }
  
  const groupedByDate = {};
  const fallbackDateStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  
  items.forEach(itm => {
    // ODCloud 날짜 필드 이름 후보군을 대폭 추가 (고시일자, 조사일자, 게시일자 등)
    let dStr = itm['기준일자'] || itm['고시일자'] || itm['게시일자'] || itm['조사일자'] || itm['날짜'] || itm['일자'] || itm['Date'] || itm['등록일자'];
    
    // 정말 날짜 필드가 존재하지 않을 때만 오늘 날짜가 쓰임
    if (!dStr) dStr = fallbackDateStr;
    
    // 이름 공백 제거 등으로 하드 매핑
    let isNm = itm['물품분류이름'];       
    if (isNm) {
      const cleanNm = isNm.replace(/\s/g, ''); // 띄어쓰기 전부 제거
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
    Logger.log(`총 ${rowsToAppend.length}일 간의 데이터가 누적 적재되었습니다.`);
  } else {
    Logger.log("이미 모든 데이터가 최신으로 시트에 존재합니다.");
  }
  
  return true;
}

/**
 * 2. 공공데이터포털 일일 데이터 수집 (스케줄러용) - ODCloud 호환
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
  const fallbackDateStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd');
  
  items.forEach(itm => {
    let dStr = itm['기준일자'] || itm['날짜'] || itm['일자'] || itm['Date'] || itm['등록일자'] || fallbackDateStr;
    let isNm = itm['물품분류이름'];       
    if (isNm) {
      const cleanNm = isNm.replace(/\s/g, ''); // 공백 제거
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
  const basePrices = [9000, 2100, 2500, 16000, 2200, 26000];
  const volatilities = [0.02, 0.015, 0.018, 0.03, 0.015, 0.025];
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
      row.push(Math.round(basePrices[m] * 100) / 100);
    }
    data.push(row);
  }
  
  if (data.length > 0) sheet.getRange(2, 1, data.length, HEADERS.length).setValues(data);
  return "더미 데이터 생성이 완료되었습니다.";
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
  
  const rawData = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
  const result = {};
  
  for (let i = 1; i < HEADERS.length; i++) {
    result[HEADERS[i]] = [];
  }
  
  rawData.forEach(row => {
    let dateStr = row[0];
    if (typeof dateStr === 'object') {
      dateStr = Utilities.formatDate(dateStr, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    }
    for (let c = 1; c < HEADERS.length; c++) {
      const metalNm = HEADERS[c];
      const price = Number(row[c]);
      if (price > 0) result[metalNm].push({ date: dateStr, price: price });
    }
  });
  
  for (const key in result) {
    if (result[key].length === 0) delete result[key];
  }
  
  return JSON.stringify(result);
}
