# PostgREST との差分 (未実装 / 部分実装) — TODO

最終更新: 2026-11-30
対象: PostgREST v12 系の機能セットとの比較
凡例: ✅ 実装済み（参考） / ⚠️ 部分実装・挙動が異なる / ❌ 未実装

利用者向けの非互換一覧は `README.md` の
「Limits and PostgREST differences」に集約している。この文書は作業メモ。

現状の検証状況: 6 エンジン（PostgreSQL, CockroachDB, MySQL, MariaDB, MSSQL, Oracle）の
live 統合テストは green。PostgREST 上流の `Feature.Query.QuerySpec` は 430 例中
**54 例が失敗**（pipeline on/off 各 27）。内訳は view embedding 18、不可避なもの
（`Content-Length: 141`）、照合順序・PG バージョン差など。

---

## P0 — 実装前に「壊れている/誤った結果」になるもの

- [x] **✅ `like(anyof)` / `like(allof)` が必ず 400 → 対応済み（2026-11-30）**
  原因は `splitOperator()` (`src/query/parser.ts:1106`) が最初の `.` で分割していたこと。
  `like.anyof.{…}` は `base = like`、オペランドが文字列 `anyof.{…}` として
  リテラルになり **黙って何にも一致しなかった**。`like.anyof|allof` /
  `ilike.anyof|allof`（`not.` 付きも）をリスト演算子として解釈するよう修正。
  併せて空リストは `LIKE ANY('{}')` / `LIKE ALL('{}')` に合わせ、
  `anyof` は `1 = 0`、`allof` は `1 = 1` を発行する
  （以前は述語ごと落として全件一致していた）。
  **なお `(anyof)` / `(allof)` は上流 PostgREST に存在しない**。上流は
  `(any)` / `(all)`（`docs/references/api/tables_views.rst:156,162`）のみ。
  anygrest は両方を受け付ける（`(any)` / `(all)` が互換な綴り）。
  テスト: `test/dialect.test.ts`、`test/api.test.ts`。

- [x] **✅ `Accept: application/vnd.pgrst.object+json` が複数行を拒否しない → 対応済み（2026-11-30）**
  `readResponse()` (`src/app.ts:887`) が `result.rows[0]` の真偽値しか見ておらず、
  2 行以上でも 200 で先頭行を返していた。0 行 → 406、2 行以上 → 406
  （`details: "The result contains N rows"`）、1 行 → 200 に修正。
  併せて 0 行時のメッセージを上流の `"Cannot coerce the result to a single JSON
  object"`（`Error.hs:190,211`）に統一（旧メッセージは上流に存在しない独自文言）。
  書き込み / `/rpc` の経路は変更なし。`?limit=1` で 1 行なら 200。
  テスト: `test/api.test.ts`、`test/supabase-js.test.ts`。

- [x] **⚠️ 埋め込みの `!inner` が無視される** — 対応済み（2026-11-28）
  親行を子の有無で絞り込む (`matchesInner()` in `src/sql/read.ts`)、
  `count` も絞り込み後の件数に補正。テスト: `test/api.test.ts` の
  「filters parent rows with an inner embed」。残: `!<fk>` / `!<col>` ヒントによる
  リレーション曖昧性解決（複数 FK）は P2 の「リレーションの曖昧性解決ヒント」で対応済み。

- [x] **❌ `?select=count()` の集計** — 対応済み（2026-11-28）
  参照実装 (PostgREST v12.2.3) の実挙動に合わせた:
  - 埋め込み `comments(count)` は子テーブルの件数を親ごとに数え、値は常に
    `[{"count": N}]` の 1 行配列。**子が 0 件の親も消えず `count: 0` になる**
    （子フィルタが何にも一致しない場合も同じ）。`!inner` は通常どおり親を絞る。
  - トップレベルの `select=count()` は `400 PGRST123`（PostgREST も同じ）。
  - `comments.body.count()` / `total:comments.count()` は `PGRST123`。
  実装: `embedCounts()` (`src/sql/read.ts`)、`splitAggregates()` (`src/sql/select.ts`)。
  テスト: `test/api.test.ts` の「aggregates an embedded relation」「counts zero for a
  parent without matching children」「accepts `count()` only」「rejects a top-level aggregate」。

