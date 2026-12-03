# nostr-topic-digest

Nostr の投稿を集めて話題ごとに束ね、興味のある話題に当たる投稿と人の一覧、指定した時間幅の要約を出す Bot。
判定は Antigravity CLI(`agy`)のヘッドレス実行で行い、解析済みの範囲は保存した結果だけで答える。

流れのページ(design.md 14 章)は、2026-12-02 に別のリポジトリへ分けた。このリポジトリは分類のコアで、`npm run export` で話題の書き出し(JSON Lines)を出すところまで。

| リポジトリ | 役目 |
| --- | --- |
| nostr-topic-digest(ここ) | 収集、保存、つながりの抜き出し、削除の反映、削除・追加の依頼の記録、区間の判定(判定役との契約)、話題とレーンの定義、プロフィール。話題の書き出し |
| nostr-flow-extract | 書き出しとイベントの定義(題、期間、予定)から、場面を見つけ、載せる投稿を決めて、流れの入力(JSON)を出す |
| nostr-flow-page | 流れの入力から HTML を書き出し、Cloudflare Pages に置く(手元のプレビュー、PNG に撮る道具もそちら。置いたページは誰にでも返す) |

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
- `src/collect/`: 収集。`collect.ts` が 1 回分の取得(前回の続きか、指定した範囲)、`profiles.ts` が話題に当たる投稿をした人のプロフィール(kind 0)の取得、`lookup.ts` が ID で指した 1 件の投稿とその作者の削除依頼の取得、`relay-client.ts` が読み取り専用の接続(REQ と CLOSE しか送らない)、`coverage.ts` が区間 × リレーの取得状況。
- `src/preprocess/`: 前処理(LLM を使わない)。`links.ts` が返信・引用・リポスト・言及・URL・ハッシュタグの抜き出し、`preprocess.ts` がそれを links に入れる処理、`deletions.ts` が削除依頼(NIP-09)・消去依頼(NIP-62)・有効期限(NIP-40)の反映(収集・解析・書き出し・話題の集計の前に毎回行う)。
- `src/analyze/`: 30 分区間の判定。`prepare.ts` が入力の組み立て、`contract.ts` が判定役との契約(入力と出力の形、検証)、`judge.ts` が判定役の起動、`commit.ts` が確定とレシート、`analyze.ts` が 1 区間分の流れ(やり直しを含む)。
- `schemas/bucket-v3.json`: 判定役の出力の JSON Schema(契約の版 3。話題の中のレーンを含む)。変えるときは版を上げる。
- `src/judge/`: 規則だけの偽の判定役(`rule.ts`)と、それをコマンドとして動かす入口(`rule-judge.ts`)。意味は見ない。テストと、agy が使えるまでのつなぎ用。
- `src/export/export.ts` と `schemas/export-v1.json`: 話題の書き出し(JSON Lines。版 1)。期間の前後を含めた kind 1 の投稿(消したものと除外リストの人を除く)に、判定、つながり、話題の語やタグを含むか、レーンの手がかりの語に当たるかを添え、プロフィールと取得状況と話題の定義(版つき)も出す。nostr-flow-extract はこれだけを読む。形を変えるときは版を上げ、nostr-flow-extract の `schemas/` の写しも直す。
- `events/`: イベントごとの収集と判定の設定(リレー、話題、レーンの手がかりの語)。秘密は入れないのでコミットする。`--config events/<名前>.yaml` で使う。流れのページの題・期間・予定は nostr-flow-extract の `events/` にある。
- `src/topics/`: 規則だけの話題判定(agy が使えるまでのつなぎ)。`rule-match.ts` が手がかりの語と返信・引用のつながりで選ぶ処理、`topic-report.ts` が集計(結果は保存しない。topic_posts には書かない)、`authors.ts` が話題に当たる投稿をした人。
- `src/requests/`: 削除・追加の依頼(design.md 10 章の追記)。`requests.ts` が nevent と note の読み取りと記録(post_requests。手元にだけ持つ)、`apply.ts` がリレーへの読み取りと反映。
- `src/cli/`: コンソールのコマンド。`collect.ts` が収集、`analyze.ts` が区間の解析、`topic.ts` が話題の集計、`profiles.ts` がプロフィールの取得、`export.ts` が話題の書き出し、`request.ts` が削除・追加の依頼。
- `src/config.ts`: 設定ファイルの読み込み(いま読むのは `sources`、`analyzer` の `bucket_minutes` / `delay_minutes` / `command`、`topics`(レーンを含む)、`digests`(タイムテーブルは読まない))。`src/time.ts` が「2026-11-29 08:00」の形の時刻の読み取り。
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
- `npm run profiles -- --config events/nostrasia-2026.yaml --topic nostrasia --from "2026-11-28 12:00" --until "2026-11-30 12:00"`: 期間の前後 1 日(`--around-hours` で変えられる)に話題に当たる投稿をした人のプロフィール(名前、アイコン、ボットの自己申告)を、リレーから読み取って保存する(頼むのはその人たちのぶんだけ。`--refresh` で取り直す)。
- `npm run export -- --config events/nostrasia-2026.yaml --topic nostrasia --from "2026-11-28 12:00" --until "2026-11-30 12:00" --out data/export/nostrasia-2026.jsonl`: 話題の書き出しを出す(前後 1 日を含む。リレーには取りに行かない)。書き出しには他人の投稿がそのまま入るので、`data/` に置いて git に入れない。
- `npm run request -- remove <nevent か note> --config events/nostrasia-2026.yaml --db data/nostrasia-2026.sqlite`: 削除の依頼を受けた投稿を、書き出しに出さないよう記録する(作者の削除依頼もリレーに探しに行き、あれば反映する)。`add <nevent か note> --topic <id>` で、話題に当たった投稿として足す。`list` で記録を並べる。記録は手元のデータベースにだけ残る。反映するには、書き出し → 抽出 → ページで作り直して置き直す。
- Nostrasia 2026 の判定済みのデータは `data/nostrasia-2026.sqlite`(`data/digest.sqlite` の写しに規則の判定役で解析したもの。git には入れない)。流れのページはこれから書き出す。
- 流れのページを作るとき: 書き出しを nostr-flow-extract の `npm run extract` に渡し、その出力を nostr-flow-page の `npm run page` に渡す(手順はそれぞれの CLAUDE.md)。

## 最初の指示

1. docs/design.md を全部読む。
2. 13 章の 2〜7 を番号付きで本人に聞く。各項目に仮置きを添え、返事がない項目は仮置きで進める。6(最初の話題)だけは仮置きがないので、返事をもらうまで話題の中身を決めない。
3. 実装の前に、段階 1 の作業をまとまりごとの一覧にして本人に見せる。GitHub リポジトリを作るかどうかもここで聞く。
4. 段階 1 のうち、agy にも Cloudflare にも頼らない部分から作る。順番は、リポジトリの土台(TypeScript、biome、テスト)、SQLite のスキーマ、収集(差分取得と取得状況の記録)、前処理と第一段の束ね、区間の入力の組み立て、判定役の契約(JSON Schema、検証、やり直し、レシート)と規則ベースの偽の判定役。まとまりごとに、実際に動かして確かめた内容を報告する。
5. 段階 0(agy の実機確認、design.md 6.4 節)は本人の手が要る。Linux サーバーに agy を入れてログインしてもらう手順と、確認用のコマンドを用意して頼む。結果が出るまで、判定の質やトークン数については断定しない。
6. Worker と D1(同期、まとめページ、テンプレート)は 4 が動いてから。D1 の作成とデプロイの前に本人に確認する。
