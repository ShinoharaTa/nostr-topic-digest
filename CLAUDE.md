# nostr-topic-digest

Nostr の投稿を集めて話題ごとに束ね、興味のある話題に当たる投稿と人の一覧、指定した時間幅の要約を出す Bot。
判定は Antigravity CLI(`agy`)のヘッドレス実行で行い、解析済みの範囲は保存した結果だけで答える。

## まず読むもの

- [docs/design.md](docs/design.md): 作るもの、調べて分かったこと、処理の流れ、データ、段階、やらないこと、未決事項
- [config.example.yaml](config.example.yaml): 設定ファイルの形

## 約束事

- 会話・コメント・コミットメッセージは日本語。
- 作る範囲は docs/design.md の 1 章の 4 つ。12 章「やらないこと」は作らない。足したいものや設計と違うやり方を思いついたら、実装せずに本人に相談する(GitHub リポジトリができたあとは Issue に起票する)。
- docs/design.md の 13 章に未決事項と仮置きがある。決まったら design.md を更新する。
- NIP を使う実装の前に、その NIP の現行の本文を読み、使う部分を書き出してから実装する。
- リレーへの負荷を増やさない。取得は since による差分。開発中の動作確認は短い時間幅と小さい limit で行う。
- リレーへの投稿(EVENT の送信)は、本人の指示があるまで実行しない。テストはローカルの偽リレーか、署名だけして送らない形で行う。
- 判定役(agy)には `--dangerously-skip-permissions` を付けない。許可ルールも足さない。投稿本文は他人が書いた文字列として扱う。
- agy はこの Mac に入っていない。判定役は「stdin に JSON、stdout に JSON」のコマンドとして作り、テストは規則ベースの偽の判定役で通す。
- 判定役の出力は、スキーマと ID の検証を通ったものだけ保存する。一部だけ保存しない。
- 「直った」「動いた」と報告する前に実際に動かし、何をどう確かめたかを書く。確かめていないものは未確認と書く。
- 数字は実際に数えた値だけを書く。概算には概算と書く。
- ページやテンプレートの見た目は、PNG に出して送ってから確認を求める(幅 375px と 1280px)。
- 秘密(nsec、Cloudflare のトークン、取り込み口の共有秘密)をコミットしない。`.env`、`config.yaml`、`data/` はコミットしない。
- commit、push、GitHub リポジトリの作成、Cloudflare へのデプロイ、D1 の作成は、頼まれたときだけ行う。
- 1 つの変更は小さく。テストが通ってから次へ進む。

## 置いてあるもの

