<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
            srcset="apps/client/assets/brand/source/cosyncing-lockup-stacked-reverse.svg">
    <img src="apps/client/assets/brand/source/cosyncing-lockup-stacked.svg"
         alt="cosyncing" width="280">
  </picture>
</p>

<p align="center"><b>CLI에서 GUI까지, 실시간으로 동기화</b></p>

<p align="center">
  <a href="https://cosyncing.com/ko/#sync">
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/sync/sync-demo-dark.gif">
      <img src="https://cosyncing.com/assets/sync/sync-demo-light.gif"
           alt="제어권 이전과 권한 요청 중에도 동기화를 유지하는 cosyncing 앱과 에이전트 CLI" width="830">
    </picture>
  </a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
            srcset="apps/client/assets/brand/marketing/social-banner-ko-1280x640.png">
    <img src="apps/client/assets/brand/marketing/social-banner-light-ko-1280x640.png"
         alt="어디서든 코딩하고, 어디서나 동기화하세요. 에이전트는 계속 일하고, 당신은 계속 나아갑니다."
         width="830">
  </picture>
</p>

<p align="center">
  <a href="https://cosyncing.com/ko/">공식 사이트</a> ·
  <a href="#설치">설치</a> ·
  <a href="#클라이언트">클라이언트</a> ·
  <a href="docs/README.md">문서</a> ·
  <a href="docs/CONTRIBUTING.md">기여하기</a> ·
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.es.md">Español</a>
</p>

---

에이전트를 동기화하고 직접 조작하세요. CLI에서 GUI로, 데스크톱에서 휴대폰으로. 어디에 있든
멈춘 지점에서 그대로 이어갈 수 있습니다. cosyncing은 여러분의 네트워크 안에서 코딩
에이전트를 계속 동기화합니다.

Broker는 에이전트가 실행되는 컴퓨터에서 동작합니다. 각 세션을 지켜보고, 이를 보여 주는
클라이언트를 제공합니다. 세션은 프로젝트별로 묶여 대화 기록, 변경 내용, 명령, 그리고
에이전트가 답을 기다리는 질문까지 함께 표시됩니다. 읽기만 해도 되고, 질문에 답해도 되며,
제어권을 가져올 수도 있습니다. 계정을 만들 필요가 없고, 클라이언트와 Broker 사이에 저희가
운영하는 서비스는 전혀 없습니다.

## 지원 에이전트

<p>
  <a href="https://www.claude.com/product/claude-code" title="Claude Code"><img src="docs/assets/agents/pills/claude.png" alt="Claude Code" height="34"></a>
  <a href="https://openai.com/codex/" title="Codex"><img src="docs/assets/agents/pills/codex.png" alt="Codex" height="34"></a>
  <a href="https://opencode.ai/" title="OpenCode"><img src="docs/assets/agents/pills/opencode.png" alt="OpenCode" height="34"></a>
  <a href="https://pi.dev/" title="Pi"><img src="docs/assets/agents/pills/pi.png" alt="Pi" height="34"></a>
  <a href="https://www.kimi.com/code" title="Kimi CLI"><img src="docs/assets/agents/pills/kimi.png" alt="Kimi CLI" height="34"></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness" title="DeepSeek Harness"><img src="docs/assets/agents/pills/dsh.png" alt="DeepSeek Harness" height="34"></a>
  <a href="https://antigravity.google/" title="Antigravity"><img src="docs/assets/agents/pills/antigravity.png" alt="Antigravity" height="34"></a>
  <a href="https://github.com/can1357/oh-my-pi" title="omp (oh-my-pi)"><img src="docs/assets/agents/pills/omp.svg" alt="omp (oh-my-pi)" height="34"></a>
  <a href="https://reasonix.io/" title="Reasonix"><img src="docs/assets/agents/pills/reasonix.svg" alt="Reasonix" height="34"></a>
  <a href="https://grok.com/" title="Grok Build"><img src="docs/assets/agents/pills/grok.svg" alt="Grok Build" height="34"></a>
  <a href="https://cline.bot/" title="Cline"><img src="docs/assets/agents/pills/cline.svg" alt="Cline" height="34"></a>
  <a href="https://kilocode.ai/" title="Kilo Code"><img src="docs/assets/agents/pills/kilocode.svg" alt="Kilo Code" height="34"></a>
</p>

