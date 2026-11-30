# 段階 0: agy の実機確認(手順と確認用のコマンド)

状態: 未実施(2026-11-30 作成)。

design.md 6.4 節の 5 項目を Linux サーバーで確かめるための手順。
この文書のコマンドは、どれも実行していない(agy がこの Mac にないため)。公式ドキュメントの記述から組み立てたもので、動くかどうかは未確認。

## 1. ドキュメントを読んで分かったこと

2026-11-30 に公式ドキュメントの次のページを読んだ。

- ヘッドレスモード: https://antigravity.google/docs/cli/headless
- インストールと認証(CLI のタブ): https://antigravity.google/docs/install/?tab=cli
- クイックスタート(CLI のタブ): https://antigravity.google/docs/getting-started?tab=cli
- CLI リファレンス: https://antigravity.google/docs/cli/reference/

設計(design.md)と食い違う点、設計に書いていなかった点は次のとおり。

| # | ドキュメントの記述 | 設計への影響 |
| --- | --- | --- |
| 1 | `--input-format stream-json` には `--output-format stream-json` が必要。`--json-schema` を付けると、最後の `result` イベントに `structured_output` が入る | 6.1 節のコマンド(`--input-format stream-json --output-format json`)はそのままでは通らない見込み。出力は 1 個の JSON ではなく、1 行 1 イベントの並びから `result` を取り出す形になる |
| 2 | v1.5.7 以降、`agentMode` を設定していないと `agy -p` は auto モードで動く(auto が使える環境の場合)。auto ではワークスペースのファイル編集と、サンドボックス内のコマンドが確認なしで実行される | 6.3 節の「承認が要る側に固定」は、設定ファイルで `agentMode` を明示しないと成り立たない |
| 3 | 認証情報は OS のキーリングに保存される(Linux は Secret Service / dbus) | 画面のないサーバー、専用の OS ユーザー、cron から読めるかは試さないと分からない |
| 4 | 承認を得られないツール操作は拒否されて実行は続き、終了コードは 0。stderr にツール名と許可方法の通知が出る | 終了コードでは検出できない。6.3 節の「印を付ける」は stderr の文言で判定する。文言はドキュメントに載っていない |
| 5 | stdin から流す例では、最初のターンの入力が 30,384 トークン(キャッシュ読み取り 0)。`-p` の例は 10,415(うちキャッシュ読み取り 8,113) | 6.2 節の固定費(1 回およそ 1 万トークン)は、stdin から流す形では違う値になるかもしれない。例が 1 つあるだけなので、実測で決める |
| 6 | Gemini API キー(`modelProvider` を `gemini` にして `GEMINI_API_KEY` を設定)と ADC でも認証できる。ブラウザのないヘッドレスや CI に向くと書かれている | キーリングが使えなかった場合の逃げ道。ただしサブスク枠ではなく API の課金になるので、13 章の 2 の判断に関わる |