- `tools/measure-flow.mjs`: 日本語圏リレー 5 本の直近 24 時間の kind 1 を数える(読み取りのみ。`node tools/measure-flow.mjs`)。design.md 3.4 節の数字はこれで取った。
- `src/db/`: 手元の SQLite。`migrations.ts` がスキーマ(design.md 7 章の 15 テーブル)、`database.ts` が開く処理と移行。コミット済みの移行は書き換えず、末尾に足す。
- `src/collect/`: 収集。`collect.ts` が 1 回分の取得(前回の続きか、指定した範囲)、`profiles.ts` がまとめに載る人のプロフィール(kind 0)の取得、`relay-client.ts` が読み取り専用の接続(REQ と CLOSE しか送らない)、`coverage.ts` が区間 × リレーの取得状況。
- `src/preprocess/`: 前処理(LLM を使わない)。`links.ts` が返信・引用・リポスト・言及・URL・ハッシュタグの抜き出し、`preprocess.ts` がそれを links に入れる処理、`deletions.ts` が削除依頼(NIP-09)・消去依頼(NIP-62)・有効期限(NIP-40)の反映(収集・解析・書き出し・話題の集計の前に毎回行う)。
- `src/analyze/`: 30 分区間の判定。`prepare.ts` が入力の組み立て、`contract.ts` が判定役との契約(入力と出力の形、検証)、`judge.ts` が判定役の起動、`commit.ts` が確定とレシート、`analyze.ts` が 1 区間分の流れ(やり直しを含む)。
- `schemas/bucket-v3.json`: 判定役の出力の JSON Schema(契約の版 3。話題の中のレーンを含む)。変えるときは版を上げる。
- `src/judge/`: 規則だけの偽の判定役(`rule.ts`)と、それをコマンドとして動かす入口(`rule-judge.ts`)。意味は見ない。テストと、agy が使えるまでのつなぎ用。
- `src/template/render.ts`: テンプレートの描画。値の埋め込みと繰り返しだけで、値は必ず HTML の特殊文字を置き換える(置き換えない書き方は使えない)。
- `src/flow/`: 流れのページ(design.md 14 章)。`terms.ts` と `moments.ts` が場面(参加者のあいだで急に増えた語)の見つけ方、`from-db.ts` が判定結果と参加者の投稿から入力を作る処理(出どころの分け方、タグなしで拾う規則)、`build.ts` が行・レーン・交わる時間・帯グラフへの組み立て、`text.ts` が名前と本文の整形、`page.ts` がテンプレートでの描画。
- `templates/flow/`: 流れのページのテンプレート(`page.html`、`post.html`、`style.css`)と見本(`sample-input.json` が入力、`sample.json` がそこから組み立てたデータ。投稿は作りもの)。
- `events/`: イベントの定義(話題、レーンの手がかりの語、期間、予定)。秘密は入れないのでコミットする。`--config events/<名前>.yaml` で使う。イベントごとの違いはここに持たせ、コードはイベントによらない形に保つ(ブランチで分けない)。
- `src/preview/` と `src/cli/preview.ts`: 書き出したページを、許可した IP アドレスの端末にだけ返すプレビュー用のサーバー(読むだけ)。
- `src/pages/` と `functions/_middleware.ts`: Cloudflare Pages の前段の処理。許可した IP アドレス(Pages の秘密の値 `ALLOWED_IPS`、コンマ区切り)の端末にだけ返し、値がなければ誰にも返さない。IP の判定(`src/pages/ip.ts`)は手元のプレビューと共通。
- `src/site/` と `src/cli/site.ts`: Pages に置くディレクトリ(`data/site`)の仕上げ。ページの一覧(index.html)と、応答ヘッダーの指定(_headers)を書く。
- `tools/shot.mjs`: HTML を、端末の幅を指定して PNG に撮る(ヘッドレスの Chrome を使う)。見た目の確認は、これで幅 375px と 1280px を撮って送る。`--scheme dark` で暗い画面、`--anchor <id>` か `--top` と `--height` でページの一部を撮る。
- `src/topics/`: 規則だけの話題判定(agy が使えるまでのつなぎ)。`rule-match.ts` が手がかりの語と返信・引用のつながりで選ぶ処理、`topic-report.ts` が集計。結果は保存しない(topic_posts には書かない)。
- `src/cli/`: コンソールのコマンド。`collect.ts` が収集、`analyze.ts` が区間の解析、`topic.ts` が話題の集計、`profiles.ts` がプロフィールの取得、`flow.ts` が流れのページの書き出し。
- `src/config.ts`: 設定ファイルの読み込み(いま読むのは `sources`、`analyzer` の `bucket_minutes` / `delay_minutes` / `command`、`topics`(レーンを含む)、`digests`)。`src/time.ts` が「2026-11-29 08:00」の形の時刻の読み取り。
- `src/test/`: テスト(vitest)。`helpers/fake-relay.ts` がローカルの偽リレー。
- [docs/nips.md](docs/nips.md): 本文を読んだ NIP と、使う部分の書き出し。
- [docs/stage0-agy.md](docs/stage0-agy.md): 段階 0(agy の実機確認)の手順と確認用のコマンド。公式ドキュメントと設計の食い違いもここにある。

## コマンド

