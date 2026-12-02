# 오류 자가복구·Git 리포트·관리자 수신 (2026-11-27)

사용자마다 다른 Windows 환경이나 데스크톱 앱(Codex·Claude·Antigravity) 버전에서 `local-agent-bridge`를 실행하다 오류가 생겼을 때, **1) 사용자 환경에서 즉시 문제를 고쳐 작업을 이어 가게 하고**, **2) 개인정보·토큰 없이 에러 리포트나 수정 브랜치를 Git에 올려**, **3) 관리자가 한 명령으로 받아 검토·반영**할 수 있게 만든 기능이다.

상주 데몬·폴링·추가 API 키 없이, 오류가 발생한 순간의 로컬 JSON 기록과 일회성 CLI 명령만으로 동작한다.

## 전체 흐름

```
[사용자 PC 오류 발생]
   ├─ 1. 자동 수집: .bridge/incidents/inc-YYYYMMDD-<hash>.json (경로·UUID·토큰 비식별화)
   ├─ 2. 로컬 복구: `agent-bridge repair` (손상 설정 복원·스킬 동기화·대기열 전달·기준선 보존)
   ├─ 3. 코드 수정: 에이전트가 로컬 원인 코드 수정 → `node --test` 검증 → 사용자 작업 완료
   └─ 4. Git 공유: `agent-bridge report --mode auto`
         ├─ 푸시 권한 있음 → 격리 작업 폴더에서 `fix/incident-...` 브랜치 push (선택 PR)
         └─ 푸시 권한 없음 → `git apply` 패치가 포함된 GitHub 이슈 등록 (또는 번들+URL 생성)

[관리자 PC 수신·반영]
   ├─ 1. 목록 조회: `agent-bridge reports` (원격 `fix/incident-*` 브랜치 + `[agent-bridge-incident]` 이슈)
   ├─ 2. 안전 검수: `agent-bridge intake --branch ...` 또는 `--issue ...` (.bridge/intake/ 에 스테이징·경로 검증)
   └─ 3. 적용·검증: `--apply true` 또는 `--checkout review/...` (원본 자동 백업) → `node --test`
```

## 1. 자동 오류 수집과 비식별화 (`src/incident-repair.mjs`)

- **수집 시점:** `bin/agent-bridge.mjs`의 비정상 실행 오류 및 `requiresAttention: true` 전송 실패(`transportFailure`), 그리고 `installer/setup.mjs` 실패 시 `.bridge/incidents/<incidentId>.json`에 기록한다. 단순 옵션 오타·토큰 검증 거부는 제외하며, `.bridge`가 없는 미초기화 경로에는 폴더를 새로 만들지 않는다.
- **중복 방지:** `(surface, command, code, phase, topFrame)` 지문으로 하루 단위 동일 오류는 새 파일을 늘리지 않고 `occurrences`만 올린다.
- **비식별화(`sanitizeReportText`) 및 차단 가드(`assertCleanReportText`):**
  - 사용자 홈(`C:\Users\<이름>`, `/Users/<이름>`, `/home/<이름>`) → `<USER_HOME>`
  - 설치·상태 폴더 → `<BRIDGE_ROOT>`
  - 채팅·세션·메시지 UUID 및 `local_<UUID>` → `<UUID>`
  - GitHub 토큰(`ghp_`, `gho_`, `github_pat_`), API 키(`sk-`), `Bearer` 헤더, URL 내 자격 증명, 파이프 식별자, 이메일 → `<REDACTED>`
  - 메시지 본문(`body`), 프롬프트, 외부 발신자 토큰은 애초에 읽지도 담지도 않는다.
  - 업로드·커밋 직전 누출 검사가 한 번 더 돌며, 개인 경로나 비밀정보 패턴이 하나라도 남으면 전송을 거부한다.

## 2. 로컬 자가복구와 ZIP 설치 기준선 (`doctor` · `repair`)

- **안전 복구 항목(`repair`):**
  1. `.bridge/messages`, `receipts`, `incidents` 폴더 보장
  2. 손상된 `.bridge/config.json`을 `.bridge/config.corrupt-*.json`으로 격리하고 가장 최근의 정상 `config.backup-*.json`에서 자동 복원
  3. 손상된 `.bridge/verified-app-versions.json` 격리
  4. 만료된 `joins` 확인 코드(15분 경과) 및 방치된 `pending-new`(24시간 경과) 정리
  5. 앱 조합에 맞는 `.bridge/routing-profile.json` 재동기화
  6. Setup이 설치한 관리 대상 스킬(`agent-bridge`)이 구버전이거나 누락됐을 때(사용자 직접 수정 충돌이 없는 경우) 자동 갱신
  7. 닫혀 있던 앱이 켜진 뒤 남아 있는 미제출 대기 메시지(`flush --only-unsubmitted`) 전달