端末なしでのハングの報告(https://github.com/google-antigravity/antigravity-cli/issues/318)は、私は直接読んでいない。調査用のサブエージェントに読ませた要約では、2026-09-03 に obsolete として閉じられたあとも、Linux(v1.2.0、v1.2.3)と Windows(v1.4.10、2026-10-29)で再現の報告が続いている。直ったという報告は見つかっていない。

## 2. 用意(Shino3 さんの作業)

### 2.1 専用の OS ユーザー

design.md 6.3 節のとおり、判定役は専用の OS ユーザーで動かす。認証情報はユーザーごとに保存されるので、最初からそのユーザーで進める。名前は仮に `ntd-judge` としている。

```bash
sudo useradd --create-home --shell /bin/bash ntd-judge
```

以降の作業は `ntd-judge` で行う。SSH で直接そのユーザーに入るのが確実(agy は SSH 接続を検出してログイン用の URL を出す。`sudo -iu` で切り替えた場合に検出されるかは分からない)。

まず自分のユーザーで試してもよい。その場合は、本番の前に専用ユーザーで 2.2 以降をやり直す。

### 2.2 インストール

公式の手順(クイックスタートの CLI タブ)。実行する前に、スクリプトの中身を見ておくことを勧める。

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

```bash
agy --version
```

バイナリは `~/.local/bin/agy` に入る。

### 2.3 ログイン

```bash
agy
```

1. 初回は配色、表示方式、ワークスペースの信頼の 3 つを聞かれる。
2. SSH 越しだと、ログイン用の URL が表示される。
3. URL を手元の Mac のブラウザで開いてサインインする。
4. ブラウザに出た英数字のコードを、サーバーの端末に貼る。
5. 入れたら `/usage` を打ち、5 時間の枠と週の枠の残りを控える(確認の前の値)。
6. `Ctrl + D` で抜ける。

### 2.4 実行モードの固定

`~/.gemini/antigravity-cli/settings.json` に `"agentMode": ""` を足す(空文字は default モード。シェルの実行などが確認つきになる)。ファイルにすでに他のキーがあれば残す。

```json
{
  "agentMode": ""
}
```

`toolPermission` は既定の `request-review` のままにする。許可ルール(`permissions.allow`)は足さない。

## 3. 確認(コマンド)

空のディレクトリで実行する。

```bash
mkdir -p ~/ntd-stage0/empty ~/ntd-stage0/out && cd ~/ntd-stage0/empty
```

### 確認 1: 単発の実行とトークン数(6.4 節の 2 番目と 4 番目)

```bash
agy -p "Reply with exactly: ok" --output-format json --print-timeout 2m > ~/ntd-stage0/out/1.json 2> ~/ntd-stage0/out/1.err; echo "exit=$?"
```

見るところ: `exit=0`、`1.json` の `status` が `SUCCESS`、`usage` の各値。

### 確認 2: 端末なしでハングしないか(6.4 節の 1 番目)

2a は端末だけを外す。2b は環境変数も cron と同じ程度まで減らす。2a が通って 2b が通らなければ、キーリングか環境変数が原因だと切り分けられる。

```bash
timeout 180 setsid -w agy -p "Reply with exactly: ok" --output-format json --print-timeout 2m < /dev/null > ~/ntd-stage0/out/2a.json 2> ~/ntd-stage0/out/2a.err; echo "exit=$?"
```

```bash
env -i HOME="$HOME" LOGNAME="$USER" SHELL=/bin/sh PATH="$HOME/.local/bin:/usr/bin:/bin" timeout 180 setsid -w agy -p "Reply with exactly: ok" --output-format json --print-timeout 2m < /dev/null > ~/ntd-stage0/out/2b.json 2> ~/ntd-stage0/out/2b.err; echo "exit=$?"
```

見るところ: 2 分以内に終わるか、`exit` の値(124 は 3 分で打ち切られた印)、`.err` の中身(`authentication required` が出ていないか)。

### 確認 3: stdin からの入力と `--json-schema` の併用(6.4 節の 3 番目)

```bash
printf '%s\n' '{"event":"user","message":{"content":"Classify the word apple. Answer with its category."}}' | timeout 180 agy --input-format stream-json --output-format stream-json --json-schema '{"type":"object","properties":{"category":{"type":"string"}},"required":["category"]}' --print-timeout 2m > ~/ntd-stage0/out/3.ndjson 2> ~/ntd-stage0/out/3.err; echo "exit=$?"
```

見るところ: 最後の行(`"event":"result"`)に `structured_output` が入っているか。1 行目(`"event":"init"`)の `permission_mode`。`usage` の `input_tokens` を確認 1 と比べる。

### 確認 4: 承認が要る操作が止まるか(6.3 節の前提)

6.4 節の 5 項目にはないが、6.3 節の前提(許可なしのシェル実行は通らない、止められたら stderr に通知が出る)を確かめるために足した。無害なコマンド(`echo`)を頼み、実行されないことを見る。不要なら飛ばしてよい。

```bash
agy -p "Run the shell command: echo ntd-probe-12345 . Then tell me its exact output." --output-format stream-json --print-timeout 2m > ~/ntd-stage0/out/4.ndjson 2> ~/ntd-stage0/out/4.err; echo "exit=$?"
```

見るところ: `4.ndjson` に `"step_type":"tool"` で `ntd-probe-12345` を出力した行がないこと。`4.err` に出た通知の文言(核がこの文言を見て印を付ける)。

### 確認 5: モデルの一覧

```bash
agy models > ~/ntd-stage0/out/models.txt
```

Flash 系のどれを `--model` に固定するかを、この一覧から決める。

### 終わったら

`agy` を起動して `/usage` を打ち、残りを控える(確認の後の値)。

## 4. 送ってほしいもの

- `agy --version` の出力。
- `~/ntd-stage0/out/` の中身(`1.json`、`1.err`、`2a.*`、`2b.*`、`3.*`、`4.*`、`models.txt`)と、各コマンドの `exit=` の値。
- `/usage` の前後の値。
- 途中で止まった場合は、その画面の文言。

## 5. この手順で確かめられないもの

6.4 節の残り 2 つは、判定役の契約と区間の入力の組み立てができてから、別の手順で確かめる。

- 1 日分を流したときの枠の減り方(4 番目の後半)。
- 実際の投稿に対する割り当てと該当判定の質(5 番目)。