- `npm test`: テスト。
- `npm run typecheck`: 型検査。
- `npm run lint`: biome の検査(対象は `src/` と直下の JSON)。`npm run format` で整形を当てる。
- `npm run build`: `dist/` に出す。
- `npm run collect -- --minutes 10`: リレーから前回の続き(初回は直近 10 分)を読み取り、`data/digest.sqlite` に保存して結果を表示する。`config.yaml` が要る。オプションは `npm run collect -- --help`。
- `npm run collect -- --from "2026-11-29 08:00" --until "2026-11-30 16:00" --limit 500 --max-pages 100`: 指定した範囲を読み取る(前回の位置は動かさない)。
- `npm run analyze -- --from "2026-11-29 08:00" --until "2026-11-30 16:00" --judge rule`: 保存済みの投稿を区間ごとに判定役へ渡し、検証を通った結果を確定してレシートを残す。`--judge rule` は偽の判定役。確定した区間は解析し直されないので、偽の判定役を試すときは DB の写しに対して動かす(`--db` と `--receipts` で場所を変える)。
- `npm run topic -- --from "2026-11-29 08:00" --until "2026-11-30 16:00"`: 保存済みの投稿のうち、設定の `topics` に当たるものを規則で数えて表示する(リレーには取りに行かない)。`--list` で当たった投稿を並べる。
- `npm run profiles -- --digest nostrasia-2026`: 設定の `digests` のまとめの参加者のプロフィール(名前、アイコン、ボットの自己申告)を、リレーから読み取って保存する(頼むのは参加者のぶんだけ。`--refresh` で取り直す)。
- `npm run flow -- --digest nostrasia-2026 --out data/flow/day.html`: 保存済みの判定結果と参加者の投稿から、流れのページを HTML に書き出す(リレーには取りに行かない)。
- `npm run flow -- --input data/flow/x.json --out data/flow/x.html`: 判定結果を使わず、投稿の一覧(JSON)から書き出す(リレーにも DB にも触らない)。入力の形は `templates/flow/sample-input.json`。見本を描くなら `npm run flow -- --data templates/flow/sample.json --out data/flow/sample.html`。
- `npm run flow -- --config events/nostrasia-2026.yaml --digest nostrasia-2026 --publish --out data/site/nostrasia-2026/index.html`: 公開用に書き出す(参加者のほかの投稿を入れない)。書き出したページは git に入れない。
- `npm run site`: `data/site` に、ページの一覧と応答ヘッダーの指定を書く。
- `npx wrangler pages deploy data/site --project-name nostr-topic-digest --branch main`: Cloudflare Pages に置く(リポジトリの直下で動かす。`functions/` も一緒に置かれる)。許可する IP アドレスは `npx wrangler pages secret put ALLOWED_IPS --project-name nostr-topic-digest` で入れる(値は git に入れない)。置くのは頼まれたときだけ。
- `npm run preview -- --allow 100.64.0.0/10`: `data/site` を配信する。許可した IP アドレスとアドレスの範囲(コンマ区切り)の端末にだけ返し、それ以外は 403。この Mac 自身からはいつでも見られる。
- `node tools/shot.mjs data/flow/x.html data/flow/x-375.png --width 375`: HTML を PNG に撮る。幅 1280 は `--width 1280`。実際の投稿を使った確認用のファイルは `data/`(コミットしない)に置く。

## 最初の指示

1. docs/design.md を全部読む。
2. 13 章の 2〜7 を番号付きで本人に聞く。各項目に仮置きを添え、返事がない項目は仮置きで進める。6(最初の話題)だけは仮置きがないので、返事をもらうまで話題の中身を決めない。
3. 実装の前に、段階 1 の作業をまとまりごとの一覧にして本人に見せる。GitHub リポジトリを作るかどうかもここで聞く。
4. 段階 1 のうち、agy にも Cloudflare にも頼らない部分から作る。順番は、リポジトリの土台(TypeScript、biome、テスト)、SQLite のスキーマ、収集(差分取得と取得状況の記録)、前処理と第一段の束ね、区間の入力の組み立て、判定役の契約(JSON Schema、検証、やり直し、レシート)と規則ベースの偽の判定役。まとまりごとに、実際に動かして確かめた内容を報告する。
5. 段階 0(agy の実機確認、design.md 6.4 節)は本人の手が要る。Linux サーバーに agy を入れてログインしてもらう手順と、確認用のコマンドを用意して頼む。結果が出るまで、判定の質やトークン数については断定しない。
6. Worker と D1(同期、まとめページ、テンプレート)は 4 が動いてから。D1 の作成とデプロイの前に本人に確認する。
