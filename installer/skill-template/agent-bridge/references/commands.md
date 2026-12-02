# 명령

모든 명령은 [SKILL.md](../SKILL.md)의 세 변수(`$bridgeNode`, `$bridgeCli`, `$bridgeRoot`)를 쓴다. 옵션은 `--이름 값` 쌍이다. 본문과 JSON은 UTF-8 파일로 만들고, 경로를 인수로 넘긴다. 본문 길이 제한은 없다. 48 KiB를 넘는 본문은 브리지가 `.bridge/bodies`에 그대로 저장하고 받는 채팅에는 그 파일 경로를 보낸다.

## 채팅 찾기

```powershell
& $bridgeNode $bridgeCli whoami --root $bridgeRoot
& $bridgeNode $bridgeCli discover --root $bridgeRoot
& $bridgeNode $bridgeCli discover --root $bridgeRoot --app codex --models false
```

- **`whoami`:** 이 명령을 실행한 채팅(앱·ID·제목·권한 분류)과 알아낸 방법을 보여 준다. 아무것도 보내지 않는다.
- **`discover`:** Codex·Claude·Antigravity 채팅을 최근순으로 모두 보여 준다. 각 줄의 `address`(예: `codex:01a1…`)를 `--to`에 그대로 쓴다. 기본 채팅에는 `registered: true`가 붙는다. `--models false`는 모델 읽기를 건너뛰어 빠르다.

## 새 채팅 만들기

받을 채팅이 없으면 만들어서 보낸다.

```powershell
& $bridgeNode $bridgeCli new --root $bridgeRoot --app codex --title '리팩터링 검토' --model gpt-6-astra --effort xhigh --body-file 'C:\작업\request.txt'
& $bridgeNode $bridgeCli new --root $bridgeRoot --app gemini --title '문장 다듬기' --model flash --body-file 'C:\작업\request.txt'
& $bridgeNode $bridgeCli new --root $bridgeRoot --app claude --folder 'C:\작업' --body-file 'C:\작업\request.txt'
& $bridgeNode $bridgeCli send --root $bridgeRoot --to 'codex:new:리팩터링 검토' --kind task --body-file 'C:\작업\request.txt'
```

- **출력:** `chat`(`app:<id>`), `title`, `state`. 이후 같은 채팅에는 `--to <chat>`으로 보낸다.
- **제목:** `YYYY.MM.w#-<제목>`. 날짜가 없으면 붙인다. `--title`이 없으면 본문 첫 줄을 쓴다.
- **Codex:** `--model`·`--effort`(none·minimal·low·medium·high·xhigh·max·ultra)·`--folder`(이미 있는 Codex 프로젝트 폴더)·`--project`. 기존 Codex 채팅 이름으로 만들고 그 화면에 기록이 남는다. 호출 채팅은 이 채팅(Codex일 때) → `--via codex:<채팅>` → 브리지·시험·대기 채팅 순이다.
- **Antigravity:** `--model`(flash_lite·flash·pro·모델 ID)과 `--title`만 쓴다.
- **Claude:** `--folder`만 쓴다. 새 세션 창에 프롬프트가 채워지고 사용자가 전송을 눌러야 시작한다(`state: awaiting-user-submit`).
- **첫 메시지:** 새 채팅의 claim·reply 명령은 `--chat <앱>:self`(이 명령을 실행하는 채팅)를 쓴다. 결과는 보낸 채팅으로 돌아온다.

## 기본 채팅 등록과 연결 확인(선택)

```powershell
& $bridgeNode $bridgeCli join --root $bridgeRoot --agent <codex|claude|gemini>
& $bridgeNode $bridgeCli selftest --root $bridgeRoot
& $bridgeNode $bridgeCli verify --root $bridgeRoot --record-versions true
& $bridgeNode $bridgeCli versions --root $bridgeRoot
```

- **`join`:** 실행한 채팅을 그 앱의 기본 채팅으로 정한다. `--to <앱>`만 쓸 때 이 채팅으로 간다. 보내기·받기에는 필요 없다.
  - Codex와 Antigravity는 확인 코드를 먼저 출력한다. 같은 채팅에서 `next` 명령을 실행해야 등록이 끝난다.
  - 권한 분류는 그 채팅의 실제 설정에서 읽는다.
  - 등록된 앱이 두 개뿐이면, 없는 앱의 역할을 남은 앱에 나눈 분업표가 자동으로 만들어진다.
