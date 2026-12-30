<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
            srcset="apps/client/assets/brand/source/cosyncing-lockup-stacked-reverse.svg">
    <img src="apps/client/assets/brand/source/cosyncing-lockup-stacked.svg"
         alt="cosyncing" width="280">
  </picture>
</p>

<p align="center"><b>CLI から GUI へ、リアルタイムで同期</b></p>

<p align="center">
  <a href="https://cosyncing.com/ja/#sync">
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/sync/sync-demo-dark.gif">
      <img src="https://cosyncing.com/assets/sync/sync-demo-light.gif"
           alt="引き継ぎと権限リクエストの間も同期を保つ cosyncing アプリとエージェント CLI" width="830">
    </picture>
  </a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
            srcset="apps/client/assets/brand/marketing/social-banner-ja-1280x640.png">
    <img src="apps/client/assets/brand/marketing/social-banner-light-ja-1280x640.png"
         alt="どこでもコーディング。どこでも同期。エージェントは動き続け、あなたも止まらない。"
         width="830">
  </picture>
</p>

<p align="center">
  <a href="https://cosyncing.com/ja/">公式サイト</a> ·
  <a href="#インストール">インストール</a> ·
  <a href="#クライアント">クライアント</a> ·
  <a href="docs/README.md">ドキュメント</a> ·
  <a href="docs/CONTRIBUTING.md">コントリビュート</a> ·
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ko.md">한국어</a> ·
  <a href="README.es.md">Español</a>
</p>

---

エージェントを同期し、操作する。CLI から GUI へ、デスクトップから携帯へ。どこにいても、
中断したところから再開できます。cosyncing は自分のネットワークの中でコーディングエージェントを
同期させ続けます。

Broker はエージェントが動いているマシンで動作します。各セッションを監視し、それらを表示する
クライアントを提供します。セッションはプロジェクトごとにまとまり、トランスクリプト、差分、
コマンド、そしてエージェントがあなたの返答を待っている質問がそのまま見えます。読むだけでも、
質問に答えるだけでも、操作を引き継ぐこともできます。アカウント登録は不要で、クライアントと
Broker の間に当方が運用するサービスは一切入りません。

## 対応エージェント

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

12 種すべてを 1 つのプロトコルでカバーします。操作できる範囲はエージェントごとに異なり、
セットアップで導入する Claude mod を有効にすると、自分のターミナルで動かす Claude Code のセッションが
承認を含めてアプリと双方向に同期します。mod がなければ引き継ぐまで読み取り専用で開きます。バージョンとインストール方法は
[対応エージェントのセットアップ](docs/supported_agents/README.md)、機能の対応表は
[アダプターの対応状況](docs/protocol/adapter-support.md) を参照してください。

フォアグラウンドのクライアントは、ネイティブの Resume をもう 1 つ起動することなく、Broker が
所有する同じ Codex / Pi / omp / Reasonix の操作セッションに参加できます。mod のない Claude Code は別クライアントでの
「閲覧・引き継ぎ」の流れを維持し、OpenCode は共有ライブの挙動を維持します。バックグラウンドの
閲覧接続は読み取り専用のままです。