열두 가지 모두를 하나의 프로토콜로 다룹니다. 조작할 수 있는 범위는 에이전트마다 다르며,
셋업이 설치하는 Claude mod를 켜면 내 터미널에서 실행하는 Claude Code 세션이 승인까지 앱과 양방향으로
동기화됩니다. mod가 없으면 제어권을 가져오기 전까지 읽기 전용으로 열립니다. 버전과 설치 방법은
[지원 에이전트 설정](docs/supported_agents/README.md)을, 기능 대응표는
[어댑터 지원 현황](docs/protocol/adapter-support.md)을 참고하세요.

포그라운드 클라이언트는 네이티브 Resume를 하나 더 띄우지 않고도 Broker가 소유한 같은 Codex, Pi,
omp 또는 Reasonix 조작 세션에 참여할 수 있습니다. mod가 없는 Claude Code는 다른 클라이언트에서 보기/제어권 가져오기 흐름을
유지하고, OpenCode는 공유 라이브 동작을 유지합니다. 백그라운드 보기 연결은 읽기 전용으로
유지됩니다.

**실험적:** 소스 기여자를 위한 잠정 어댑터가 여덟 개 있습니다.
[Kimi Code](docs/supported_agents/kimi.md)는 `kimi web` 서버의 모든 세션을 읽기
전용으로 관찰하고, cosyncing이 만든 세션은 직접 조작하며(프롬프트, 승인, 모델 선택, 승인 모드와
계획 모드), 그렇지 않은 세션은 명시적으로 제어권을 가져옵니다.
[DeepSeek Harness](docs/supported_agents/dsh.md)는
`dsh web` 호스트에 연결해, 활성 포그라운드 클라이언트에 공유 대화 기록과 조작 화면을 제공합니다.
모델과 추론 강도 선택, 권한 프리셋, 호스트 자체의 슬래시 명령, 이미지 첨부를 지원합니다. 0.2
호스트에서는 이미지 외의 파일 첨부, 세션 포크, 하위 에이전트 세션을 읽기 전용으로 여는 기능도
지원합니다. 백그라운드 상주 구독과 일부 메시지 표시는 후속 작업으로 남아 있습니다.
[Antigravity](docs/supported_agents/antigravity.md)는
Antigravity CLI 자체의 대화 저장소를 읽고(서버가 없습니다) 모든 대화를 읽기 전용으로 재생하며,
Broker가 소유한 `agy` 자식 프로세스를 통해 조작합니다. 두 클라이언트가 하나의 Drive를 공유할 수
있고, 터미널에서 쓰기가 일어나면 세션을 돌려줍니다.
[omp](docs/supported_agents/omp.md)는 전용 패키지 브리지와 RPC 방언으로 세션 검색, 실시간 동기화,
프롬프트, 승인, 명령, 모델, 파일 입력, 세션 생성을 지원합니다.
[Reasonix](docs/supported_agents/reasonix.md)는 크기가 제한된 로컬 저장소를 관찰하고 필요할 때 Broker가
소유한 ACP 자식 프로세스로 재개합니다. 여러 클라이언트가 하나의 writer를 공유하며, 이 writer로 모델
전환, 작업 공간 파일 전송, Reasonix 질문에 대한 답변이 가능합니다. 완료된 하위 에이전트는 읽기 전용
하위 세션으로 표시됩니다. [Grok Build](docs/supported_agents/grok-build.md)는 크기가 제한된
로컬 저장소를 관찰하고, 1.0.13 이상에서는 Broker가 소유한 인증된 ACP로 새 세션과 Resume, 프롬프트,
승인, 명령, 모델/추론 강도/모드 조작, 이미지와 파일, Grok 질문을 지원합니다. cosyncing이 만든 세션은
Grok 자체에서 이름을 바꾸거나 포크할 수 있습니다.
[Cline](docs/supported_agents/cline.md)은 기본 프로필의 상위 세션과 하위 에이전트의 크기 제한
스냅샷을 읽기 전용으로 관찰하고, 앱에서 만든 세션은 격리된 Broker 소유 Hub를 통해 새 세션과
Resume, 이미지와 파일을 포함한 프롬프트, 중지, 승인, Cline 질문, 생성 시 모델/모드 선택과 같은
제공자 내 모델 전환, 공유 Drive를 지원합니다. ID를 지정한
터미널 인계는 이 writer와 별개입니다.
[Kilo Code](docs/supported_agents/kilocode.md)는 크기가 제한된 로컬 SQLite 스냅샷을 관찰하고,
7.4.23 이상에서는 전용 루프백 포트 4097의 Broker 소유 호스트를 통해 인증된 새 세션과 Drive, 승인과
승인 모드, 모델 선택, 파일, 이름 변경, 포크, 내보내기를 지원하며 Kilo의 도구 호출을 표시합니다.
7.5.16 이상에서는 세션을 별도 프로세스로 Kilo 터미널에서 재개할 수 있습니다. Reasonix, Grok Build,
Cline, Kilo Code는 모두 터미널 true sync를 지원하지 않습니다.