- **`selftest`:** 기본 채팅이 있는 앱 쌍마다 ping을 한 번 보낸다. 같은 날 다시 실행하면 아무것도 새로 보내지 않는다.
- **`verify --record-versions true`:** 지금 앱 버전으로 주고받은 기록을 연결 확인 기준으로 남긴다.
- **`versions`:** 앱 버전이 기준과 같은지 읽기만 한다.

## 일 맡기기

```powershell
& $bridgeNode $bridgeCli send --root $bridgeRoot --to 'codex:2026.11.w2-프론트엔드 UX 요구 정리' --kind task --body-file 'C:\작업\request.txt'
& $bridgeNode $bridgeCli send --root $bridgeRoot --to 'claude:<세션 ID 또는 local_ 호스트 ID>' --kind task --body-file 'C:\작업\request.txt'
& $bridgeNode $bridgeCli delegate --root $bridgeRoot --task-type writing --task-file 'C:\작업\task.json'
```

- **같은 앱의 다른 채팅:** `--to 'claude:<다른 Claude 채팅 제목>'`처럼 같은 앱도 된다. 그 앱의 내부 경로(Claude 세션 파이프, Codex 스레드 간 전송, Antigravity agentapi)로 간다. 자기 자신에게는 보낼 수 없다. 같은 앱이면 에이전트가 앱 자체 기능(Claude `ListAgents`·`SendMessage` 등)을 바로 써도 된다.
- **`--from`:** 생략한다. 브리지가 실행한 채팅을 알아낸다. 다른 채팅 이름으로 보내야 할 때만 `--from <앱>:<ID>`를 쓴다.
- **`--to`:** `<앱>:<제목>` 또는 `<앱>:<ID>`. 제목은 정확히 같은 제목, 없으면 제목에 포함된 글자로 찾는다. 여러 개면 가장 최근 채팅이다. `<앱>`만 쓰면 기본 채팅, 없으면 가장 최근 채팅이다. 고른 채팅은 결과의 `resolution`에 있다.
- **`delegate`:** 받는 앱은 `--task-type`의 역할표가 고른다. 그 앱의 기본 채팅, 없으면 가장 최근 채팅으로 간다. 특정 채팅에 맡기려면 `--session-id <채팅 ID>`를 준다.

`task.json` 예시:

```json
{
  "taskId": "chapter-review",
  "revision": 1,
  "objective": "3장 초안의 흐름을 검토하고 고친 안을 review.md에 쓴다.",
  "readOrder": [{"path": "C:/작업/chapter3.md"}],
  "writeScope": ["C:/작업/review.md"],
  "doNotChange": ["C:/작업/chapter3.md"],
  "doneWhen": ["review.md에 문제점과 고친 문장이 있다."]
}
```

- **`taskId`와 `revision`:** 같은 `taskId`·`revision`은 같은 메시지다. 일부러 새로 시키려면 `revision`을 올린다.
- **쓰기 예약:** `writeScope`는 쓰기 예약된다. 진행 중인 다른 위임과 겹치면 보내지 않고 `write-scope-reserved`로 알려 준다. 예약은 `reservations`로 보고, 버려진 작업은 `release --id <위임 ID>`로 푼다.

## 회신과 마감

받은 메시지에 같은 명령이 이미 들어 있다. `--chat`은 받는 채팅(이 채팅), `--to`는 보낸 채팅이다.

```powershell
& $bridgeNode $bridgeCli claim --root $bridgeRoot --agent <내 앱> --id '<받은 메시지 ID>' --chat '<내 앱>:<이 채팅 ID>'
& $bridgeNode $bridgeCli reply --root $bridgeRoot --agent <내 앱> --id '<받은 메시지 ID>' --chat '<내 앱>:<이 채팅 ID>' --to '<보낸 앱>:<보낸 채팅 ID>' --kind result --body-file 'C:\작업\result.txt'
& $bridgeNode $bridgeCli receive --root $bridgeRoot --agent <내 앱> --id '<받은 결과 ID>'
```

- **`claim`:** `--chat`이 메시지를 받은 채팅과 다르면 거부한다. 다른 채팅이 일을 가로채지 못하게 하는 장치다. 같은 앱의 채팅끼리 주고받은 메시지는 `--chat` 없이 claim·`receive`할 수 없고, 보낸 채팅은 회신할 수 없다.
- **`reply`:** 결과에는 완료·실패·막힘, 짧은 요약, 산출물 경로, 확인한 내용을 적는다. 같은 본문으로 다시 실행해도 같은 결과로 처리된다. 회신은 언제나 원래 보낸 채팅으로 간다.
- **`receive`:** 받은 결과를 반영한 뒤 기록만 남긴다. 상대에게는 아무것도 가지 않는다.