**実験的:** ソースからのコントリビューター向けに、暫定のアダプターが 8 つあります。
[Kimi Code](docs/supported_agents/kimi.md) は
`kimi web` サーバー上のすべてのセッションを読み取り専用で監視し、cosyncing が作成した
セッションは操作でき（プロンプト、承認、モデル選択、承認モードとプランモード）、そうでないものは
明示的に引き継ぎます。[DeepSeek Harness](docs/supported_agents/dsh.md) は `dsh web` ホストに接続し、
アクティブなフォアグラウンドのクライアントに共有トランスクリプトと操作画面を提供します。モデルと
推論の深さの選択、権限プリセット、ホスト自身のスラッシュコマンド、画像の添付に対応します。0.2 の
ホストでは画像以外のファイルの添付、セッションのフォーク、サブエージェントのセッションの読み取り
専用表示にも対応します。バックグラウンドの常駐購読と一部のメッセージ表示は今後の課題です。
[Antigravity](docs/supported_agents/antigravity.md) は Antigravity CLI 自身の
会話ストアを読み取り（サーバーは介在しません）、すべての会話を読み取り専用で再生し、Broker が
所有する `agy` 子プロセスを通じて操作します。2 つのクライアントが 1 つの Drive を共有でき、
ターミナルからの書き込みがあればセッションを返します。
[omp](docs/supported_agents/omp.md) は専用の同梱ブリッジと RPC 方言を使い、セッション検出、
ライブ同期、プロンプト、承認、コマンド、モデル、ファイル入力、セッション作成に対応します。
[Reasonix](docs/supported_agents/reasonix.md) はサイズ制限付きのローカルストアを監視し、必要時に
Broker 所有の ACP 子プロセスで再開します。複数クライアントは 1 つの writer を共有し、その writer で
モデルの切り替え、ワークスペースのファイルの送信、Reasonix からの質問への回答ができます。完了した
サブエージェントは読み取り専用の子セッションとして表示されます。
[Grok Build](docs/supported_agents/grok-build.md) はサイズ制限付きのローカルストアを監視し、
1.0.13 以降では Broker 所有の認証済み ACP による新規作成と Resume、プロンプト、承認、コマンド、
モデル／推論の深さ／モードの操作、画像とファイル、Grok からの質問に対応します。cosyncing が作成した
セッションは、Grok 側で名前を変更したりフォークしたりできます。
[Cline](docs/supported_agents/cline.md) は、既定プロファイルの親セッションとサブエージェントの
サイズ制限付きスナップショットを読み取り専用で監視し、アプリで作成したセッションは隔離された
Broker 所有の Hub を通じて、新規作成と Resume、画像とファイル付きのプロンプト、停止、承認、
Cline からの質問、作成時のモデル／モード選択と同じプロバイダー内でのモデル切り替え、共有 Drive に
対応します。ID 指定のターミナルへの引き継ぎは、この writer とは別です。
[Kilo Code](docs/supported_agents/kilocode.md) は、サイズ制限付きのローカル SQLite
スナップショットを監視し、7.4.23 以降では専用ループバックポート 4097 の Broker 所有ホストを通じて、
認証済みの新規作成と Drive、承認と承認モード、モデル選択、ファイル、名前変更、フォーク、
エクスポートに対応し、Kilo のツール呼び出しを表示します。7.5.16 以降では、セッションを別プロセス
として Kilo のターミナルで再開できます。Reasonix、Grok Build、Cline、Kilo Code はいずれも
ターミナルとの true sync に対応しません。

いずれもロールアウトフラグは不要です。サーバーを使う 2 つのアダプターは、ターミナルを開いた
ままにしておく必要もありません。
インストール済みの cosyncing サービスが、ホストが動いていなければ起動し、落ちれば再起動し、
自分が起動したものだけを停止します。あなた自身が起動したホストは、停止も置き換えも再設定も
されません。セットアップでは、管理を許可する前に両方のホスト名を提示します。DeepSeek Harness は
`npm install -g @deepseek-ai/dsh@0.2.0-rc.2` でグローバルにインストールしてください。cosyncing は PATH 上の
`dsh` を探すため、`npx` のみのインストールでは通信はできても起動やバージョン確認はできません。
両方のホストについては [対応エージェントのセットアップ](docs/supported_agents/README.md) を
参照してください。

## 前提条件