- [x] **❌ `Prefer: resolution=merge-duplicates|ignore-duplicates`（upsert）** — 対応済み（2026-11-28）
  `?on_conflict=`（既定は主キー）を衝突対象に、`ON CONFLICT ... DO UPDATE/NOTHING`
  (PostgreSQL / CockroachDB / SQLite)、`ON DUPLICATE KEY UPDATE` / `INSERT IGNORE`
  (MySQL / MariaDB)、`MERGE ... WHEN MATCHED/WHEN NOT MATCHED` (MSSQL / Oracle)
  を発行する (`src/sql/write.ts` の `upsertRows()`)。表現は書き込んだ行を衝突対象で
  引き直して返す（`readKeyValues()`）。
  - Oracle 固有: `USING` に `values (...)` 行が使えないため `select … from dual`、
    ソース別名に `as` を付けない、`ON` 条件は括弧で囲む。
  - `ignore-duplicates` で全行スキップした場合も衝突対象で読み直して返す。
  - 未知の `on_conflict` 列は `42703`、一意制約の無い列はエンジンのエラーを透過。
  - テスト: `test/api.test.ts` の upsert 3 件、live の
    「upserts with Prefer: resolution=merge-duplicates」（6 エンジン）。
  - 未対応: MSSQL の `IDENTITY` 列を衝突対象にした upsert（`IDENTITY_INSERT` 不可）。

- [x] **⚠️ `Prefer: missing=default|null|ignore` が未適用** — 対応済み（2026-11-28）
  `missing=default`（既定）は列を書きないので DB の `DEFAULT` が効く。
  `missing=null` はペイロードに無い列を `NULL` で書く（生成列と既定値を持つ列は除く）。
  `missing=ignore` は複数行 INSERT を全行共通の列集合に揃える (`alignInsertColumns()`
  in `src/query/request.ts`)。
  実装: `withMissing()` / `alignColumns()` (`src/sql/write.ts`)。
  テスト: `test/api.test.ts` の missing 4 件。
  残: `missing=null` を upsert と併用したときの表現（衝突対象列が NULL になり得る）。

- [x] **⚠️ エラーコードの取りこぼし** — 対応済み（2026-11-28）
  `translateDbError()` (`src/errors.ts`) が以下を翻訳する:
  - `42501`（RLS / GRANT 拒否）→ **403** `42501`
  - `21000`（カーディナリティ違反）→ 400
  - `22P02`（不正入力）/ `22001`（長すぎ）/ `22003`（範囲外）→ 400
  - `23514`（CHECK 違反）/ `23P01`（排他制約）→ 400 / 409
  - `23502` / `23503` / `23505` は従来どおり、`details` にドライバの詳細
  - コードの無いドライバメッセージ（SQLite / MySQL / MSSQL の errno）も判定
  テスト: `test/errors.test.ts`（12 件）。

---

## P1 — 公開 API 互換（クライアントが直接使う機能）

- [x] **✅ `POST|GET /rpc/:function`** — 対応済み（`src/sql/rpc.ts`）
  関数キャッシュ、`GET`/`POST`、スカラー / setof / 複数結果集合、
  `Prefer: count=exact` / `return=representation|minimal`、引数の型変換、
  `PGRST202`（関数が無い）/ `PGRST203`（曖昧）に対応。
  `VOLATILE` 関数への GET は `PGRST101`（"Use POST to call a VOLATILE function"）。

- [ ] **⚠️ 複数スキーマ (`Accept-Profile` / `Content-Profile`)**
  `context.schema` は単一スキーマ固定。リクエストごとの切り替えは不可。
  → スキーマごとのキャッシュ + ヘッダでの選択、`db-schemas` 相当。
  （`Accept-Profile` が他スキーマを指すと `406 PGRST106` は実装済み）

- [x] **✅ `Range` / `Range-Unit` ヘッダ** — 対応済み
  `Range: 0-15` を `limit`/`offset` として扱い、`count=exact` と併用時は
  `206 Partial Content` / `416 Range Not Satisfiable`（`Content-Range: */N`）を返す
  （`RangeQuery.hs:106-111`）。総数未知（`count` 未指定）は `200` + `/ *`。

- [ ] **⚠️ `Prefer: count=planned|estimated`**
  `exact` 以外もパースされるが、常に `exact` 相当のカウントクエリを発行している
  (`read.ts` の `if (options.count)`)。`planned` は `EXPLAIN` ベース、
  `estimated` は `pg_class.reltuples` ベースの近似にすべき。

