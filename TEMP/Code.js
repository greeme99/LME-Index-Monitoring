// 앱 구동 전 세팅 사항
var SHEET_NAME = 'LME_Data';

function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.appendRow(['날짜', '구리', '알루미늄', '아연', '납', '니켈', '주석']);
    sheet.getRange(1, 1, 1, 7).setFontWeight('bold').setBackground('#f3f3f3');
    Logger.log("시트(Sheet) 초기화 완료.");
  }
  createDailyTrigger();
}

// 1. 웹앱 라우팅 함수
function doGet(e) {
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('LME 시세 분석 및 예측 대시보드')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// 2. LME 데이터 수집기 (네이버 개편으로 인한 대체 로직 반영)
function fetchLMEData() {
  // [오류 원인 안내] 
  // 기존 네이버 금융(finance.naver.com)의 'materialList.naver' 페이지가
  // 최근 네이버 서비스 개편으로 완전히 삭제되어 404 에러가 발생합니다.
  // 현재 네이버는 6대 비철금속을 일괄 제공하는 무료 웹페이지를 지원하지 않습니다.
  
  // [실제 데이터 연동을 위한 권장 사항]
  // 상용화를 위해서는 '공공데이터포털(data.go.kr)'에서 제공하는 
  // [한국광해광업공단_일일광물가격 API] 무료 키를 발급받아 연동하는 것이 유일한 해법입니다.
  // 
  // 일단 현재 테스트 및 UI 디버깅(Phase 5) 차질이 없도록, 최근 LME 평균가 기반으로
  // 실제와 유사한 변동성(-2% ~ +2%)을 가지는 [테스트용 모의 데이터]를 반환하게 구성했습니다.

  var basePrices = {
    '구리': 8950.00,
    '알루미늄': 2340.00,
    '아연': 2450.00,
    '납': 2120.00,
    '니켈': 16800.00,
    '주석': 27500.00
  };
  
  var metals = ['구리', '알루미늄', '아연', '납', '니켈', '주석'];
  var results = {};
  
  // 시세 흐름을 부드럽게 만들기 위해 기존 시트값이 있으면 그 값을 기준으로 등락 시뮬레이션
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);
  var lastRow = sheet ? sheet.getLastRow() : 0;
  
  metals.forEach(function(metal) {
    var prevPrice = basePrices[metal];
    // 만약 이전 날짜의 데이터가 시트에 있다면 그 가격을 가져옵니다.
    if(lastRow > 1) {
      // 헤더 [날짜, 구리, 알루미늄, 아연, 납, 니켈, 주석]
      var colIdx = metals.indexOf(metal) + 2; 
      var val = parseFloat(sheet.getRange(lastRow, colIdx).getValue());
      if(val > 0) prevPrice = val;
    }
    
    // 전일 대비 -2% ~ +2% 랜덤 등락 (테스트용)
    var volatility = 1 + ((Math.random() * 4) - 2) / 100;
    var newPrice = prevPrice * volatility;
    
    results[metal] = parseFloat(newPrice.toFixed(2));
  });
  
  return results;
}

// 3. 일일 데이터 누적 실행 함수
function runDailyCrawler() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);
  if(!sheet) {
    setup();
    sheet = ss.getSheetByName(SHEET_NAME);
  }
  
  var dataList = fetchLMEData();
  var todayStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
  
  // 오늘 날짜 데이터가 이미 시트에 반영되었는지 중복 체크
  var lastRow = Math.max(sheet.getLastRow(), 1);
  var prevRowData = null; // 변동폭 분석을 위한 전일 데이터 저장 변수

  if (lastRow > 1) {
    prevRowData = sheet.getRange(lastRow, 1, 1, 7).getValues()[0]; // [날짜, 구리, 알루미늄, ...]
    var lastDateVal = prevRowData[0];
    var lastDateStr = "";
    if (lastDateVal instanceof Date) {
      lastDateStr = Utilities.formatDate(lastDateVal, Session.getScriptTimeZone(), "yyyy-MM-dd");
    } else {
      lastDateStr = String(lastDateVal);
    }
    
    if(lastDateStr === todayStr) {
      Logger.log("Today's data already exists.");
      return; 
    }
  }
  
  // 시트에 추가 [날짜, 구리, 알루미늄, 아연, 납, 니켈, 주석]
  var newRow = [
    todayStr,
    dataList['구리'] || "",
    dataList['알루미늄'] || "",
    dataList['아연'] || "",
    dataList['납'] || "",
    dataList['니켈'] || "",
    dataList['주석'] || ""
  ];
  sheet.appendRow(newRow);
  Logger.log("데이터 누적 완료(Data Appended): " + JSON.stringify(newRow));
  
  // (Phase 6) 이메일 알림 조건 확인 및 발송
  if (prevRowData) {
    checkAndSendAlertEmail(newRow, prevRowData);
  }
}