サーバーは [Bun](https://bun.sh) 1.4.3 以降で動作します。ワンコマンドインストーラーが必要に応じて
Bun を導入します。Node.js/npm は不要です。
Broker は既定でローカル専用です。複数端末で使うには、プロキシ、トンネル、VPN、
メッシュネットワーク、その他の
[運用者が管理する接続方法](docs/connectivity/README.md) が必要です。手軽なプライベート経路には
[Tailscale Serve](docs/connectivity/tailscale-serve.md)、自前のオーバーレイには
[WireGuard または EasyTier](docs/connectivity/wireguard-easytier.md) を参照してください。
`cosyncing setup` の後、
`https://github.com/cosyncing/cosyncing/tree/main/docs/connectivity` をコーディングエージェントに
渡して、Broker をループバックに縛ったまま任意の方法を設定してもらうこともできます。
[Tokdash](https://github.com/JingbiaoMei/tokdash) は任意ですが、使用量の把握と警告のために強く
おすすめします。

Linux と macOS のコマンド、WSL に関する注意、Tokdash のセットアップは
[インストールの前提条件](docs/installation/prerequisites.md) を参照してください。

## インストール

パッケージには JavaScript のアプリケーションバンドル 1 つと Web クライアントが含まれます。
対応する Broker ホストは Linux x64、Linux arm64、Apple Silicon の macOS、そして Windows x64 です。
ARM64 の Windows はまだ認定されておらず、Broker は実行を拒否します。ARM64 上でエミュレーション
実行される x64 プロセスも同様です。

セットアップの前に、使うエージェントだけをインストールしてください。
[エージェントのセットアップと PATH の事前確認](docs/supported_agents/README.md#preflight) を参照。

現在のリリースをコマンド 1 つでインストールします:

Linux / Apple Silicon macOS:

```bash
curl --proto '=https' --tlsv1.2 -fsSL https://cosyncing.com/install.sh | sh
```

Windows x64 (PowerShell):

```powershell
powershell -NoProfile -c "irm https://cosyncing.com/install.ps1 | iex"
```

Windows 11 x64 をサポートしています。Windows 10 はサポート対象外です。Microsoft Defender が
インストーラーをトロイの木馬と判定する場合がありますが、強制的にインストールするために Defender を無効にしないでください。

インストーラーはリリースを検証し、Broker と対応するデスクトップクライアントを導入してから、
対話式の setup とクライアントのペアリングを行います。ヘッドレス Linux と Linux arm64 には
サーバーのみを導入します。Bun は必要に応じて取得するため、Node.js/npm の事前導入は不要です。
サーバーのみの導入、非対話インストール、署名付き更新は[インストールガイド](docs/installation/script-install.md)を参照してください。

npm での配布は **0.6.6** で終了しました；新規インストールや[既存環境の移行](docs/installation/script-install.md#npm-installations)には上記のインストーラーを使用してください。

### セットアップ後

`cosy pair --broker-url https://cosy.example.com` は、クライアントから到達できるそのオリジンを、
5 分間有効・1 回限りの QR コードに含めます。この URL は保存も疎通確認もされません。クライアントが
すでに Broker の URL を知っている場合は、フラグを省略すると認証のみの提示になります。
[接続方法の選び方](docs/connectivity/README.md) を参照してください。クライアントから QR コードを
読み取るとアクセスを許可できます。`cosy devices list` でペアリング済みの端末を一覧表示し、
`cosy devices revoke <id>` で 1 台を失効させます。

セットアップ後、`cosy doctor` はマシンを変更せずに診断し、`cosy status` はインストール、サービス、
エージェント、セッションの状況をまとめます。

## クライアント

同梱の Flutter Web アプリは、あなた自身の Broker が `/cosy/` で配信します。実行時に第三者の
ホストからアプリケーションコードを取得することはありません。セットアップが URL を表示するので、
Broker に到達できるブラウザーで開いてください。Android とデスクトップのクライアントは
[GitHub Releases](https://github.com/cosyncing/cosyncing/releases?q=%22cosyncing%20client%22) から入手できます。
iOS クライアントは後日 TestFlight で提供予定です。

Electron 版デスクトップアプリは Windows 11 x64（インストーラーまたはポータブル ZIP）、
Apple Silicon 搭載 Mac（DMG または ZIP）、Linux x64（tar.gz）に対応しています。
Linux ではグラフィカルデスクトップ、GTK 3、NSS、ALSA が必要です。ログイン情報の保存と
Chromium のサンドボックスについては[動作要件](docs/installation/prerequisites.md#desktop-app)をご覧ください。

<p align="center">
  <a href="https://cosyncing.com/ja/demo/">
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/shots/demo/real/dark/workspace.png">
      <img src="https://cosyncing.com/assets/shots/demo/real/light/workspace.png"
           alt="セッション一覧とライブの会話を横に並べた cosyncing の横向きワークスペース" width="620">
    </picture>
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/shots/demo/real/dark/sessions.png">
      <img src="https://cosyncing.com/assets/shots/demo/real/light/sessions.png"
           alt="プロジェクトごとにセッションをまとめ、状態をライブ表示する cosyncing の縦向きクライアント" width="180">
    </picture>
  </a>
</p>

**サーバー** — Broker が動作する環境:

<p>
  <img alt="macOS on Apple Silicon" src="https://img.shields.io/badge/macOS-Apple%20Silicon-0F766E?logo=apple&logoColor=white">
  <img alt="Windows x64" src="https://img.shields.io/badge/Windows-x64-0F766E?logo=windows&logoColor=white">
  <img alt="Linux x64 and arm64" src="https://img.shields.io/badge/Linux-x64%20%C2%B7%20arm64-0F766E?logo=linux&logoColor=white">
</p>

**クライアント** — ソースツリーと CI が対象とする 6 つのプラットフォーム:

<p>
  <img alt="Android" src="https://img.shields.io/badge/Android-3DDC84?logo=android&logoColor=white">
  <img alt="iOS" src="https://img.shields.io/badge/iOS-0D96F6?logo=apple&logoColor=white">
  <img alt="Linux" src="https://img.shields.io/badge/Linux-FCC624?logo=linux&logoColor=black">
  <img alt="macOS" src="https://img.shields.io/badge/macOS-6E6E73?logo=apple&logoColor=white">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-0078D4">
  <img alt="Web" src="https://img.shields.io/badge/Web-E34F26?logo=html5&logoColor=white">
</p>

このリリースでは x64 の Windows で Broker をネイティブに動かせます。ARM64 の Windows は対象外
です。まだ認定されておらず、Broker は未検証のまま動くのではなく拒否します。ARM64 上でエミュレー
ション実行される x64 プロセスも同じ扱いです。そのプロセスは自身を x64 と報告するため、Broker は
実際のマシン種別を Windows に直接問い合わせます。Intel macOS でのサーバー動作は引き続き未対応
です。WSL も Linux ホストとして引き続き対応します。WSL を使い続ける場合、Broker のループバックを
転送する接続ソフトウェアはその Broker に到達できる場所で動かす必要があるため、方法ごとのガイドを
参照してください。

## プライバシーとセキュリティ

Broker はあなたのマシンで、あなたのアカウントの権限で動きます。Broker の状態はそこに保存され、
セッションの内容は、あなたが選んだネットワーク経由で認証済みのクライアントにだけ送られます。
その通信経路に当方が運用するサービスは存在せず、分析や広告のテレメトリーも含みません。任意の
機能は、明示されたサービス（ローカルの Tokdash の使用量データなど）にのみ接続します。cosyncing が
接続事業者を設定したり接続したりすることはありません。プロキシ、トンネル、VPN、メッシュはすべて
運用者が管理します。インストーラーが管理する Broker と記録済みのデスクトップクライアントは `cosy update` で更新できます。

脆弱性は GitHub のプライベート脆弱性報告から、[SECURITY.md](SECURITY.md) の手順に従って報告して
ください。

## リポジトリ構成

- `packages/typescript/` — Broker、ワイヤーコントラクトの所有者、エージェントのアダプター、
  トランスポート、暗号。
- `packages/dart/` — クライアントのコントラクト、トランスポート、Flutter アダプター、暗号。
- `apps/desktop/` — Windows、macOS、Linux 向けの Electron 版デスクトップアプリ。
- `apps/client/` — Android、iOS、Web 向けの Flutter アプリと従来のデスクトップ用ランナー。
- `contracts/generated/` — Broker が所有する、フラット化されたクライアントコントラクトの
  スナップショット。
- `apps/poc-ui/` — 本番向けではない概念実証 UI。決定的な Broker テストのために残しています。

## 開発

リポジトリは `.fvmrc` で Flutter 3.44.9 を、`package.json` で Bun 1.4.5 を固定しています。
コマンドはリポジトリのルートで実行してください。

```bash
bun install --frozen-lockfile
bun run client:pub-get
bun run typecheck
bun run client:analyze
bun run client:test
```

Broker が所有するクライアントコントラクトは `bun run contract:generate` で再生成します。CI は
`bun run contract:check` を実行し、スナップショットが古ければ失敗します。

入口は [docs/README.md](docs/README.md) と
[build and test](docs/development/build-test.md) です。変更を提案する前に
[CONTRIBUTING.md](docs/CONTRIBUTING.md) と [CODE_OF_CONDUCT.md](docs/CODE_OF_CONDUCT.md) を読んで
ください。コントリビュートは fork + Pull Request 方式で、各コミットに `git commit -s` の署名が
必要です。使い方の質問は GitHub Discussions、再現できる不具合は GitHub Issues へ
——[SUPPORT.md](docs/SUPPORT.md) を参照してください。前身のクライアントからのインストールは
新規状態から始まります。[local data and upgrades](docs/development/data-and-upgrades.md) を
参照してください。
（コントリビューター向けドキュメントは現在すべて英語です。）

## ライセンス

ファーストパーティのソースは Apache License 2.0 で提供されます。[LICENSE](LICENSE) と
[NOTICE](NOTICE) を参照してください。
