# LME Index Simulation 적용 프로필

e2e-playbook 범용 절차를 LME 비철금속 시세·환율 대시보드(Google Apps Script 웹앱)에 쓸 때의 기준이다.
범용 절차(`phases.md`, `checklist.md`)는 그대로 두고, 이 파일이 화면·데이터·현장 기준을 덧붙인다.

## 1. 앱 구조 (2026-12-28 기준, 커밋 6003330)
- 형태: Google Apps Script 웹앱. 서버 `Code.gs`, 화면 `Index.html` 한 장. 데이터는 바인딩된 구글 시트의 `Data` 탭.
- 시트 열: `Date, 구리, 납, 아연, 니켈, 알루미늄 합금, 주석, 환율(KRW/USD)` (`HEADERS`, `Code.gs`).
- 스크립트 속성: `API_KEY`(공공데이터포털), `BOK_API_KEY`(한국은행 ECOS). 값은 코드·문서·대화에 절대 쓰지 않는다.
- 배포: Apps Script "웹앱" 배포 URL(`/macros/s/…/exec`). 저장소와 Apps Script 편집기 사이에 clasp 연결이 없어서, 저장소 병합이 곧 운영 반영은 아니다. 운영 반영은 사용자가 편집기에 붙여 넣고 "새 버전 배포"를 해야 한다.
- 접근: 2026-12-28 점검 때 배포 URL이 구글 로그인 화면으로 넘어갔다(웹앱 접근 권한이 "Google 계정 보유자" 또는 "나만"). 로그인 없이 화면을 볼 수 없으므로 화면 점검은 코드 근거로 하고, 미확인으로 표시한다.

### 화면 영역 (`Index.html`, 라우트 없음 · 한 페이지)
| 영역 | 요소 ID | 하는 일 |
|---|---|---|
| 헤더 | 테마 선택, `#new-data-badge`, 도움말, 새로고침 | 테마 전환, 신규 데이터 표시, `getDashboardData` 재호출 |
| 변동성 리뷰 | `#cards-container`, `#exchange-rate-badge` | 금속별 최신가·전일/7일/30일 평균 대비, 최신 환율 |
| 통합 트렌드 | `#forecastModel`, `#trendRange`, `#metal-checkboxes`, `#trendChart` | 기간 선택, 금속 켜고 끄기, 30일 예측선(선형/이동평균/이중·삼중 지수평활), 환율 배경 |
| 1:1 진단 | `#corrMeta1`, `#corrMeta2`, `#corrChart`, `#corr-interpretation` | 60일 이중축 비교, 피어슨 r 해석 문구 |
| Raw Data | `#dt-head`, `#dt-body`, Excel 다운로드 | 전체 표, SheetJS로 xlsx 내보내기 |

### 서버 함수 (`Code.gs`)
| 함수 | 역할 | 호출 |
|---|---|---|
| `doGet` | Index.html 제공 | 웹앱 URL |
| `getDashboardData` | 시트 → JSON, 10분 캐시 | 화면 `google.script.run` |
| `fetchLMEData` | 공공데이터 API → 시트 반영, 이상감지 메일, 캐시 삭제 | 시간 트리거(설정 여부 미확인) |
| `getBOKExchangeRates`, `backfillExchangeRates` | ECOS 원/달러 환율 | `fetchLMEData`, 수동 |
| `checkAnomaliesAndAlert` | 30일 평균 대비 ±5% 메일 | `fetchLMEData` |
| `generateDummyData`, `testAnomalyEmail` | 개발용 | 수동 |

## 2. LME 시세·환율 시나리오 축
시나리오는 "수집 → 저장 → 조회 → 분석 → 판단" 한 바퀴를 단위로 만든다.

| 축 | 볼 것 | 근거 |
|---|---|---|
| 수집 | 매일 트리거가 돌고, 실패 시 재시도·알림이 있는지 | `fetchLMEData`, 트리거 설정 |
| 결측 | 금속별로 빠진 날(LME 휴장, API 누락)이 있어도 날짜가 어긋나지 않는지 | `getDashboardData`, 차트·표 |
| 휴일 | 한국 공휴일(환율 없음)과 영국 공휴일(LME 휴장)이 다를 때 | 환율 열, 트렌드 배경 |
| 기간 | 2주·1개월·2개월·전체에서 라벨과 값이 같은 날짜를 가리키는지 | `drawTrendChart` |
| 예측 | 모델별 30일 예측이 영업일 기준으로 이어지는지 | `getForecast` |
| 상관 | 두 금속의 같은 날짜끼리 짝지어 r을 계산하는지 | `drawCorrChart` |
| 이상감지 | ±5% 경보 메일이 실제 급등락에만 가는지 | `checkAnomaliesAndAlert` |
| 성능 | 첫 화면 시간, 캐시 적중, 데이터가 수년 쌓였을 때 | `getDashboardData`, `buildTable` |

## 3. 추가 체크리스트 (범용 `checklist.md`에 더해)
- [ ] 금속별 시계열 길이가 달라도 같은 x축 위치는 같은 날짜다.
- [ ] 상관계수는 두 시계열이 모두 값이 있는 날짜만 쓴다.
- [ ] 캐시는 데이터가 수년 쌓여도(100KB 넘어도) 저장된다.
- [ ] 표 1,000행 이상에서도 화면이 멈추지 않는다(행마다 innerHTML += 금지).
- [ ] API 키가 없을 때 한국어 안내와 함께 멈추고, 화면 조회는 막히지 않는다.
- [ ] 수집 실패는 로그와 메일로 알 수 있다(조용히 실패하지 않는다).
- [ ] 스크립트 속성 값(API 키)을 로그·화면·문서에 남기지 않는다.

## 4. 병합·배포 규칙 (이 저장소)
- 사용자 저장 규칙: "내 앱 저장소 PR을 CI 통과 뒤 병합하기"는 묻지 않고 해도 된다. 범용 절차의 "사용자 병합 승인" 게이트보다 이 규칙이 우선한다.
- Apps Script 운영 배포(편집기 반영, 새 버전 배포, 트리거·스크립트 속성 변경)는 사용자 승인 뒤에만 한다.
- CI는 `.github/workflows/ci.yml`(문법 검사 + `tools/check.mjs` 단위 테스트). 실제 Apps Script 런타임은 CI에서 돌지 않는다.

## 2단계 일일 연동 점검 포인트
- 운영 가이드: `docs/2단계_시세연동_운영가이드.md`
- 단위 테스트: `node --test tools/check.mjs`의 "일일 연동" 묶음(요일·직전 평일, Metals.Dev 해석, 주석 lb→톤, 환율 방향, 키 가림, 시트 갱신·실패 기록)
- 운영 확인: `IF_Log` 시트 최근 줄이 `OK`/`WARN`인지, `Data` 마지막 날짜가 직전 평일인지, 주석 값이 톤 단위(수만 달러)인지
- 키 값은 코드·문서·로그에 남기지 않는다(스크립트 속성만 사용, `redactSecrets_`로 가림)
