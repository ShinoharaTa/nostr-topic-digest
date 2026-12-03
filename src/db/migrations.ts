/**
 * スキーマの移行。配列の n 番目(0 始まり)を当てると PRAGMA user_version が n + 1 になる。
 * 一度コミットした移行は書き換えない。変えるときは末尾に足す。
 *
 * 時刻はすべて unix 時刻(秒)。区間は開始時刻(bucket_start)で指す。
 */

const HEX64 = (column: string) => `length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*'`;

/** 版 1: docs/design.md 7 章「手元の SQLite」の 15 テーブル。 */
const V1 = `
-- 生のイベント(NIP-01)。sig は持たない。
-- 削除依頼などで消したものは行を残し、content を空にして deleted_at を入れる(再受信しても戻らないように)。
CREATE TABLE events (
  id          TEXT PRIMARY KEY CHECK (${HEX64("id")}),
  pubkey      TEXT NOT NULL CHECK (${HEX64("pubkey")}),
  created_at  INTEGER NOT NULL,
  kind        INTEGER NOT NULL CHECK (kind BETWEEN 0 AND 65535),
  content     TEXT NOT NULL,
  tags        TEXT NOT NULL CHECK (json_valid(tags)),  -- JSON の配列
  received_at INTEGER NOT NULL,                        -- 手元に最初に届いた時刻
  deleted_at  INTEGER                                  -- 消した時刻。消していなければ NULL
) STRICT;
CREATE INDEX events_created_at ON events (created_at);
CREATE INDEX events_pubkey_created_at ON events (pubkey, created_at);

-- リレーごとの取得位置と状態。
CREATE TABLE relay_state (
  relay_url        TEXT PRIMARY KEY,
  status           TEXT NOT NULL DEFAULT 'idle',  -- 値は収集を作るときに決める
  last_received_at INTEGER,                       -- 最後にイベントを受け取った時刻。再接続時の since の基準
  backfill_cursor  INTEGER,                       -- 初回の遡りで次に until に使う時刻。未着手は NULL
  last_error       TEXT,
  updated_at       INTEGER NOT NULL
) STRICT;

-- どのリレーで見えたか。
CREATE TABLE event_relays (
  event_id  TEXT NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  relay_url TEXT NOT NULL REFERENCES relay_state (relay_url),
  seen_at   INTEGER NOT NULL,
  PRIMARY KEY (event_id, relay_url)
) STRICT, WITHOUT ROWID;

-- 区間 × リレーの取得状況。complete = 取れた、partial = 途中で切れた、missing = 取れていない。
CREATE TABLE coverage (
  bucket_start  INTEGER NOT NULL,
  relay_url     TEXT NOT NULL REFERENCES relay_state (relay_url),
  status        TEXT NOT NULL CHECK (status IN ('complete', 'partial', 'missing')),
  missing_from  INTEGER,  -- partial のとき、欠けている範囲の始まり
  missing_until INTEGER,  -- partial のとき、欠けている範囲の終わり
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (bucket_start, relay_url)
) STRICT, WITHOUT ROWID;

-- 投稿から抜き出したつながり。
-- root / reply / quote の target はイベント ID、mention は公開鍵、url は URL、hashtag はタグの文字列。
-- target の先が手元にあるとは限らないので、外部キーにはしない。
CREATE TABLE links (
  event_id TEXT NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  type     TEXT NOT NULL CHECK (type IN ('root', 'reply', 'quote', 'mention', 'url', 'hashtag')),
  target   TEXT NOT NULL,
  PRIMARY KEY (event_id, type, target)
) STRICT, WITHOUT ROWID;
CREATE INDEX links_type_target ON links (type, target);

-- 30 分の区間。
-- pending = まだ解析していない、prepared = 入力を組み立てた、committed = 検証を通って確定した、
-- rejected = やり直しても通らなかった(未解析のまま残す。明示のやり直しでだけ pending に戻す)。
CREATE TABLE buckets (
  start_at         INTEGER PRIMARY KEY,
  end_at           INTEGER NOT NULL CHECK (end_at > start_at),
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'prepared', 'committed', 'rejected')),
  contract_version INTEGER,  -- プロンプトとスキーマの版
  receipt_path     TEXT,     -- レシート(JSON ファイル)の場所
  tool_use_flagged INTEGER NOT NULL DEFAULT 0 CHECK (tool_use_flagged IN (0, 1)),  -- 判定役がツールを使おうとして止められた
  updated_at       INTEGER NOT NULL,
  CHECK (status <> 'committed' OR (contract_version IS NOT NULL AND receipt_path IS NOT NULL))
) STRICT;

-- 話題のかたまり。投稿数と人数は、生の投稿を消したあとも残るようにここに持つ。
CREATE TABLE clusters (
  id            INTEGER PRIMARY KEY,
  label         TEXT NOT NULL,
  description   TEXT NOT NULL,
  first_post_at INTEGER NOT NULL,
  last_post_at  INTEGER NOT NULL,
  post_count    INTEGER NOT NULL DEFAULT 0,
  author_count  INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;
CREATE INDEX clusters_last_post_at ON clusters (last_post_at);

-- かたまりの投稿。1 つの投稿は 1 つのかたまりにしか入らない。
CREATE TABLE cluster_posts (
  event_id     TEXT PRIMARY KEY REFERENCES events (id) ON DELETE CASCADE,
  cluster_id   INTEGER NOT NULL REFERENCES clusters (id) ON DELETE CASCADE,
  bucket_start INTEGER NOT NULL REFERENCES buckets (start_at)  -- どの区間の判定で入ったか
) STRICT, WITHOUT ROWID;
CREATE INDEX cluster_posts_cluster_id ON cluster_posts (cluster_id);

-- 興味のある話題の定義。定義を変えたら version を上げた行を足す。
CREATE TABLE topics (
  id          TEXT NOT NULL,
  version     INTEGER NOT NULL CHECK (version >= 1),
  name        TEXT NOT NULL,
  description TEXT NOT NULL,
  include     TEXT NOT NULL CHECK (json_valid(include)),  -- JSON の配列
  exclude     TEXT NOT NULL CHECK (json_valid(exclude)),  -- JSON の配列
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (id, version)
) STRICT, WITHOUT ROWID;

-- 話題 × 投稿。
CREATE TABLE topic_posts (
  topic_id      TEXT NOT NULL,
  event_id      TEXT NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  topic_version INTEGER NOT NULL,                             -- 判定に使った定義の版
  confidence    REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  reason        TEXT NOT NULL,
  bucket_start  INTEGER REFERENCES buckets (start_at),        -- 区間の判定で付いたものだけ入る
  PRIMARY KEY (topic_id, event_id),
  FOREIGN KEY (topic_id, topic_version) REFERENCES topics (id, version)
) STRICT, WITHOUT ROWID;
CREATE INDEX topic_posts_event_id ON topic_posts (event_id);

-- 要約。bucket = 区間の要約、scheduled = 定時の要約(schedule_id は設定の summaries の id)。
CREATE TABLE summaries (
  id           INTEGER PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('bucket', 'scheduled')),
  schedule_id  TEXT NOT NULL DEFAULT '',
  window_start INTEGER NOT NULL,
  window_end   INTEGER NOT NULL CHECK (window_end > window_start),
  body         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  UNIQUE (kind, schedule_id, window_start),
  CHECK ((kind = 'bucket') = (schedule_id = ''))
) STRICT;

-- まとめに載せる人の名前とアイコン(kind 0 から取る)。
CREATE TABLE profiles (
  pubkey           TEXT PRIMARY KEY CHECK (${HEX64("pubkey")}),
  name             TEXT,
  picture          TEXT,
  event_created_at INTEGER NOT NULL,  -- 元にした kind 0 の created_at
  fetched_at       INTEGER NOT NULL
) STRICT;

-- 除外する投稿者。
CREATE TABLE ignore (
  pubkey     TEXT PRIMARY KEY CHECK (${HEX64("pubkey")}),
  reason     TEXT NOT NULL,  -- 値は前処理と削除を作るときに決める
  note       TEXT,
  created_at INTEGER NOT NULL
) STRICT;

-- D1 へ送る待ち行列。同じ行を何度送っても結果が変わらないよう、主キーでの上書きか削除だけを積む。
CREATE TABLE outbox (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  target_table TEXT NOT NULL,                                  -- D1 側のテーブル名
  op           TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
  row_key      TEXT NOT NULL CHECK (json_valid(row_key)),      -- 主キー(JSON)
  payload      TEXT CHECK (payload IS NULL OR json_valid(payload)),  -- 行の中身(JSON)。delete は NULL
  created_at   INTEGER NOT NULL,
  sent_at      INTEGER,                                        -- 送り終えた時刻。未送信は NULL
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT
) STRICT;
CREATE INDEX outbox_unsent ON outbox (id) WHERE sent_at IS NULL;

-- 判定役の呼び出しごとの記録。
CREATE TABLE usage_log (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  called_at         INTEGER NOT NULL,
  bucket_start      INTEGER,           -- 区間の判定なら、その区間
  command           TEXT NOT NULL,     -- 使ったコマンド(JSON の配列)
  model             TEXT,
  attempt           INTEGER NOT NULL,  -- 1 = 初回、2 = やり直し
  input_tokens      INTEGER,
  output_tokens     INTEGER,
  thinking_tokens   INTEGER,
  cache_read_tokens INTEGER,
  duration_ms       INTEGER,
  result            TEXT NOT NULL,     -- 値は判定役の契約を作るときに決める
  detail            TEXT               -- 不採用や失敗の理由
) STRICT;
CREATE INDEX usage_log_called_at ON usage_log (called_at);
`;