// 4. 일일 트리거 생성 (매일 11:00 AM)
function createDailyTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'runDailyCrawler') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  
  ScriptApp.newTrigger('runDailyCrawler')
    .timeBased()
    .atHour(11)
    .everyDays(1)
    .create();
  
  Logger.log("Daily trigger set at 11 AM.");
}

// 5. 프론트엔드 연결용 API
function getAppDashboardData() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);
  if(!sheet) return "[]";
  
  var dataRange = sheet.getDataRange();
  var values = dataRange.getValues();
  if(values.length <= 1) return "[]";
  
  var headers = values[0];
  var result = [];
  // 데이터는 두 번째 줄부터 존재
  for (var i = 1; i < values.length; i++) {
    var row = values[i];
    var obj = {};
    for (var j = 0; j < headers.length; j++) {
      var val = row[j];
      // 날짜 포맷 규격화
      if (j === 0 && val instanceof Date) {
        val = Utilities.formatDate(val, Session.getScriptTimeZone(), "yyyy-MM-dd");
      }
      obj[headers[j]] = val;
    }
    result.push(obj);
  }
  return JSON.stringify(result);
}

// 6. 급등락 이메일 알림 (Phase 6 추가 기능)
function checkAndSendAlertEmail(newRow, prevRow) {
  // 스크립트 편집기에서 직접 실행하여 파라미터가 없는 경우를 방지하는 방어 코드
  if (!newRow || !prevRow) {
    Logger.log("이 함수는 runDailyCrawler 내부에서 호출되어야 합니다.");
    return;
  }
  
  var ALERT_THRESHOLD = 3.0; // 3% 이상 급등락 시 알람 발생 기준치
  var metals = ['구리', '알루미늄', '아연', '납', '니켈', '주석'];
  var alertMessage = "";
  
  // newRow와 prevRow 인덱스 1~6 반복 (0은 날짜)
  for (var i = 1; i <= 6; i++) {
    var currentPrice = parseFloat(newRow[i]);
    var previousPrice = parseFloat(prevRow[i]);
    
    if (!isNaN(previousPrice) && previousPrice > 0) {
      var diff = currentPrice - previousPrice;
      var diffPct = (diff / previousPrice) * 100;
      
      if (Math.abs(diffPct) >= ALERT_THRESHOLD) {
        var direction = diff > 0 ? "상승 📈" : "하락 📉";
        // 메세지에 해당 금속 내역 추가
        alertMessage += "📍 " + metals[i-1] + ": $" + previousPrice.toLocaleString() + " ➔ $" + currentPrice.toLocaleString() 
                     + " (" + direction + " " + Math.abs(diffPct).toFixed(2) + "%)\n";
      }
    }
  }
  
  // 감지된 급등락이 있을 경우 이메일 발송
  if (alertMessage !== "") {
    var targetEmail = Session.getActiveUser().getEmail(); // 스크립트 실행자(소유자) 본인 이메일
    if (!targetEmail) {
      Logger.log("이메일 주소를 감지하지 못했습니다.");
      return;
    }
    
    var currentStrDate = newRow[0];
    var subject = "⚠️ [LME 시세 알림] 비철금속 가격 급등락 발생 (" + currentStrDate + ")";
    var body = "다음과 같이 설정한 임계값(±" + ALERT_THRESHOLD + "%) 이상의 가격 변동이 감지되었습니다.\n\n" 
             + alertMessage 
             + "\n\n현재 설정된 대시보드 웹앱으로 접속해 차트와 상관관계 분석을 확인하세요.";
             
    MailApp.sendEmail(targetEmail, subject, body);
    Logger.log("급등락 알림 이메일 발송 성공: " + targetEmail);
  }
}
