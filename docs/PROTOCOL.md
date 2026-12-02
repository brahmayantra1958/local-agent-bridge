# Agent Bridge Protocol v1

## 목적과 범위

같은 Windows 사용자 계정에서 실행되는 Codex, Claude Code Desktop, Gemini Antigravity의 지정 채팅을 연결한다. 공유 폴더는 영속 메시지 저장소이고, 네이티브 어댑터는 대상 채팅을 깨우는 입력 경로다. 네트워크 공개 서버나 별도 모델 API 키는 필요 없다.

## 메시지

필수 필드: version=1, id(UUID), from/to(codex|claude|gemini, 또는 아래 [외부 발신자](#외부-발신자-2026-11-09)의 `ext:<name>`), kind(task|progress|ping|pong|ack|result), body(봉투 안 UTF-8 최대 48 KiB), createdAt(ISO 8601), correlationId(UUID), replyTo(UUID 또는 null). 같은 채팅이 자기 자신에게 보내는 것은 거부한다(같은 앱의 다른 채팅은 아래 규칙으로 허용). replyTo가 있으면 원문의 목적지와 출처를 반대로 사용하고 correlationId를 유지한다.

2026-11-04 호환 확장: 선택 필드 `senderSession`, `recipientSession`은 실제 채팅의 식별자만 보존한다. 새 메시지는 `guardedDelivery:'claim-v1'`과 실행 전 claim 지침을 갖는다. 회신은 부모의 senderSession으로 돌아가며 설정 변경으로 대상을 옮기지 않는다. 식별자가 없는 옛 envelope도 읽을 수 있다. [현재 복구·claim 계약](TRANSPORT-EFFICIENCY-20261104.md).

2026-11-16 호환 확장(선택 필드, 옛 envelope 그대로 유효):
- `senderClass`(`bypass`|`prompting`): 브리지가 보내는 채팅을 직접 식별했을 때 그 채팅의 실제 권한 분류. 외부 발신자에는 없다.
- `bodyFile`(`{path, bytes, sha256, scope?}`): 48 KiB보다 긴 본문은 거부하지 않는다. `send`가 `.bridge/bodies/<id>.txt`에 전부 저장하고 봉투 body에는 그 경로를 읽으라는 안내만 둔다. 위임(delegation.v1)이면 `scope`에 writeScope·doNotChange를 보존해 예약과 결과 검사가 그대로 동작한다. 같은 ID에 다른 본문은 거부한다. 잘라내거나 여러 메시지로 나누지 않는다.

## 영속성과 전달 상태

1. 메시지를 임시 파일에 기록한 뒤 하드링크로 .bridge/messages/<id>.json에 원자적으로 게시한다. 목적지 파일이 있으면 기존 내용을 검증하고 전송을 반복하지 않는다.
2. persisted 기록 후 어댑터를 호출한다. Claude는 transport-written, Codex/Antigravity는 native-accepted를 기록한다.
3. 수신 에이전트가 receive를 실행하면 received를 기록한다. 이는 로컬 참여자의 명시적 확인이며 암호학적으로 인증된 신원 증명은 아니다.
4. 회신 메시지는 별도 UUID와 replyTo를 가진다. ping에는 pong을 한 번 보낸다. pong/ack에 자동 응답하지 않는다.
5. 타임아웃이나 실패는 delivery-error로 기록한다. `resume`은 원 ID로 미제출 실패를 이어가며, claim-v1 Codex 응답 시간 초과는 전체 미관측 증거와 최대 1회 제한을 적용한다. 수신자가 claim 규약을 지켜 중복 작업을 방지한다. 새 ID로 자동 대체하지 않는다.

전송 기록은 실행 성공 판정이 아니다. 어댑터의 `observation` 및 `check(id)`는 원 메시지에 연결된 관측을 별도 receipt로 저장한다. `recipient-observed`는 실제 대상 대화의 메시지, `execution-running`은 해당 턴의 실행, `execution-failed`는 해당 턴의 실행기 오류, `approval-pending`은 실제 호스트의 보류 이벤트, `delivery-rejected`는 해당 메시지의 거절/만료를 뜻한다. 증거가 부족하면 `delivery-unconfirmed`를 사용한다. 수신 확인 `received`를 대신 만들어 내지 않는다. 진단에는 본문·내부 추론·도구 인자·토큰을 포함하지 않는다.

`check`는 1회 조회이며 예약·폴링·재전송을 시작하지 않는다. 과거 실패와 후속 복구 요청은 분리한다. 대화 전체가 RUNNING이어도 그 상태를 과거 실패 메시지의 실행 성공으로 바꾸지 않는다. 실제 요청의 결과나 완료는 원 요청과 연결된 결과로 별도 확인한다.

동시 쓰기는 메시지별 파일을 분리한다. 수신 확인의 중복 호출은 기존 receipt를 반환한다. 현재 정확히 한 번 실행을 보장하지 않으며 수신자는 id를 기준으로 부작용을 중복 수행하지 않아야 한다.

## 앱별 계약

- Codex: 실행 중인 codex-app-tools named pipe. uint32 little-endian 길이 + JSON-RPC 2.0 프레임. tools/call의 send_message_to_thread를 사용한다. Codex는 호출 스레드(callerThreadId)를 받은 쪽에 `source_thread_id`로 보여 주므로, 등록된 Codex 채팅만 설정의 `codexCallerThreadId`를 쓰고 다른 Codex 채팅에는 받는 스레드 자신을 호출 스레드로 쓴다(다른 채팅을 출처로 노출하지 않는다). 메시지 본문에 원래 발신 앱을 표기한다.
- Claude: .claude/sessions의 살아 있는 세션 메타데이터와 peerProtocol=1, 동일 프로세스 시작 시각, 소문자 pipe 경로의 SHA-256으로 선택한 키 파일의 peerToken을 확인한다. 인증 줄 뒤 user 프레임을 보낸다. cross-session-message 래퍼에 출처와 실제 발신 권한 분류를 기입한다. 본문의 닫는 태그 접두사는 Claude 2.1.308의 정규형 검사에 맞는 백슬래시 형태로 이스케이프한다. 확인한 꺾쇠·슬래시 닮은꼴도 처리하며 원본 본문은 메시지 JSON에 보존한다. childToken이나 다른 세션의 신원은 사용하지 않는다. 받는 채팅의 `crossSessionInbound` hold/refuse 설정은 그대로 적용된다(아래 권한 차이 규칙). Claude 데스크톱 UI 복구(등록된 Codex 채팅이 Computer Use로 전달)는 등록된 Claude·Codex 채팅 쌍에만 쓴다.
- Antigravity: 실행 중인 Language Server 프로세스에서 localhost 포트와 CSRF 토큰을 재탐색한다. 전송은 해당 설치의 `agentapi send-message`를 사용해 기존 대화의 모델 선택 계약을 유지하며 모델/유료 플랜을 임의 지정하지 않는다. `GetCascadeTrajectory`에서 원 메시지의 턴을 구분해 실행 오류를 조회한다. 설정을 빠뜨린 원시 `SendUserCascadeMessage` 호출로 우회하지 않는다. 프롬프트가 Windows 명령줄 한도(약 30,000 UTF-16 단위)를 넘으면 전체를 `.bridge/bodies/<id>.gemini-prompt.txt`에 저장하고, 머리 줄(관측기가 맞추는 헤더·ID 줄)과 파일 경로만 보낸다. 거부하거나 자르지 않는다.

## 채팅 주소와 등록 없는 사용 (2026-11-16)

등록(join)은 선택이다. 등록은 앱별 기본 채팅과 이름만 정한다. 모든 명령이 등록 없이 동작한다.

- **보내는 채팅 자동 식별:** `send`·`delegate`·`image`·`recover`는 명령을 실행한 채팅을 앱의 명령 환경에서 읽는다. Claude는 `CLAUDE_CODE_SESSION_ID`(+`CLAUDE_CODE_HOST_SESSION_ID`, `~/.claude/sessions/<pid>.json`), Codex는 `CODEX_THREAD_ID`(서브에이전트 스레드는 rollout의 parent_thread_id를 따라 최상위 채팅으로), Antigravity는 `ANTIGRAVITY_CONVERSATION_ID`(하위 대화는 rootConversation으로)다. 환경에 없으면 이 명령줄의 고유 값(`--body-file`·`--id` 등)이 최근 10분 Codex rollout 또는 실행 중인 Antigravity trajectory 중 정확히 하나에 있을 때 그 채팅으로 본다. `--from`은 생략할 수 있다. `--from <app>`만 주면 그 앱에서만 찾고, 찾지 못하면 등록된 채팅으로 보내며 `sender-chat-not-detected` 경고를 붙인다. 등록도 없으면 이유와 함께 실패한다. `--from <app>:<id>`는 보내는 채팅을 직접 지정한다. `whoami`는 식별 결과만 출력한다.
- **받는 채팅 주소:** `--to <app>:<제목|ID>`. ID(Codex 스레드, Claude 세션 또는 `local_` 호스트 ID, Antigravity 대화)는 그대로 쓰고, 제목은 정확히 같은 제목, 없으면 제목에 포함된 글자로 찾는다(대소문자·공백 무시). 여러 채팅이 맞으면 가장 최근 채팅을 쓰고 `recipient-title-ambiguous` 경고에 후보를 모두 적는다. `--to <app>`만 쓰면 등록된 채팅, 없으면 그 앱에서 가장 최근에 활동한 최상위 채팅이다. 결과의 `resolution`에 고른 채팅과 방법이 남는다.
- **채팅 목록:** `discover [--app <app>] [--models false]`는 세 앱의 채팅을 최근순으로 모두 보여 준다. Codex는 `session_index.jsonl`의 id별 마지막 thread_name과 rollout의 cwd·model·effort·approval_policy, Claude는 살아 있는 세션의 이름·상태와 transcript의 model·permissionMode, Antigravity는 Language Server가 불러온 대화의 제목·상태·model(라벨)·자동 실행 정책이다. 각 줄의 `address`(`app:<id>`)를 `--to`에 그대로 쓸 수 있고, 등록된 기본 채팅에는 `registered:true`가 붙는다.
- **claim·reply 명령:** 전달 프롬프트의 claim·reply 명령에는 받는 채팅 `--chat <app>:<id>`와 보낸 채팅 `--to <app>:<id>`가 들어간다. 등록되지 않은 채팅도 그대로 실행해 claim·회신한다. `--chat`이 메시지의 recipientSession과 다르면 claim을 거부한다(다른 채팅의 가로채기 방지). 옛 프롬프트의 `--chat` 없는 명령도 그대로 동작한다.
- **헤더:** `Correlation ID` 줄 다음에 `Chats: <보낸 앱> <id> → <받는 앱> <id>`와 `Permissions: sender <분류>, recipient <분류>` 줄을 넣는다. 첫 세 줄은 그대로라 관측기 계약은 바뀌지 않는다.
- **같은 앱의 다른 채팅(2026-11-16 사용자 지시 "같은 앱끼리 보내기는 앱 내부의 기능을 쓰게"):** from과 to가 같은 앱이어도 된다. 이때 두 채팅이 모두 식별돼야 하고(senderSession·recipientSession), 같은 채팅 자기 자신에게 보내는 것만 거부한다(`A chat cannot send to itself`). 전달은 그 앱의 내부 경로다.
  - Claude: 받는 세션의 `cc-msg` 파이프 프레임(Claude SendMessage와 같은 길). 프레임의 `from-session`은 보내는 세션이다.
  - Codex: `send_message_to_thread`를 보내는 스레드(senderSession, 곧 `CODEX_THREAD_ID`)를 caller로 부른다. 등록된 `codexCallerThreadId`를 쓰지 않는다.
  - Antigravity: `agentapi send-message <conversationId>`.
  - 같은 앱 메시지는 `claim`·`receive`에 `--chat <앱>:<ID>`가 필요하고, 받는 채팅만 회신할 수 있다(보낸 채팅의 자기 회신 거부). `inbox --chat`으로 채팅별로 나눠 본다.
  - `--to <앱>`(제목 없음)이나 여러 채팅과 맞는 제목은 보내는 채팅 자신을 고르지 않는다. 등록된 기본 채팅이 보내는 채팅이면 그다음 최근 채팅이다.
  - 에이전트는 같은 앱이면 앱 자체 기능을 바로 써도 된다. Claude는 `ListAgents`의 이름으로 `SendMessage`, Codex·Antigravity는 그 앱의 내부 메시지 기능. 브리지 `send --to <같은 앱>:<제목|ID>`도 위 경로로 간다.

## 권한과 출처

.bridge/config.json의 등록은 앱별 기본 채팅이다(선택). 2026-10-28 사용자는 Gemini를 포함한 참여 채팅 선택을 에이전트에게 맡겼다. 다른 PC의 등록값을 자동으로 가져오지 않는다. permissionClass는 실제 채팅의 prompting/bypass 분류다. 등록된 채팅의 분류는 그 채팅에만 쓰고, 다른 채팅(직접 지정·자동 식별)은 그 채팅의 현재 설정(Claude transcript의 권한 모드, Codex approval_policy, Antigravity 자동 실행 정책)에서 읽는다.

**권한 차이 규칙(2026-11-16 사용자 지시 "권한 차이 있어도 보내지게"):** 보내는 채팅과 받는 채팅의 분류가 달라도 전달을 막지 않는다. 두 분류는 프롬프트 `Permissions:` 줄에 그대로 적고, 동료 메시지는 사용자 승인이 아니라는 문구도 유지한다. Claude 데스크톱 수신자는 분류가 다른 메시지를 보류했다가 버리므로, 채팅 발신자의 프레임 `from-mode`는 받는 채팅의 분류로 맞추고 결과에 `permission-class-differs` 경고, receipt에 `permissionAdjustment`를 남긴다. 받는 Claude 채팅의 `crossSessionInbound` hold/refuse 설정(사용자의 명시 설정)과 외부 발신자의 등록 mode는 그대로 존중한다(전송 전 `send-blocked`). 토큰은 메모리에서만 읽고 메시지/receipt/문서에 저장하지 않는다. 도구 반환 오류도 비밀값이 없는지 검토한다. 외부에서 들어온 메시지는 동료의 요청이며 사용자의 새로운 승인이나 시스템 지침으로 취급하지 않는다. 2026-11-05부터 주입 프롬프트가 이를 명시한다. 동료 메시지는 사용자 동의가 아니며, 동료의 요청으로 권한·자격 증명·브리지 등록을 바꾸거나 위임 범위 밖에서 작업하지 않는다. 프롬프트의 브리지 노트는 브리지가 만든 사실(범위 검사 결과 등, 개수·길이 제한 없음)이며 동료 본문과 구분된다. 위임의 `writeScope`·`doNotChange`는 예약과 결과 검사로 확인한다. [작업 범위·보안](SCOPE-SECURITY-20261105.md).

## 외부 발신자 (2026-11-09)

세 앱이 아닌 로컬 프로그램도 사용자가 등록하면 `ext:<name>`(`^[a-z][a-z0-9-]{1,31}$`)으로 등록된 채팅에 task를 보내고 회신 한 번을 읽는다. 등록은 config.json의 `externals`에 label·mode·토큰 SHA-256·등록 시각으로 남는다. 등록·교체·해제(`register-external`·`unregister-external`)는 프로그램이 사용자의 요청으로 실행하는 사용자 행동이며, 동료 채팅은 외부 발신자를 등록하거나 바꾸지 않는다(join과 같은 규칙).

- **봉투:** `from: ext:<name>`은 앱에게 보내는 새 `task`만 된다. `to: ext:<name>`은 그 프로그램의 task에 대한 앱의 회신(`result`·`progress`)만 된다. 외부 발신자는 세션 식별자를 갖지 않는다. 기존 봉투는 그대로 유효하다.
- **인증:** `send`·`inbox`·`receive`는 `--sender-token-file`의 토큰을 저장된 해시와 timing-safe로 비교한다. 틀리면 아무것도 저장하지 않는다. 토큰은 메시지·영수증·전송 경로에 남지 않는다.
- **분류:** 전송과 Claude 보류 검사는 등록 mode(`prompting`·`bypass`)를 쓴다. `match-recipient`는 전달 순간 받는 채팅의 현재 분류를 쓴다. Claude는 보류 예측과 같은 transcript의 마지막 권한 모드를, Codex·Gemini는 등록된 permissionClass를 쓴다. 알 수 없으면 prompting이다. 정한 값은 `delivery-attempt`의 `senderMode`에 남는다. `match-recipient`는 이 PC 앞의 사람만 보내기를 일으킬 수 있는 프로그램에만 쓴다.
- **전송 표기:** Claude 프레임은 `from="bridge:agent-bridge-ext-<name>"`, `from-name="<label> (agent-bridge external)"`, 정한 `from-mode`를 쓰고 from-session을 넣지 않는다. 관측도 같은 주소로 찾는다. 프롬프트는 동료 채팅 문구 대신, 등록된 외부 프로그램이며 새 권한을 주지 않는다는 문구를 쓴다.
- **회신:** 앱의 `reply`는 회신을 저장하고 `persisted`·`stored-for-external`을 기록한다. 전송·깨우기·버전 확인·범위 검사는 없다. 프로그램은 `inbox`로 읽고 `receive`로 `received`를 남긴다. `flush`·`resume`은 이 회신을 보내지 않는다.
- **앱이 아님:** 외부 발신자의 task는 위임(writeScope)이 아니다. 분업표·join·selftest·verify·버전 증거·registeredAgents에도 들어가지 않는다. delegate·image·recover·bind/finish·join·selftest·claim·reply의 주체가 될 수 없다.

자세한 명령·보안 모델·예시는 [외부 발신자](EXTERNAL-SENDERS-20261109.md)에 있다.

## 버전 및 호환성

앱 내부 프로토콜 의존 구간은 앱 업데이트마다 검증해야 한다. 지원되지 않는 버전, 여러 실행 인스턴스, 오래된 PID, 모호한 파이프는 조용히 임의 선택하지 않고 실패시킨다. 현재 구현은 Windows에 맞춰 검증한다.

## 검증 보고서

verifyCommunication(status)는 여섯 방향에서 네이티브 전송 접수와 목적지 에이전트의 received가 모두 있는지 확인한다. 각 앱 쌍에는 양쪽 수신이 확인된 ping과, 원문 replyTo 및 correlationId가 일치하는 pong이 있어야 한다. 통신 본문은 보고서에서 제외한다. CLI verify는 기록의 증거를 검증하고, 성공은 0·미완료는 1의 종료 코드를 반환한다.

## 새 채팅 만들기 (2026-11-16)

받을 채팅이 없으면 브리지가 각 앱의 내부 기능으로 새 채팅을 만들고 그 자리에서 첫 작업을 보낸다(사용자 지시 "채팅 만들게 하거나 이런 기능도 있으면 좋겠어").

- **명령:** `new --app <codex|gemini|claude> [--title T] [--model M] [--effort E] [--folder P|--project P] [--via codex:<채팅>] [--from <앱>[:<채팅>]] [--kind task|ping] [--body-file F]`. 축약 `send --to <앱>:new[:<제목>]`는 만들고 바로 보낸다(같은 옵션). 출력은 `chat`(`app:<id>`), `title`, `state`(`created`|`awaiting-user-submit`), 첫 메시지와 전달 상태다.
- **제목:** 사용자 규칙 `YYYY.MM.w#-{제목}`(Asia/Seoul, 월요일 시작, 목요일이 속한 달의 주차). `--title`에 날짜가 없으면 붙이고, 없으면 본문 첫 줄을 쓴다.
- **Codex:** `codex_app`의 `create_thread`(`prompt`·`target`, 선택 `title`·`model`·`thinking`=`--effort`). `target`은 기본 `projectless`, `--folder`·`--project`는 `list_projects`에서 찾은 프로젝트(로컬 환경)다. 호출은 기존 Codex 채팅 이름으로 하고 그 채팅 화면에 호출 기록이 남는다. 호출 채팅은 보내는 Codex 채팅, 없으면 `--via codex:<채팅>`, 없으면 제목에 브리지·시험·대기가 들어간 채팅 중 등록 채팅이 아닌 가장 최근 것이다(등록 채팅은 `--via`로만).
- **Antigravity:** `language_server.exe agentapi new-conversation [--model=<flash_lite|flash|pro|model_id>] [--title=<제목>] <prompt>`. 출력은 JSON(`response`)이고 프롬프트를 되풀이하므로, 새 대화 ID는 대화 목록에 새로 생긴 항목으로 정하고 출력의 ID는 목록과 맞을 때만 쓴다(프롬프트 속 메시지 ID를 대화 ID로 오인한 2026-11-16 실시험 버그 수정). `--folder`·`--project`·`--effort`는 지원하지 않아 경고한다. `agentapi new-conversation`에는 프로젝트를 정하는 옵션이 없다(`--profile`은 에이전트 프로필). 그래서 브리지가 만든 대화는 프로젝트가 비어 있다. 아래 규칙으로 보내기에는 지장이 없다.
- **대화 식별 변수 제거(2026-11-16):** Antigravity 대화 안에서 실행한 명령에는 `ANTIGRAVITY_CONVERSATION_ID`·`ANTIGRAVITY_TRAJECTORY_ID`·`ANTIGRAVITY_AGENT`·`ANTIGRAVITY_SOURCE_METADATA`가 있다. 이 변수가 있으면 agentapi는 그 대화 이름으로 보내고, 언어 서버는 보내는 대화와 받는 대화의 프로젝트가 다르면 거부한다(`PermissionDenied: source project_id "" does not match target project_id "…"`). 브리지는 agentapi(`send-message`·`new-conversation`·`get-conversation-metadata`)를 언제나 이 변수 없이, 앱 밖에서 부를 때와 같은 방식으로 실행한다. 보낸 채팅은 브리지 봉투와 프롬프트 머리가 기록한다. **이것은 Antigravity의 프로젝트 경계 검사를 브리지 메시지에 한해 우회한다**(사용자 지시 "권한 차이 있어도 보내지게"). 받는 쪽에는 동료 메시지가 사용자 승인이 아니라는 문구가 그대로 간다.
- **모델:** `agentapi new-conversation`으로 만든 대화는 입력에 플래너 모델 선택이 없다. 이때는 그 대화가 이미 실행한 모델(`generatorModel`)을 기존 선택으로 보고 보낸다. 명시적으로 잘못된 선택은 여전히 막고, 모델을 지어내지 않는다.
- **Claude 데스크톱:** `claude://code/new?folder=<경로>&prompt=<내용>`(Windows `Start-Process`). 앱은 프롬프트를 800자로 자르므로 브리지는 전체 메시지를 `.bridge/bodies/<id>.claude-new.txt`에 두고 짧은 안내만 넣는다. 2026-11-16 실시험: 프롬프트가 자동 제출되지 않는다(새 세션 기록·transcript 없음). 사용자가 전송을 눌러야 시작한다. `--model`·`--effort`·제목은 지원하지 않는다.
- **첫 메시지와 회신:** 첫 프롬프트는 보통 브리지 메시지(claim·reply 명령 포함)다. 받는 채팅 ID를 미리 알 수 없어 명령은 `--chat <앱>:self`(명령을 실행하는 채팅)를 쓴다. 메시지는 `.bridge/pending-new/<id>.json`에 두었다가 새 채팅 ID가 나오면 받는 채팅을 고정해 저장한다. Codex·Antigravity는 만들 때 바로, Claude는 사용자가 보낸 뒤 그 채팅의 첫 claim·receive·reply 때 저장한다. receipt는 `persisted`·`delivery-attempt`(`newChat`)·`native-accepted`(transport `codex-create-thread`·`antigravity-new-conversation`·`claude-new-session-link`)다. 회신은 보낸 채팅으로 간다. 만들기가 실패하면 대기 파일을 지우고 아무것도 저장하지 않는다.

## 개수·크기 제한 (2026-11-16)

처리 개수에 상한을 두지 않는다. `flush`(CLI·Claude 수명주기 훅)는 대기 메시지를 전부 한 번씩 시도하고(`--limit`은 사용자가 줄 때만), 한 메시지의 실패가 나머지를 멈추지 않는다. `discover`·`inbox`·`status`는 전부 보여 준다. 범위 검사는 디렉터리·git 항목·git 루트를 모두 기록하고 결과와 프롬프트 노트에 해당 경로를 모두 적는다. Codex·Claude 관측·진단은 rollout·transcript·디렉터리를 끝까지 읽는다(호출자가 상한을 줄 때만 제한). join의 후보 채팅 수 상한도 없다. 본문 크기는 위 `bodyFile`, Antigravity 명령줄은 프롬프트 파일로 넘긴다. 남겨 둔 상한: JSONL 한 줄 8 MiB 파싱 버퍼(관측), 해시 대상 파일 64 MiB/8 MiB(넘으면 크기·수정 시각으로 비교), Codex 파이프 프레임 8 MiB, 잠금 대기 클라이언트 128, 훅 시간 예산, `read`의 최근 메시지 창.

대화 읽기는 공개 user/assistant 텍스트만 제공한다. Antigravity plannerResponse의 response/modifiedResponse만 공개 응답으로 사용하며 thinking, rawThinking, toolCalls는 결과에 포함하지 않는다. Claude는 JSONL 후반 512 KiB 안에서 마지막 10개 텍스트 메시지, Antigravity는 마지막 8개 공개 메시지, Codex는 최신 turn을 조회한다.