/**
 * 版 2: coverage は「欠けている範囲」ではなく「取れている範囲」を持つ。
 * 差分取得では取れた範囲が前回の続きにつながるので、取れている側を持つほうが正確に重ねられる。
 * 欠けている部分は、区間から取れている範囲を引いて求める。
 */
const V2 = `
ALTER TABLE coverage RENAME COLUMN missing_from TO covered_from;
ALTER TABLE coverage RENAME COLUMN missing_until TO covered_until;
`;

/**
 * 版 3: links の種類に repost を足す(kind 6 / 16 がリポストした投稿の ID)。
 * SQLite は CHECK を書き換えられないので、表を作り直して中身を写す。
 */
const V3 = `
CREATE TABLE links_v3 (
  event_id TEXT NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  type     TEXT NOT NULL
           CHECK (type IN ('root', 'reply', 'quote', 'repost', 'mention', 'url', 'hashtag')),
  target   TEXT NOT NULL,
  PRIMARY KEY (event_id, type, target)
) STRICT, WITHOUT ROWID;
INSERT INTO links_v3 (event_id, type, target) SELECT event_id, type, target FROM links;
DROP TABLE links;
ALTER TABLE links_v3 RENAME TO links;
CREATE INDEX links_type_target ON links (type, target);
`;