- [ ] **⚠️ `Prefer: return=headers-only` の `Location`**
  `headers-only` は 204 を返すが、PostgREST が返す
  `Location: /projects?id=eq.<pk>`（単一行 INSERT）が無い。

- [ ] **⚠️ `Prefer: handling=strict`**
  `handling=lenient|strict` が未対応。不正な `Prefer` のとき
  `strict` で `PGRST121/122` を返す挙動がない。

- [x] **✅ `Content-Profile` に対する `Accept-Profile` の検証** — 対応済み
  提供スキーマ以外は `406 PGRST106`。

- [x] **✅ `HEAD` の `Content-Range` / 個数** — 対応済み
  GET と同経路で `Content-Range` を返す（総数未知は `/*`）。

- [ ] **⚠️ `OPTIONS` がテーブル非依存の固定応答**
  `allowHeaders()` の静的ヘッダのみ（`Allow: OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE`）。
  PostgREST はテーブル / リクエストごとのメソッド一覧を返す。

---

## P2 — クエリ言語の細部

- [x] **❌ 追加フィルタ演算子** — 対応済み（2026-11-28）
  `like(anyof)` / `like(allof)`（`ilike` 版も）、`match` / `imatch`、`isdistinct`、
  任意演算子の `not.` 前置（`not.eq` / `not.in` / `not.is` / `not.like(anyof)` …）を追加。
  構文解析は `splitOperator()` (`src/query/parser.ts`)、SQL 生成は `applyCondition()`
  (`src/sql/filters.ts`)。`not.` は `NOT (<条件>)` に落とす。
  エンジン差: `match`/`imatch` は PG 系 `~` / `~*`、MySQL/MariaDB は `REGEXP`（大文字小文字
  非区別のみ）。SQLite / MSSQL / Oracle は演算子が無いため 400 で拒否（`2026-11-28`）。
  テスト: `test/api.test.ts` 2 件、`test/dialect.test.ts` 1 件、live（PG）1 件。

- [x] **❌ 全文検索 `fts` / `plfts` / `phfts` / `wfts`** — 対応済み（2026-11-28）
  `col=fts.term` → `to_tsquery(?::text)`、`plfts` → `plainto_tsquery`
  （語の AND）、`phfts` → `phraseto_tsquery`（フレーズ）、`wfts` →
  `websearch_to_tsquery`。検索設定は `fts(english).term`（文字列リテラルで
  埋め込む。引用符無しだと PG が列名と解釈する）。`not.fts` も可。
  PostgreSQL / CockroachDB のみ。他エンジンは `400 PGRST100` で拒否。
  CRDB の制限: `(config)` / `phfts` / `wfts` は未対応（エンジンのエラーを透過）。
  実装: `textSearchVariant()` / `textSearchQuery()` (`src/sql/filters.ts`),
  `splitOperator()` (`src/query/parser.ts`)。
  テスト: `test/dialect.test.ts`、`test/api.test.ts`、live（PG/CRDB）。

- [ ] **❌ 配列・範囲フィルタ `cs` / `cd` / `ov` / `sl` / `sr` / `nxr` / `nxl` / `adj`**
  `cs.{1,2}` (contains) / `cd.{1,2}` (contained by) / `ov.{1,2}` (overlaps)、
  `sl` / `sr` / `nxr` / `nxl` / `adj` (range operators)。
  現状 `tags=cs.{1,2}` はリストではなくスカラーとしてバインドされるため、
  PostgreSQL で `22P02` (malformed array literal) になる — 未実装と明記する。
  PostgreSQL の配列・範囲型が前提。**他エンジンでは忠実な等価物が無い**:
  MySQL/SQLite の `JSON_CONTAINS` 系は順序・重複・空配列の扱いが異なる。

- [x] **⚠️ `not` の扱いが De Morgan 近似** — 対応済み（2026-11-28）
  `negateConnector()` を廃止し、`not=(...)` / `not.and` / `not.or` は
  `whereNot(...)`（SQL の `NOT (...)`）にそのまま落とす。`NULL` を含む条件で
  PostgREST と結果が一致する。テスト: `test/dialect.test.ts`。