- **비-Git(배포 ZIP) 소스 기준선(`.bridge/source-baseline`):**
  - 일반 사용자는 배포 ZIP을 풀어 `.git` 없이 쓰는 경우가 많다. Setup 완료 시점과 첫 `repair` 실행 시 원본 소스(`bin/`, `src/`, `installer/`, `config/`, `test/` 등)를 `.bridge/source-baseline/`에 기록한다.
  - 덕분에 `.git`이 없는 폴더에서 에이전트가 사용자를 위해 `src/` 코드를 고쳐도, 내장 Myers 라인 비교기가 표준 `git apply` 호환 unified diff(`.patch`)를 정확히 만들어 낸다.
  - 로컬 핫픽스를 원래대로 되돌리려면 `agent-bridge repair --restore-baseline true`를 실행한다.

## 3. Git 리포트와 수정 브랜치 푸시 (`report` · `report-config`)

```powershell
node bin/agent-bridge.mjs report-config --repo <owner/repo> --mode auto --auto-submit false
node bin/agent-bridge.mjs report --incident <incidentId> --dry-run true
node bin/agent-bridge.mjs report --incident <incidentId> --mode auto
```

- **대상 저장소 결정 순서:** `--repo` 옵션 → `.bridge/config.json`의 `reporting.repository` → `package.json`의 `repository` → 현재 Git 원격(`upstream`, 없으면 `origin`).
- **`branch` 모드:** 사용자의 현재 작업 트리나 체크아웃된 브랜치를 절대 건드리지 않는다. `.bridge/report-work/<임시 UUID>`에 격리된 임시 Git 저장소를 열어 원격 `HEAD` 위에 허용된 소스 변경분과 `reports/incidents/<incidentId>.{json,md}`만 올려 `fix/incident-...`(또는 수정이 없으면 `report/incident-...`) 브랜치로 push한 뒤 임시 폴더를 지운다. `--fork true`면 쓰기 권한이 없을 때 본인 GitHub 포크로 push하고, `--pr true`면 `gh pr create`까지 시도한다.
- **`issue` 모드:** `gh issue create` → `GITHUB_TOKEN` REST API → 미리 채워진 이슈 생성 URL(`issues/new?...`) + 로컬 번들(`.bundle.json`, `.md`, `.patch`) 순으로 폴백한다. 이슈 본문에는 환경 요약표, 비식별화된 스택, `git apply` 가능한 `diff` 코드 블록, 기계 판독 메타데이터가 함께 들어간다.
- **`auto` 모드(기본):** 원격 URL이 있으면 브랜치 push를 먼저 시도하고, 권한 거부 등으로 실패하면 자동으로 `issue` 모드로 전환한다.
- **권한 경계:** 외부 발신자(`--sender-token-file`)나 동료 채팅의 요청만으로는 `repair`·`report`·`intake`를 실행할 수 없다.

## 4. 관리자 수신·적용 (`reports` · `intake`)

```powershell
# 1. 제보된 원격 브랜치(fix/incident-*, report/incident-*)와 열린 이슈 한눈에 보기
node bin/agent-bridge.mjs reports --repo <owner/repo>

# 2. 특정 브랜치나 이슈를 가져와 .bridge/intake/<id>/ 에 안전하게 스테이징·검증
node bin/agent-bridge.mjs intake --repo <owner/repo> --branch fix/incident-...
node bin/agent-bridge.mjs intake --repo <owner/repo> --issue 12

# 3. 원본 파일을 백업한 뒤 현재 트리에 바로 패치 적용(.git 유무 무관) 또는 검토 브랜치 생성
node bin/agent-bridge.mjs intake --repo <owner/repo> --branch fix/incident-... --apply true
node bin/agent-bridge.mjs intake --repo <owner/repo> --branch fix/incident-... --checkout true
```

- **경로 검증:** 수신한 패치에 허용된 저장소 경로 밖(`..`, 절대 경로, `.git/`, `.bridge/`, `runtime/`, `node_modules/`)이 하나라도 있으면 스테이징·적용 전에 즉시 거부한다.
- **비-Git 작업 폴더 호환:** 관리자가 Git 작업 트리가 아닌 배포 폴더에서 작업 중이어도 내장 패치 적용기가 문맥 일치 여부를 검사하고 `.bridge/intake/<id>/backup/`에 수정 전 원본을 백업한 뒤 원자적으로 반영한다.