## 대기와 복구

```powershell
& $bridgeNode $bridgeCli inbox --root $bridgeRoot --agent <내 앱> --chat '<내 앱>:<이 채팅 ID>' --include-bodies false
& $bridgeNode $bridgeCli flush --root $bridgeRoot --to <앱>
& $bridgeNode $bridgeCli check --root $bridgeRoot --id '<메시지 ID>'
& $bridgeNode $bridgeCli resume --root $bridgeRoot --id '<메시지 ID>'
& $bridgeNode $bridgeCli scope-check --root $bridgeRoot --id '<위임 ID>'
```

| 상태 | 뜻 | 할 일 |
|---|---|---|
| `queued` | 받는 앱이 꺼져 있어 보관 중 | 앱을 켠 뒤 `flush` 한 번 |
| `pending-receipt` | 응답 시간 초과, 접수 여부 불명확 | 필요할 때 `check` 한 번 |
| `recipient-observed`·`received` | 상대가 받음 | 다시 보내지 않는다 |
| `send-blocked` | 보내지 않음(이유는 `nextAction`) | 원인을 고친 뒤 같은 ID로 `resume` |
| `write-scope-reserved` | 다른 위임과 쓰기 범위가 겹침 | 그 작업을 기다리거나 `release` 뒤 다시 보냄 |

- **`flush`:** 대기 메시지를 개수 제한 없이 모두 한 번씩 보낸다. 한 메시지가 실패해도 나머지는 계속 보낸다(`resume-failed`로 표시). 개수를 줄이려면 `--limit <n>`.
- **종료 코드:** exit 0은 정상(대기 포함), exit 2는 조치 필요, exit 1은 입력·실행 오류다.
- **`scope-check`:** 회신 없이 끝난 위임을 기록 없이 지금 상태와 비교한다.

## 오류 자가복구와 Git 리포트 · 관리자 수신

```powershell
& $bridgeNode $bridgeCli incidents --root $bridgeRoot
& $bridgeNode $bridgeCli incident --root $bridgeRoot --id '<incidentId>'
& $bridgeNode $bridgeCli doctor --root $bridgeRoot
& $bridgeNode $bridgeCli repair --root $bridgeRoot --incident '<incidentId>' --mark-fixed '원인과 수정 요약' --verified-by-test true
& $bridgeNode $bridgeRoot\bin\agent-bridge.mjs report-config --root $bridgeRoot --repo '<owner/repo>' --mode auto
& $bridgeNode $bridgeCli report --root $bridgeRoot --incident '<incidentId>' --dry-run true
& $bridgeNode $bridgeCli report --root $bridgeRoot --incident '<incidentId>' --mode auto
& $bridgeNode $bridgeCli reports --root $bridgeRoot --repo '<owner/repo>'
& $bridgeNode $bridgeCli intake --root $bridgeRoot --repo '<owner/repo>' --branch 'fix/incident-...' --apply true
```

- **`doctor` / `repair`:** 손상된 `config.json`(백업에서 복원)·`verified-app-versions.json` 격리, 만료 코드 정리, 분업표·관리 스킬 동기화, ZIP 설치용 소스 기준선(`.bridge/source-baseline`) 보존, 대기 메시지 전달을 수행한다. 로컬 수정을 되돌리려면 `repair --restore-baseline true`.
- **`report`:** 개인 경로(`<USER_HOME>`·`<BRIDGE_ROOT>`), UUID, 토큰, 대화 본문을 모두 제거하고 누출 검사를 통과한 뒤 제출한다.
  - `--mode branch`: 사용자의 현재 작업 트리를 건드리지 않고 격리된 임시 Git 작업 폴더에서 `fix/incident-...`(코드 수정 포함) 또는 `report/incident-...` 브랜치를 원격에 push한다(`--pr true`면 PR 생성 시도, `--fork true`면 포크 경유 허용).
  - `--mode issue`: `gh issue create`(또는 `GITHUB_TOKEN`, 없으면 미리 채워진 이슈 등록 URL + 로컬 번들)로 환경 정보와 `git apply` 패치를 올린다.
  - `--mode auto`(기본): 원격 브랜치 push를 먼저 시도하고 권한 거부 시 이슈·번들로 자동 전환한다.
- **`reports` / `intake`(관리자용):** 원격에 올라온 `fix/incident-*`·`report/incident-*` 브랜치와 `[agent-bridge-incident]` 이슈를 조회하고, `.bridge/intake/<id>/`에 검증 후 스테이징하며 `--apply true` 또는 `--checkout <브랜치>`로 백업과 함께 반영한다.