- [x] **❌ 型キャスト `col::text`** — 対応済み（2026-11-28）
  `select=id::text` / `alias:id::text` / `id::text=eq.1` に対応。
  解析は `splitCast()`（最初の `::` のみ）、`aliasSeparator()` で `::` を
  alias 区切りと誤認しない。SQL 生成は `castExpression()`（`src/sql/select.ts`）。
  SQLite のみ `CAST(x AS t)` に変換（text/integer/real/numeric/blob 以外は `42704`）。
  `order=id::text` と logic tree 内のキャストは PostgREST 同様 `PGRST100` で拒否。
  テスト: `test/api.test.ts`、`test/dialect.test.ts`、live（PG）1 件。

- [x] **❌ JSON パス演算子 `col->key` / `col->>key`** — 対応済み（2026-11-28）
  `select=id,data->>name` / `alias:data->>name` / `data->>name=eq.x`（`not.` / logic tree
  内も可）に対応。解析は `splitJsonPath()`（`src/query/parser.ts`、1 段だけ）。
  SQL は `jsonExpression()`（`src/sql/select.ts`）。SQLite だけ `json_extract()` に変換。
  挙動は参照実装で確認済み: 射影のキー名は JSON キー（`data->>name` は `name`）、
  存在しないキーは `null`、`->` は JSON のまま、`->>` の NULL は SQL NULL として伝播。
  テスト: `test/api.test.ts` 1 件、live（PG）1 件。

- [x] **❌ リレーションの曖昧性解決ヒント** — 対応済み（2026-11-28）
  `related!hint(...)`（FK 名 / 自テーブルの FK 列 / 相手テーブルの結合列）、
  `related!inner` / `!left` との併用、複数ヒント（`users!a!b`）に対応。
  未知・複数該当のヒントは `400 PGRST200`。ヒント無しで同じ 2 テーブル間に
  関係が 2 本以上あるときは `300 PGRST201`（PostgREST と同じ）。
  実装: `relation.hints` (`src/query/ast.ts` / `src/query/parser.ts`)、
  `SchemaCache.reference()` / `hintedReference()` (`src/db/schema.ts`)、
  `requiredJoinKeys()` / `embedRelation()` (`src/sql/read.ts`)。
  テスト: `test/api.test.ts` の「resolves an ambiguous relation with a !hint」。
  未対応: 複合 FK のヒント、`!many-to-one` / `!one-to-many` の方向指定。

- [ ] **⚠️ 埋め込みの制御パラメータ**
  `comments.order` / `comments.limit` / `comments.offset` / `comments.<col>=`
  は対応済みだが、**埋め込み内の論理条件**
  （`or=(comments.body.eq.x,...)` を埋め込みに適用する
  `to-one` 用の `inner` 系）や、埋め込み先の `count` が未対応。

- [x] **⚠️ 未知の列フィルタが黙って捨てられる** — 対応済み（2026-11-28）
  `prune()`（`src/sql/filters.ts`）が未知の列の条件を落としていたため、
  `?nope=eq.1` が 200 で全件を返していた。PostgREST 同様、エンジンのエラー
  （PG/MySQL/MSSQL/Oracle は `42703`、SQLite は `PGRST102`）を透過する。
  テスト: `test/api.test.ts` の「400s for a filter on an unknown column」。

- [ ] **❌ 集計・スプレッド**
  `select=...,count()`, `select=*,users(*)`（スプレッドは部分対応）、
  `select=col.sum()` 等の集計関数全般。

- [ ] **❌ `db-max-rows` 以外のロール/構成系パラメータの再現**
  `?select` の空文字や未知パラメータの扱い（PostgREST は未知キーを
  「存在しない列」として `42703`）— 現状 `filters.ts` の `prune()` が
  **未知列を黙って捨てる**ため、タイポしたフィルタが無視される。

---

## P3 — スキーマ・メタデータ

- [ ] **⚠️ ビュー経由のリレーション推定**
  ビュー自体は全エンジンで公開している（`viewCatalog()` in
  `src/db/introspect/views.ts`、SQLite は `sqlite_master`）。残る問題は
  **ビューに対する外部キーの推定**で、エンジンのカタログが返す範囲にとどまる。
  上流 QuerySpec の失敗 54 例のうち 18 例がこのクラスタ。

- [ ] **⚠️ 関数（RPC）・ドメイン・enum・composite 型のメタデータ**
  RPC 自体は動作するが、OpenAPI 出力に型情報 (`format`, enum, 複合型) と
  `/rpc` パスが無い。

- [x] **✅ 複合主キー / 複合外部キーの埋め込み** — 動作確認済み（2026-11-30）
  `comments.user_id,task_id → users_tasks.user_id,task_id` の埋め込みが
  正しく組で一致することを確認。`RelationMeta` の単一列前提は解消済み。