/**
 * 版 4: どの投稿をどの区間の判定に回したかを持つ。
 * かたまりにも話題にも入らなかった投稿は cluster_posts にも topic_posts にも残らないので、
 * 「まだ判定に回していない投稿」(後から届いた投稿を含む)を見分けるために要る。
 */
const V4 = `
CREATE TABLE bucket_posts (
  event_id     TEXT PRIMARY KEY REFERENCES events (id) ON DELETE CASCADE,
  bucket_start INTEGER NOT NULL REFERENCES buckets (start_at)
) STRICT, WITHOUT ROWID;
CREATE INDEX bucket_posts_bucket_start ON bucket_posts (bucket_start);
`;

/**
 * 版 5: 話題の中のレーン(design.md 14.3 節)。
 * topics.lanes は、その版の定義に含まれるレーン(JSON の配列)。
 * topic_posts.lane は、判定役が選んだレーンの id。レーンのない話題では NULL。
 */
const V5 = `
ALTER TABLE topics ADD COLUMN lanes TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(lanes));
ALTER TABLE topic_posts ADD COLUMN lane TEXT;
`;

/**
 * 版 6: プロフィールに、ボットであることの自己申告(NIP-24 の kind 0 の bot)を持つ。
 * 流れのページで、ボットの投稿を見分けるのと、場内の話題を数えるときに外すのに使う。
 */
const V6 = `
ALTER TABLE profiles ADD COLUMN bot INTEGER NOT NULL DEFAULT 0 CHECK (bot IN (0, 1));
`;

/**
 * 版 7: 削除・追加の依頼(design.md 10 章)。依頼を受けた人が nevent か note で投稿を指して記録する。
 * remove は、どの話題の書き出しにも出さない(topic_id は '')。add は、その話題に当たった投稿として書き出す。
 * 同じ投稿への依頼は、あとのものが勝つ(remove を記録したら add を消し、add を記録したら remove を消す)。
 * deletion_found は、remove のときに作者の削除依頼(kind 5)が見つかったか。
 * 投稿を手元に持っていなくても記録できるよう、events への外部キーは付けない。
 * 手元にだけ持つ(リポジトリは公開なので、載せない投稿の一覧を git に入れない)。
 */
const V7 = `
CREATE TABLE post_requests (
  event_id       TEXT NOT NULL CHECK (${HEX64("event_id")}),
  action         TEXT NOT NULL CHECK (action IN ('remove', 'add')),
  topic_id       TEXT NOT NULL DEFAULT '',
  deletion_found INTEGER NOT NULL DEFAULT 0 CHECK (deletion_found IN (0, 1)),
  note           TEXT,
  requested_at   INTEGER NOT NULL,
  PRIMARY KEY (event_id, action, topic_id),
  CHECK ((action = 'remove') = (topic_id = '')),
  CHECK (action = 'remove' OR deletion_found = 0)
) STRICT, WITHOUT ROWID;
`;

export const MIGRATIONS: readonly string[] = [V1, V2, V3, V4, V5, V6, V7];