여덟 어댑터 모두 롤아웃 플래그가 필요 없습니다. 서버를 쓰는 두 어댑터는 터미널을 열어 둘 필요도 없습니다. 설치된 cosyncing 서비스가
호스트가 실행 중이 아니면 시작하고, 죽으면 다시 시작하며, 자신이 시작한 것만 중지합니다.
사용자가 직접 시작한 호스트는 중지되거나 교체되거나 재설정되지 않으며, 설정 과정에서 관리에
동의하기 전에 두 호스트의 이름을 모두 알려 줍니다. DeepSeek Harness는
`npm install -g @deepseek-ai/dsh@0.2.0-rc.2`로 전역 설치하세요. cosyncing은 PATH에서 `dsh`를 찾기 때문에,
`npx`로만 설치하면 통신은 되지만 시작이나 버전 확인은 할 수 없습니다. 두 호스트 모두
[지원 에이전트 설정](docs/supported_agents/README.md)을 참고하세요.

## 사전 요구 사항

서버는 [Bun](https://bun.sh) 1.4.3 이상으로 실행됩니다. 한 줄 설치 스크립트가 필요할 때 Bun을
설치합니다. Node.js/npm은 필요하지 않습니다.
Broker는 기본적으로 로컬 전용입니다. 여러 기기에서 쓰려면 프록시, 터널, VPN, 메시
네트워크 등 [운영자가 관리하는 연결 방법](docs/connectivity/README.md)이 필요합니다. 간단한 사설
경로로는 [Tailscale Serve](docs/connectivity/tailscale-serve.md)를, 직접 운영하는 오버레이로는
[WireGuard 또는 EasyTier](docs/connectivity/wireguard-easytier.md)를 참고하세요. `cosyncing setup`
이후에는
`https://github.com/cosyncing/cosyncing/tree/main/docs/connectivity`를 코딩 에이전트에게 넘겨
Broker를 루프백에 묶어 둔 채로 원하는 방법을 설정하게 할 수도 있습니다.
[Tokdash](https://github.com/JingbiaoMei/tokdash)는 선택 사항이지만 사용량 추적과 경고를 위해
강력히 권장합니다.

Linux와 macOS 명령, WSL 관련 참고 사항, Tokdash 설정은
[설치 사전 요구 사항](docs/installation/prerequisites.md)을 참고하세요.

## 설치

패키지에는 JavaScript 애플리케이션 번들 하나와 웹 클라이언트가 들어 있습니다. 지원되는 Broker
호스트는 Linux x64, Linux arm64, Apple Silicon macOS, 그리고 Windows x64입니다. ARM64 Windows는
아직 검증되지 않았으며 Broker가 실행을 거부합니다. ARM64에서 에뮬레이션으로 실행되는 x64
프로세스도 마찬가지입니다.

설정 전에 실제로 쓰는 에이전트만 설치하세요.
[에이전트 설정과 PATH 사전 점검](docs/supported_agents/README.md#preflight)을 참고하세요.

명령 한 줄로 현재 릴리스를 설치합니다:

Linux / Apple Silicon macOS:

```bash
curl --proto '=https' --tlsv1.2 -fsSL https://cosyncing.com/install.sh | sh
```

Windows x64 (PowerShell):

```powershell
powershell -NoProfile -c "irm https://cosyncing.com/install.ps1 | iex"
```

Windows 11 x64를 지원합니다. Windows 10은 지원하지 않습니다. Microsoft Defender가 설치 프로그램을
트로이 목마로 분류할 수 있으며, 설치를 강제로 진행하려고 Defender를 비활성화해서는 안 됩니다.

설치 스크립트는 릴리스를 검증하고 Broker와 지원되는 데스크톱 클라이언트를 설치한 다음,
대화형 setup과 클라이언트 페어링을 진행합니다. GUI가 없는 Linux와 Linux arm64에는 서버만
설치합니다. 필요할 때 Bun을 설치하므로 Node.js/npm을 미리 설치할 필요가 없습니다.
서버만 설치하기, 무인 설치, 서명된 업데이트는 [설치 안내](docs/installation/script-install.md)를 참고하세요.

npm 배포는 **0.6.6**에서 종료되었으며, 새 설치나 [기존 설치 이전](docs/installation/script-install.md#npm-installations)에는 위의 설치 스크립트를 사용하세요.

### 설정 후

`cosy pair --broker-url https://cosy.example.com`은 클라이언트가 접근할 수 있는 해당 주소를 5분간
유효한 일회용 QR 코드에 포함합니다. 이 URL은 저장되지도, 접속 확인이 이뤄지지도 않습니다.
클라이언트가 이미 Broker URL을 알고 있다면 플래그를 생략해 인증만 제공하세요.
[연결 방법 선택](docs/connectivity/README.md)을 참고하세요. 클라이언트에서 QR을 스캔하면 접근을
허용합니다. `cosy devices list`로 페어링된 기기를 확인하고, `cosy devices revoke <id>`로 하나를
해지합니다.

설정 후 `cosy doctor`는 컴퓨터를 바꾸지 않고 진단하며, `cosy status`는 설치, 서비스, 에이전트,
세션 상태를 요약합니다.

## 클라이언트

함께 제공되는 Flutter 웹 앱은 여러분의 Broker가 `/cosy/`에서 직접 제공합니다. 실행 중에 제3자
호스트에서 애플리케이션 코드를 가져오지 않습니다. 설정 과정에서 URL이 출력되니, Broker에 접근할 수
있는 브라우저에서 여세요. Android와 데스크톱 클라이언트는
[GitHub Releases](https://github.com/cosyncing/cosyncing/releases?q=%22cosyncing%20client%22)에서 받을 수 있습니다.
iOS 클라이언트는 이후 TestFlight로 제공할 예정입니다.

Electron 데스크톱 앱은 Windows 11 x64(설치 프로그램 또는 휴대용 ZIP),
Apple Silicon Mac(DMG 또는 ZIP), Linux x64(tar.gz)를 지원합니다.
Linux에서는 그래픽 데스크톱과 GTK 3, NSS, ALSA가 필요합니다. 로그인 정보 저장과
Chromium 샌드박스 사용 방법은 [데스크톱 요구 사항](docs/installation/prerequisites.md#desktop-app)을 참고하세요.

<p align="center">
  <a href="https://cosyncing.com/ko/demo/">
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/shots/demo/real/dark/workspace.png">
      <img src="https://cosyncing.com/assets/shots/demo/real/light/workspace.png"
           alt="세션 목록과 실시간 대화를 나란히 보여 주는 cosyncing 가로 작업 화면" width="620">
    </picture>
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/shots/demo/real/dark/sessions.png">
      <img src="https://cosyncing.com/assets/shots/demo/real/light/sessions.png"
           alt="프로젝트별로 묶인 세션과 실시간 상태를 보여 주는 cosyncing 세로 클라이언트" width="180">
    </picture>
  </a>
</p>

**서버** — Broker가 실행되는 환경:

<p>
  <img alt="macOS on Apple Silicon" src="https://img.shields.io/badge/macOS-Apple%20Silicon-0F766E?logo=apple&logoColor=white">
  <img alt="Windows x64" src="https://img.shields.io/badge/Windows-x64-0F766E?logo=windows&logoColor=white">
  <img alt="Linux x64 and arm64" src="https://img.shields.io/badge/Linux-x64%20%C2%B7%20arm64-0F766E?logo=linux&logoColor=white">
</p>

**클라이언트** — 소스 트리와 CI가 다루는 여섯 가지 플랫폼:

<p>
  <img alt="Android" src="https://img.shields.io/badge/Android-3DDC84?logo=android&logoColor=white">
  <img alt="iOS" src="https://img.shields.io/badge/iOS-0D96F6?logo=apple&logoColor=white">
  <img alt="Linux" src="https://img.shields.io/badge/Linux-FCC624?logo=linux&logoColor=black">
  <img alt="macOS" src="https://img.shields.io/badge/macOS-6E6E73?logo=apple&logoColor=white">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-0078D4">
  <img alt="Web" src="https://img.shields.io/badge/Web-E34F26?logo=html5&logoColor=white">
</p>

이번 릴리스에서는 Windows x64에서 Broker를 네이티브로 실행합니다. ARM64 Windows는 아직 검증되지
않았으므로, Broker는 검증되지 않은 상태로 실행하는 대신 거부합니다. ARM64에서 에뮬레이션으로
실행되는 x64 프로세스도 포함되며, 그런 프로세스는 스스로를 x64로 보고하므로 Broker는 실제 머신
아키텍처를 Windows에 직접 확인합니다. Intel macOS의 서버 호스팅은 계속 지원하지 않습니다. WSL도
Linux 호스트로서 계속 지원됩니다. WSL을 계속 사용한다면 Broker의 루프백을 전달하는 연결
소프트웨어는 해당 Broker에 접근할 수 있는 곳에서 실행해야 하니 방법별 가이드를 참고하세요.

## 개인정보와 보안

Broker는 여러분의 컴퓨터에서, 여러분의 계정 권한으로 실행됩니다. Broker 상태는 그곳에 저장되고,
세션 내용은 여러분이 선택한 네트워크를 통해 인증된 클라이언트에만 전송됩니다. 그 연결 경로에
저희가 운영하는 서비스는 없으며, 분석이나 광고 텔레메트리도 포함하지 않습니다. 선택 기능은 명시된
서비스(예: 로컬 Tokdash 사용량 데이터)에만 접속합니다. cosyncing은 연결 사업자를 설정하거나
접속하지 않습니다. 프록시, 터널, VPN, 메시는 모두 운영자가 관리합니다. 설치 스크립트가 관리하는 Broker와 기록된 데스크톱 클라이언트는 `cosy update`로 업데이트합니다.

취약점은 [SECURITY.md](SECURITY.md)의 절차에 따라 GitHub 비공개 취약점 보고로 알려 주세요.

## 저장소 구조

- `packages/typescript/` — Broker, 와이어 컨트랙트 소유자, 에이전트 어댑터, 전송, 암호화.
- `packages/dart/` — 클라이언트 컨트랙트, 전송, Flutter 어댑터, 암호화.
- `apps/desktop/` — Windows, macOS, Linux용 Electron 데스크톱 앱.
- `apps/client/` — Android, iOS, 웹용 Flutter 앱과 기존 데스크톱 러너.
- `contracts/generated/` — Broker가 소유하는, 평탄화된 클라이언트 컨트랙트 스냅샷.
- `apps/poc-ui/` — 프로덕션용이 아닌 개념 검증 UI. 결정적 Broker 테스트를 위해 남겨 둡니다.

## 개발

저장소는 `.fvmrc`에 Flutter 3.44.9를, `package.json`에 Bun 1.4.5를 고정합니다. 명령은 저장소
루트에서 실행하세요.

```bash
bun install --frozen-lockfile
bun run client:pub-get
bun run typecheck
bun run client:analyze
bun run client:test
```

Broker가 소유하는 클라이언트 컨트랙트는 `bun run contract:generate`로 다시 만듭니다. CI는
`bun run contract:check`를 실행하며, 스냅샷이 오래되었으면 실패합니다.

[docs/README.md](docs/README.md)와 [build and test](docs/development/build-test.md)부터
시작하세요. 변경을 제안하기 전에 [CONTRIBUTING.md](docs/CONTRIBUTING.md)와
[CODE_OF_CONDUCT.md](docs/CODE_OF_CONDUCT.md)를 읽어 주세요. 기여는 fork + Pull Request 방식이며,
각 커밋에 `git commit -s` 서명이 필요합니다. 사용 관련 질문은 GitHub Discussions로, 재현 가능한
결함은 GitHub Issues로 보내 주세요 — [SUPPORT.md](docs/SUPPORT.md)를 참고하세요. 이전 클라이언트에서
넘어온 설치는 처음 상태로 시작합니다.
[local data and upgrades](docs/development/data-and-upgrades.md)를 참고하세요.
(기여자 문서는 현재 모두 영어입니다.)

## 라이선스

퍼스트파티 소스는 Apache License 2.0으로 제공됩니다. [LICENSE](LICENSE)와 [NOTICE](NOTICE)를
참고하세요.