- [ ] **⚠️ スキーマごとの公開制御**
  `options.tables` でホワイトリストは可。PostgREST の
  `db-schemas` / `db-extra-search-path` に相当する複数スキーマ構成が無い。

- [ ] **⚠️ カラムコメント / 説明文**
  OpenAPI の `description` は空（カラムコメントを読んでいない）。

---

## P4 — 認証・セキュリティ

- [ ] **❌ JWT JWKS / キーローテーション**
  `secret` か固定 `publicKey` のみ (`src/auth/jwt.ts`)。
  `jwt-secret-is-base64`、JWKS エンドポイント取得・キャッシュが無い。

- [x] **❌ `db-pre-request`（Pre-request 関数）**
  `options.preRequest` を追加。リクエスト／RPC のトランザクション内で、本体の前に
  PostgreSQL/CRDB: `select * from "name"()`、MSSQL: `exec "name"`、Oracle: `begin "NAME"; end;`
  を実行し、例外は `translateDbError` で透過（`42501`→403 など）。MySQL/MariaDB/SQLite は
  bare statement から関数を呼べないためフックをスキップ（README に記載）。
  テスト: 単体 127 件 green、live（PG）に実行＆403 ケースを追加し 116 件 green。

- [ ] **❌ `db-anon-role` 未設定時の扱い / `PGRST302`**
  ロールが解決できない場合の挙動が PostgREST と揃っていない
  （現状は JWT 無効時 `PGRST301` のみ）。

- [ ] **❌ CORS 設定の外部化**
  `Access-Control-Allow-Origin: *` 固定。PostgREST の `server-cors-allowed-origins` 相当が無い。

- [ ] **⚠️ 認証エラーの本文互換**
  Supabase クライアント向けに `WWW-Authenticate` ヘッダが無い。

---

## P5 — 運用・設定・レスポンス

- [ ] **❌ 設定の永続化（設定ファイル / 環境変数）**
  現状は `createAnygrest()` のオプションのみ。`DB_URI`, `PGRST_DB_SCHEMAS`
  などの環境変数読み込みは無い（`README` の `DATABASE_URL` は dev サーバーのみ）。

- [ ] **⚠️ スキーマキャッシュの再読込**
  `anygrest.reload()` は手動のみ。PostgREST の `db-schema-cache-max-entries`
  / `db-channel`(LISTEN/NOTIFY) による自動無効化は無い。

- [ ] **❌ OpenAPI の `RPC` / `parameters` / セキュリティスキーマ**
  `buildOpenApi()` は最小限（paths とスキーマプロパティのみ）。

- [ ] **❌ `X-Forwarded-For` 等のメタデータ**
  `request.headers` は渡しているが、`server-timing` や
  `Content-Profile` 応答ヘッダ、`Vary: Accept-Profile` が無い。

- [ ] **⚠️ 大きな応答のストリーミング**
  全行バッファする `Promise.all` 方式。PostgREST の
  チャンク転送や `Content-Encoding` 圧縮は未対応。

- [ ] **❌ メディア (バイト配列) エンドポイント**
  `Accept: application/octet-stream`、`bytea` 列の
  単一オブジェクト取得 (`/table/col/represented-by-pk`) が無い。

---

## エンジン別の制約（実装ではなく制約。README に明記済み）

- [ ] MySQL / MariaDB: ロール切り替え不可 (`user@host` のため)、
  クレームはコネクション変数。
- [ ] MSSQL: `EXECUTE AS USER` に `IMPERSONATE` 権限が必要。
- [ ] Oracle: 非オーナーログイン必須、`context.schema` 指定、
  コンテキストパッケージ (`anygrest_ctx`) が必要、識別子は大文字化。
- [ ] Redshift: 未検証。`SET SESSION AUTHORIZATION` はスーパーユーザー必須。
- [ ] SQLite: セッション変数が無いため JWT は認証のみ。
- [ ] CockroachDB: `current_role()` 無し、`int8` は文字列。

---

## 既存の「Not implemented」記述

`README.md` の `## Not implemented (yet)` は
`!inner` / `count` aggregate / `rpc` / upsert の 4 点だけを挙げているが、
実際には `!inner` は「パースはするが効かない」状態なので、
このファイルの P0 を先に消化してから README を更新するのがよい。
