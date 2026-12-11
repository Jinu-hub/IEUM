# W50 TODO (2026-12-07 ~ 12-13)

W49_TODO.md의 남은 것을 옮겨 시작. 한 일은 `W50.md`.

# 남은 것

## 1. 지금 우선

현재 중심은 **프롬프트 DB 연결(1-4)**과 **Flue 에이전트 품질 개선(3-3)**.

### 1-4. 프롬프트 DB 연결 확인

- [ ] **테스트 끝나면 반드시 원복**: `flue/.dev.vars`의 `PROMPTS_SUPABASE_URL` / `KEY` 주석 해제 + 로컬 Worker 재시작. 원복 전에 최종 지시문을 DB에 새 버전으로 넣을지 정함.
- [ ] 프롬프트 DB 데이터 넣기: `services` ieum, 9개 agent 전체(`signal-extractor`, `core-*`, `daily-report-*`, `weekly-*`), 코드 기본값 기준(`core-interpreter`는 `v1.1`, 나머지 `v1.0`), `prompt_releases` default. 레거시 `signalsMode: "signals"` 비교를 쓸 때만 `core-interpreter`의 `RAW_INPUT` 문단이 코드와 일치해야 함.
- [ ] 로컬에서 `/core/generate`, `/report/generate`, `/weekly/*`로 `prompt_version` 확인 후 배포(`wrangler secret put`).

### 3-3. 품질 개선

평가 기반
- [ ] 평가 세트 구성: 2026-10-09 + 성격 다른 평일 3일 + 평가 러너(`evaluate: true`는 미구현 제안).
- [ ] 모델 교체 비교 및 `medium` 추론 강도 재비교(평가 세트 뒤).

입력·Core
- [ ] `CoreInterpreter v1.1` 인명 원문 유지(한자 변환 금지) 경과 확인 후 코드 검증 보강 여부 결정(2026-12-02).
- [ ] Interpreter 남은 문제: overview에서 중요 항목 빠짐, 첫 제출의 묶기 부족, 제목·key 품질, 범위 흔들림·겹침·나뉨, 사람 대응표.
- [ ] 입력 개선: GitHub Slack 앱 빈 본문, Redmine 봇 티켓 목록 보강용.
- [ ] SignalExtractor: `targets.pipeline_options` 마이그레이션(`0046`) DB 적용 확인, 다일 비교(10/09 `raw+signals` 3회는 우위 미확인), 간접 호칭 처리.

일간·주간 리포트
- [ ] DailyReportFinalizer(`v1.0`, 구 v3) 실행 확인: 합치기·나누기 실제 효과, `report_finalizer_failed` 대비책 경고 노출.
- [ ] 일간 리포트 내용: Writer의 "Minor may be left out" 생략 기준, `#77`처럼 바뀌는 티켓 표기, highlight/topics 겹침(#22540).
- [ ] 주간 리포트 문장 품질(분류별 토픽·Writer). 형태는 확인됨.

## 2. 리포트 발송·배포 후속

경과는 `works/daily-report.md`, `works/weekly-report.md`.

- [ ] GitHub Actions 일간 자동 송신 시크릿 등록(`FLUE_API_TOKEN`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `RESEND_API_KEY`, `SLACK_BOT_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY`) 및 `workflow_dispatch` 1회 동작 확인.
- [ ] 앱 Vercel 첫 배포(`works/vercel-deploy.md`).
- [ ] 시크릿 노출 정리: 루트 `.env` 형식 깨진 줄 정리 및 이미 찍힌 토큰 교체 여부 결정(GitHub/Slack 평문 로그는 2026-12-11 제거).
- [ ] 메일 HTML 실제 클라이언트 확인: Outlook·다크 모드·모바일 폭(일간·주간). 주간 Gmail 테이블 레이아웃은 2026-12-02 반영.
- [ ] IEUM 도메인 확정 후: 발송 도메인을 `mail.linkverse.app`에서 IEUM으로 이전(일간·주간) + 리포트 아이콘을 `assets.<IEUM 도메인>`에서 서빙(`daily-report.ts`의 `ICONS`). 그때까지는 jsDelivr(`@main`) 사용.
- [ ] 실패 기록 개선: Worker 연결 실패 문구에 경로·주소 포함(`flue.ts`), Flue 비반려 오류의 failed 행 `error_message` 원인 추출(`runAgent`), Core/Report 실패 시 run step이 `collect_data`에 머무는 문제(`target-processing.ts`).
- [ ] 실제 수신자 전환: 테스트 수신자 고정(`send-mails.tsx`, `weekly-report.run.ts`)을 대상 수신자로 전환.

## 3. 나중에 천천히

### 3-4. 구조와 스키마 정리

- [ ] contracts 맞추기, 안 쓰는 테이블·step enum 정리.
- [ ] Skill / Subagent 필요 여부 검토(평가 세트 뒤).

## 4. 순서 미정

- [ ] 4-1. Cron 연결: 주간 리포트 자동화(현재 로컬 `weekly-report.run.ts`만 저장·발송, Worker `/weekly/*`는 미저장) + 일간을 Vercel Cron으로 옮길지 여부(일간은 2026-12-11 GitHub Actions 연결).
- [ ] 4-2. fetch 실패 구분(`partial`).

# 끝난 것

### 3-2. 테스트 날짜 고정 제거

- [x] `target-processing.ts`의 `DAILY_CORE_TEST_DATE` 제거, 타겟 타임존 기준 전날(`yesterdayInTimezone`) 자동 계산으로 전환(2026-12-11).

### W50 완료

- [x] 일별 리포트 GitHub Actions 자동 송신 워크플로(`.github/workflows/daily-report.yml`) 및 러너(`app/features/cron/daily-send.run.ts`) 추가, 평문 토큰 로그(`github/run.ts`, `integration-fetching.ts`) 제거(2026-12-11).
