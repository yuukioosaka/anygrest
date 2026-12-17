# 実装状況一覧

anygrest が PostgREST v17 のどの機能を実装しているかの一覧です。
**2026-12-12 時点の `main` (`15b4895`) を実測して作成**しています。

## 記号

| 記号 | 意味 |
| :---: | :--- |
| ✅ | 実装済み |
| ⚠️ | 部分的に実装。基本動作はするが端ケースで上流と差がある |
| ❌ | 未実装 |
| ⛔ | 対象外。PostgreSQL 固有機能またはエンジン制約で実装しないと判断 |

「上流」は PostgREST 17 の Haskell spec スイートを指します。**上流自身も環境によって
失敗する**ため、`未実装の失敗数` は「anygrest の失敗数 − 上流の失敗数」で求めた
**真のギャップ**です。

**測定範囲に注意。** この表の §9 は **PostgreSQL 上での測定**です。上流の spec は
PostgreSQL 専用に書かれているため、他エンジンの一致度は §8 の「エンジンをまたいだ
spec 再実行」（エンジン非依存なサブセットを 6 エンジンで再生）で測っています。

---

## 1. 読み取り（GET / HEAD）

| 機能 | 状態 | 備考 |
| :--- | :---: | :--- |
| カラム選択 `?select=id,name` | ✅ | |
| エイリアス `?select=alias:col` | ✅ | |
| 型キャスト `?select=col::text` | ✅ | エンジンごとに `CAST` に展開 |
| JSON パス `?select=data->>name` | ✅ | 複数セグメント可。フィルタ・並び替えにも使用可 |
| フィルタ演算子 `eq neq gt gte lt lte` | ✅ | |
| `like` / `ilike` | ✅ | 非 PG は `LOWER() LIKE LOWER()` にフォールバック |
| `match` / `imatch`（正規表現） | ✅ | PG / MySQL / MariaDB。他エンジンは 400 |
| `in (…)`、クォート付きリスト | ✅ | |
| `is null` / `is true` / `is not null` | ✅ | |
| `isdistinct` | ✅ | |
| `not.` 前置（全演算子） | ✅ | |
| 配列・範囲演算子 `cs cd ov sl sr nxr nxl adj` | ⚠️ | PG / CockroachDB のみ。他エンジンは DB エラー |
| 全文検索 `fts` / `plfts` | ✅ | PG / CockroachDB のみ |
| 全文検索 `phfts` / `wfts` / `fts(config)` | ⚠️ | PG のみ（CockroachDB も不可） |
| 量化子 `(any)` / `(all)` | ✅ | PG / CockroachDB のみ |
| 論理演算子 `and=()` / `or=()` / `not.and` / `not.or` | ✅ | |
| 並び替え `?order=col.desc` | ✅ | |
| `nullsfirst` / `nullslast` | ✅ | |
| 埋め込み先での並び替え `?rel.order=…` | ✅ | |
| ページング `limit` / `offset` | ✅ | |
| `Range` ヘッダ | ✅ | `Range-Unit` 含む |
| `Prefer: count=exact` | ✅ | |
| `Prefer: count=planned` / `estimated` | ✅ | |
| `Content-Range` ヘッダ | ✅ | 206 / 416 含む |
| 単数応答 `vnd.pgrst.object+json` | ✅ | 複数行は `406 PGRST116` |
| 配列応答 `vnd.pgrst.array+json` | ✅ | |
| `nulls=stripped` メディアタイプ引数 | ✅ | 上流と同数の端ケースのみ失敗 |
| `text/csv` 応答 | ✅ | |
| `application/geo+json` 応答 | ✅ | |
| `text/plain`（スカラー / RPC） | ✅ | |
| `application/vnd.pgrst.plan+json` | ⛔ | PG の `EXPLAIN` 前提。`PlanSpec` 対象外 |
| `HEAD` | ✅ | |

## 2. 埋め込み（リレーション）

| 機能 | 状態 | 備考 |
| :--- | :---: | :--- |
| 親→子（one-to-many） | ✅ | |
| 子→親（many-to-one） | ✅ | |
| 1対1（one-to-one） | ✅ | |
| 多対多（M2M、junction テーブル経由） | ✅ | |
| `!inner`（内部結合） | ✅ | 2 階層下の `!inner` も祖先の行を絞り込む（`EmbedInnerJoinSpec` 0 件） |
| `!left`（既定） | ✅ | |
| 埋め込みヒント `!fk_name` / `!column` | ✅ | view 経由・自己参照・複合キーを含め一致（`EmbedDisambiguationSpec` 0 件） |
| 多段ネスト埋め込み | ✅ | |
| spread `...rel(cols)` | ✅ | M2M・入れ子 spread・順序を含め一致（`SpreadQueriesSpec` 0 件） |
| 空の spread | ✅ | 関連行が無いとき空配列を返す（`SpreadQueriesSpec`） |
| 計算リレーション（computed relationship） | ⚠️ | 通常 embed 内・`/rpc` 経由で差 |
| ビュー越しの外部キー推論 | ⚠️ | PG のみ。`allViewsKeyDependencies` をそのまま移植（PG 側で `pg_node_tree`→JSON、TS はパースしない）。非公開スキーマ上の基底テーブルは未対応 |
| RPC 結果からの埋め込み | ✅ | 結果を通常の read プランで計画する（`RpcSpec` の該当群は解消） |

## 3. 書き込み

| 機能 | 状態 | 備考 |
| :--- | :---: | :--- |
| `POST` 単一行 / 配列 | ✅ | |
| `PATCH` + フィルタ | ✅ | |
| `PUT`（主キーによる upsert） | ✅ | 主キーのみのフィルタを検証 |
| `DELETE` + フィルタ | ✅ | |
| `Prefer: return=minimal` | ✅ | |
| `Prefer: return=headers-only` | ✅ | |
| `Prefer: return=representation` | ✅ | `?select=` も反映 |
| `Prefer: resolution=merge-duplicates` | ✅ | |
| `Prefer: resolution=ignore-duplicates` | ✅ | |
| `?on_conflict=`（競合対象） | ✅ | 列の存在を検証 |
| `Prefer: handling=strict` / `lenient` | ✅ | |
| `Prefer: missing=default` / `nulls` | ✅ | |
| `Prefer: max-affected=` | ✅ | |
| `Location` ヘッダ（201） | ✅ | 主キーを URL エンコード |
| 自動更新可能ビューへの書き込み | ✅ | |
| ビューへの `PUT`（主キーなし） | ✅ | ペイロードの列で指定 |
| CSV ボディ入力 | ✅ | 先頭行が列名 |
| `form-urlencoded` ボディ入力 | ✅ | |
| 権限による拒否（RLS / GRANT） | ⚠️ | 基本は DB に委譲。制限付きロールで差（`QueryLimitedSpec`） |

## 4. RPC（`/rpc/:name`）

| 機能 | 状態 | 備考 |
| :--- | :---: | :--- |
| 名前付き引数 | ✅ | `"name" := ?` と常にクォート |
| 位置引数（非 PG） | ✅ | カタログ宣言順 |
| 単一無名引数（json/jsonb フォールバック） | ✅ | |
| `Prefer: params=single-object` | ✅ | |
| オーバーロード解決 | ⚠️ | 基本形は動作。既定値付き引数で差 |
| `PGRST203`（曖昧な呼び出し） | ✅ | 候補順も PostgreSQL と一致 |
| スカラー返却 | ✅ | |
| 複合型返却 | ✅ | |
| `SETOF` 返却 | ✅ | |
| `RETURNS record` | ✅ | `to_jsonb` で展開 |
| `RETURNS SETOF record` | ✅ | |
| 複合型のドメイン返却 | ✅ | |
| `void` 返却（204） | ✅ | |
| テーブル関数への `select` / フィルタ / `order` | ✅ | 結果を通常の read プランで計画 |
| `Range` / `count=` を RPC に適用 | ✅ | |
| 単一行 `TABLE` 返却のオブジェクト化 | ❌ | `procs with TABLE return` 2 例 |
| GUC `response.headers` / `response.status` | ⚠️ | 基本形は動作。`GUC headers on function calls` 20 例（重複ヘッダ・不正 JSON・`Location` 上書き）で差 |
| `RAISE sqlstate 'PGRST'` のメッセージ・詳細 | ❌ | `get message and details from raise sqlstate` 12 例。キー順が上流と違う |
| 更新系 proc を `GET` で拒否 | ❌ | `only for GET rpc` 2 例 |
| `?columns=` 外の JSON キー無視 | ❌ | `only for POST rpc` 2 例 |
| 大文字識別子 | ❌ | `works when having uppercase identifiers` 2 例 |
| `bit` / `char` 引数の正規化 | ❌ | `a proc with bit and char parameters` 4 例 |
| 単一無名引数のフォールバック（`bytea` / 直接 json / 不正 Content-Type） | ⚠️ | 5 件。基本形は動作 |

## 5. スキーマ・メタデータ

| 機能 | 状態 | 備考 |
| :--- | :---: | :--- |
| OpenAPI ドキュメント（`/`） | ✅ | Swagger 2.0 形式 |
| 複数スキーマ（`schemas: [...]`） | ✅ | `Accept-Profile` / `Content-Profile` |
| ビュー | ✅ | 種類・書き込み可否をイントロスペクト |
| マテリアライズドビュー | ✅ | |
| テーブル関数 | ✅ | |
| 計算カラム | ✅ | PG は行型引数 `fn(table)`。行型を持たない MySQL / MariaDB / MSSQL / Oracle は `<table>__<column>(pk)` 規約で呼ぶ（下記「非 PostgreSQL の計算カラム」参照） |
| 計算カラム（`/rpc` 結果） | ⚠️ | テーブルに対する computed column は全エンジン対応。RPC の行型に付く computed column は非 PG の set-returning 関数次第（`search` 相当が未移植） |
| ドメイン型 | ✅ | |
| カラムコメントの公開（OpenAPI） | ❌ | 説明・`format`・`enum` を出力しない |
| RPC の OpenAPI 出力 | ❌ | 関数自体は動作するがドキュメントに出ない |
| スキーマキャッシュの再読込 | ❌ | 起動時 1 回。`NOTIFY pgrst` 相当なし |
| `db-extra-search-path` | ✅ | |

### 非 PostgreSQL の計算カラム

PostgreSQL の計算カラムは「テーブルの行型を1引数に取る関数」を `fn("table")` として呼ぶ
（PostgREST の `pg_proc`/`pg_type` 照合）。MySQL / MariaDB / SQL Server / Oracle には行型引数が
ないため、**関数名の規約**でテーブルと列を対応付ける。

- **宣言方法**: スキーマ修飾なしの単純な `<関数名>__<列名>`（区切りは `__`）で、引数は1つ（その
  テーブルの単一カラム主キー）、戻り値はスカラー。例: `items__always_true(id bigint) -> tinyint(1)`
  は `items` の計算カラム `always_true`。
- **登録**: スキーマキャッシュの読み込み時に、`<table>__<column>` に一致し、`<table>` が
  そのスキーマに存在する関数を、そのテーブルの計算カラム `<column>` として登録する
  （`src/db/schema.ts` `scalarComputedColumns` / `readScalarComputedColumns`）。
- **呼び出し**: `select=id,always_true` は `items__always_true(items.id)`、
  `?always_true=eq.true` は `items__always_true(items.id) = 1`、`?order=anti_id.desc` も同様に
  関数呼び出しに展開される（`src/sql/select.ts` `computedExpression`）。SQL Server のスカラー
  関数はスキーマ修飾必須のため `dbo.items__always_true(...)` と修飾して呼ぶ。
- **ネーミングの制約**: MySQL / SQL Server は関数のオーバーロードができないため、同名の計算
  カラムを複数テーブルに持つ場合はテーブルごとに別名関数 `t__col` になる（PostgreSQL の
  `computed_overload(test.items)` / `computed_overload(test.items2)` は `items__computed_overload`
  と `items2__computed_overload` になる）。
- **引数**: 渡せるのは主キー1カラムのみ。行の他の列を参照する本文（`$1.other`）は非 PG では
  変換されない（フィクスチャ変換でも PG の `create function` を移植できるのは `$1.id` と
  リテラルだけの `language sql` 本文）。
- **フィクスチャ**: `test/integration/upstream-fixtures.ts` が `test` スキーマの計算カラム関数を
  各エンジンの構文で再出力する（MySQL: `DETERMINISTIC NO SQL`、MSSQL: `bit` と `CASE`、
  Oracle 23: `BOOLEAN`）。`public.always_false` のように公開スキーマ外の関数は再出力しない
  （400 を返す仕様は維持）。
- **未対応**: set-returning な RPC（例: `search(id) returns setof items`）の戻り行に付く計算
  カラム（`/rpc/search?id=1&select=id,always_true`）は非 PG に移植可能な set-returning 関数が
  ないため未対応（MySQL に結果集合を返す関数なし、MSSQL は TVF、Oracle は pipelined + collection
  型が必要）。
- **boolean 比較**: 真偽値型のないエンジンでは `eq.true` / `eq.false` を数値カラム
  （`tinyint(1)` / `bit` / `number(1)`）に対して 1 / 0 でバインドする。

### スコープ外（意図的に対応しない）

| 項目 | 理由 |
| :--- | :--- |
| ビュー定義 SQL のパース（`pg_get_viewdef` / `information_schema.views.view_definition` / `sqlite_master.sql` / `sys.sql_modules.definition`） | エンジンごとに構文が異なり、`WITH` / `UNION` / `LATERAL` / 方言クォートを正しく扱うには SQL パーサが必要になる。ビューの関係は PostgreSQL 自身に解析させる（`allViewsKeyDependencies`: `pg_node_tree` を SQL の `replace()` で JSON 化し、`ev_action` の `targetList` を読む）。anygrest 側はその JSON を読むだけで、SQL テキストは一切パースしない |

## 6. 認証・トランザクション

| 機能 | 状態 | 備考 |
| :--- | :---: | :--- |
| JWT 検証（HS256 / RS256 / JWK / JWKSet） | ✅ | |
| クレームからのロール切替 | ✅ | |
| 匿名ロール | ✅ | |
| RLS パススルー | ✅ | PG は `SET LOCAL role` + `request.jwt.claims` |
| `jwt-aud` 照合 | ✅ | |
| `jwt-secret-is-base64` | ❌ | base64 のまま HMAC キーとして使う |
| キーセットの動的更新 | ❌ | 構築時に 1 回だけ読む |
| リクエスト単位トランザクション | ✅ | |
| `Prefer: tx=commit` / `rollback` | ✅ | |
| `db-tx-end` / `db-tx-allow-override` | ✅ | |
| `db-prepared-statements` | ❌ | プリペアド制御なし |
| `db-hoisted-tx-settings` | ❌ | |
| `app-settings` | ❌ | |
| `db-pipeline-mode`（BEGIN..COMMIT のパイプライン化） | ❌ | 逐次実行のみ |

## 7. エラー・その他

| 機能 | 状態 | 備考 |
| :--- | :---: | :--- |
| エラー本体 `{code, details, hint, message}` | ✅ | |
| `PGRST` エラーコード | ✅ | 000/001, 100–108, 111/112, 114–117, 122–126, 200–205, 300–303, 500, 999 |
| PostgreSQL SQLSTATE の透過 | ✅ | 23505 / 23503 / 23502 / 22P02 など |
| `OPTIONS` / `Allow` ヘッダ | ⚠️ | 権限に応じた絞り込みが上流と差（`OptionsSpec` 2 件） |
| CORS プリフライト | ✅ | |
| `Vary: Accept, Prefer, Range` | ✅ | |
| `X-Forwarded-*` | ✅ | |
| ルート spec（`db-root-spec`） | ✅ | |
| サーバタイミング（`Server-Timing`） | ✅ | |
| プリリクエスト（`db-pre-request`） | ✅ | |
| 観測用トレースヘッダ | ✅ | |
| リクエストログ（構造化 / Apache 形式） | ✅ | `log.ts`。`AccessLogRecord` |
| ログレベル制御・logger 注入 | ❌ | `debug` フラグのみ |
| メトリクス出力（`/metrics`） | ❌ | |
| ヘルスチェックエンドポイント | ❌ | |
| 大きな応答のストリーミング | ❌ | 全件メモリ展開 |

## 8. エンジン別の対応

詳細は [Database compatibility](compatibility.md)（自動生成）を参照してください。
クエリ言語のエンジン差の要点は次のとおりです。

| 機能 | PG | CockroachDB | MySQL | MariaDB | MSSQL | Oracle | SQLite |
| :--- | :--: | :--: | :--: | :--: | :--: | :--: | :--: |
| 配列・範囲演算子（`cs`/`cd`/`ov`/`sl`/`sr`/`adj`） | ✅ | ✅ | ⛔ | ⛔ | ⛔ | ⛔ | ⛔ |
| 全文検索（`fts`/`plfts`） | ✅ | ✅ | ⛔ | ⛔ | ⛔ | ⛔ | ⛔ |
| `phfts` / `wfts` | ✅ | ⛔ | ⛔ | ⛔ | ⛔ | ⛔ | ⛔ |
| 量化子 `(any)` / `(all)` | ✅ | ✅ | ⛔ | ⛔ | ⛔ | ⛔ | ⛔ |
| 正規表現 `match` / `imatch` | ✅ | ✅ | ✅ | ✅ | ⛔ | ⛔ | ⛔ |
| クレームのトランザクション内保持 | ✅ | ✅ | ⚠️ | ⚠️ | ⚠️ | ⚠️ | ⛔ |
| `SETOF` 返却関数 | ✅ | ✅ | ⛔ | ⛔ | ✅ | ✅ | ⛔ |

⚠️ のエンジンはセッション変数に保存し、コミット前にクリアします。PostgreSQL の
`set_config(…, is_local := true)` 相当が無いための制約です。
### 8.1 エンジンをまたいだ spec 再実行

上の表は「そのエンジンで機能が動くか」を示します。それとは別に、**応答が PostgREST と
一致するか**をエンジンごとに測る必要があります。上流 spec は PostgreSQL 専用なので、
**期待値が PostgreSQL の型システムやカタログに依存しないケース**（46 件）を選び、
全エンジンで再生します（`npm run spec:cross`）。
6 エンジンを起動して回すため時間がかかり、CI では実行しません（手動で実行し、
結果をこの表と `docs/compatibility.md` に反映します）。

| エンジン | 一致 | 不一致 | 対象外 |
| :--- | ---: | ---: | ---: |
| PostgreSQL | 46 | 0 | 0 |
| CockroachDB | 46 | 0 | 0 |
| MySQL | 45 | 0 | 1 |
| MariaDB | 45 | 0 | 1 |
| MSSQL | 46 | 0 | 0 |
| Oracle | 46 | 0 | 0 |

対象外の 1 件は MySQL / MariaDB に結果セットを返すルーチンが無いためです（RPC の
ケース）。再生対象は `NullsStripSpec`・`RawOutputTypesSpec`・`CorsSpec`・`ErrorSpec`・
`QuerySpec`/`RangeSpec`・`AggregateFunctionsSpec`・`SingularSpec` に加え、書き込み系の
`InsertSpec`・`UpdateSpec`・`DeleteSpec`（CRUD）と `RpcSpec` です。いずれも**エンジンが変わっても期待値が変わらない**ものです。
**不一致 0 は「6 エンジンすべてで PostgREST と同じ応答」を意味します。**
`avg()` は意図的に外しています: PostgreSQL は固定スケールの `numeric` を返し
（`1100.0000000000000000`）、他エンジンでは再現できないためです。

書き込み系のケースは、上流と同じく `db-tx-rollback-all` でリクエストごとに巻き戻すため、ケース同士は干渉しません。

この 46 件は §9 の 4395 件のごく一部です。§9 の全ケースを他エンジンで回すことは
できません（フィクスチャが PostgreSQL の型・カタログ・`setof` に依存するため）。
したがって「他エンジンでも上流と同等」と言えるのは、この 46 件の範囲に限られます。

## 9. 上流 spec の適合状況

**2026-12-13 実測。** 「anygrest の失敗数」ではなく、**上流 PostgREST 自身の失敗を
差し引いた真のギャップ**で示します。anygrest は 4395、上流は 4397 で、同じ DB・
同じフィクスチャに対して測定しています（測定条件は 9.6）。

> **この節の数値は PostgreSQL 上での測定です。** 上流 spec は PostgreSQL 専用に書かれて
> おり、他エンジンでは再生できません。他エンジンについては §8.1 の 19 件で
> 「応答が上流と一致するか」を測っています。

### 9.1 完全一致（anygrest も上流も 0 件）

| Spec | 例数 |
| :--- | ---: |
| `EmbedDisambiguationSpec` | 86 |
| `EmbedInnerJoinSpec` | 40 |
| `RelatedQueriesSpec` | 34 |
| `SpreadQueriesSpec` | 86 |
| `UpsertSpec` | 90 |
| `DeleteSpec` | 28 |
| `QueryLimitedSpec` | 24 |
| `RawOutputTypesSpec` | 8 |

`QueryLimitedSpec` は `MAX_ROWS=2` のサーバー（4398）で測った値です。既定の
サーバーで測ると意味がありません（9.6 参照）。

### 9.2 上流を下回っている spec

anygrest のほうが失敗が少ないものです。真のギャップはマイナスになります。

| Spec | anygrest | 上流 | 差 |
| :--- | ---: | ---: | ---: |
| `NullsStripSpec` | **2** | 9 | **−7** |
| `AggregateFunctionsSpec` | **26** | 70 | **−44** |
| `UpdateSpec` | 4 | 27 | **−23** |
| `AndOrParamsSpec` | 2 | 15 | **−13** |
| `SingularSpec` | 2 | 8 | **−6** |
| `ComputedRelsSpec` | 2 | 6 | **−4** |
| `RpcSpec` | 2 | 5 | **−3** |
| `JsonOperatorSpec` | 2 | 5 | **−3** |

`NullsStripSpec` は**ケース名の差が 0** です。上流側だけが落ちた 7 件は
`nulls=stripped` を付けた `Accept` を上流の実行環境が扱えていないもので、
anygrest 側の未実装ではありません。

上流の失敗は、pipeline モード 2 種ぶんと環境依存のものを含みます。anygrest が
上流より少ないのは**上流の弱点を踏んでいない**という意味で、anygrest 側の
未実装が無いことの証明ではありません。必ず 9.4 のケース名比較も見てください。

### 9.3 上流と同数、またはわずかに上回る spec

| Spec | anygrest | 上流 | ギャップ | 内容 |
| :--- | ---: | ---: | ---: | :--- |
| `QuerySpec` | 4 | 10 | **2** | 9.5 の 2 ケース × 2 モード |
| `InsertSpec` | 2 | 43 | **2** | `table with limited privileges` |
| `RangeSpec` | 2 | 0 | **2** | `GET /rpc/getitemrange` の部分取得 |
| `CustomMediaSpec` | 8 | 6 | **2** | `using select query parameter / with embedding` |

### 9.4 未実装の失敗（真のギャップ）

anygrest にだけ落ちるケースの数です（`comm -23`）。**対応が必要な件数**です。

| # | Spec | anygrest | 上流 | **ギャップ** | 落ちているケース |
| :-- | :--- | ---: | ---: | ---: | :--- |
| 1 | `InsertSpec` | 2 | 43 | **2** | `table with limited privileges / can insert in a table with no select and return=minimal` |
| 2 | `RangeSpec` | 2 | 0 | **2** | `GET /rpc/getitemrange / with range headers / of acceptable range` |
| 3 | `ComputedRelsSpec` | 2 | 6 | **2** | `can be defined using overloaded functions / rpc` |
| 4 | `CustomMediaSpec` | 8 | 6 | **2** | `using select query parameter / with embedding`。他の 6 件（HTML/XML の raw 出力・`text/csv with BOM`）は**上流でも落ちる**のでギャップではない |
| 5 | `QuerySpec` | 4 | 10 | **2** | 9.5 の 2 ケース（対応不要） |
| 6 | `SingularSpec` | 2 | 8 | **2** | `returns a single object for json proc` |
| 7 | `PlanSpec` | 84 | 6 | **78** | `vnd.pgrst.plan`（⛔ 対象外） |
| | **合計** | | | **90** | `PlanSpec` を除くと **12**、うち 2 件は対応不要 |

**合計は 1 ケース 1 行で数え、pipeline モード 2 種を 1 件に畳んでいます。**
したがって各 spec の生の失敗数は原則「ギャップ × 2」です。`PlanSpec` の 84 件は
`vnd.pgrst.plan` を実装していないためです（§1 の ⛔）。

`InsertSpec`・`RangeSpec`・`ComputedRelsSpec`・`SingularSpec`・
`CustomMediaSpec` の各 2 件が、次に着手する候補です。いずれも
anygrest にだけ落ちるケースで、上流は同じケースを通しています。

### 9.4.1 `RpcSpec` の経緯

`RpcSpec` は 14 → 6 → 4 → **2 件**になり、残る 2 件はパイプライン 2 モードぶんの
`temp_file_limit` だけです。これは**上流でも落ちる**ケース（PostgreSQL 16.4 が
`temp_file_limit` を引用符で括らない）なので、ケース名で突き合わせた
**真のギャップは 0** です。内訳は 4 段階の修正でした。

**1. 引用符付き引数名**: `"fullName"` のような引数を JSON ボディで渡すと空文字に
なっていました。原因は 3 箇所で名前を小文字に畳んでいたことです — `json_to_record`
の列名、呼び出し側の引数参照、そして結果 JSON のキー（`caseInsensitiveKeys` は
再帰するため、関数が返した `{"fullName": …}` まで畳んでいた）。

**2. ヒントの類似度**: `Perhaps you meant …` の候補選択が独自の
最長共通部分文字列比で、`Data.FuzzySet` の**bigram/trigram コサイン類似度 +
Levenshtein** ではありませんでした。あわせて `noRpcError` が渡された候補集合を
無視して名前で引き直していた点、および `SchemaCache.hs` の `callable` 判定を
欠いていた点も直しています。

**3. `varied_arguments`（可変長引数）**: 2 つの独立した原因がありました。
ひとつは引数の型検証で、`format_type()` が `pg_catalog` 外の型を
`test.enum_menagerie_type` のようにスキーマ修飾で返すため、素の型名だけを
許す許可リストが enum・domain・composite の引数をすべて弾いていたこと。
`QUALIFIED_TYPE`（ドット区切り・引用符付きの名前部分）を受理するようにしました。
もうひとつは位置指定呼び出しで、配列引数にだけ `?::text[]` とキャストを付けて
いたことです。上流は全引数を `unknown` リテラルとして束縛し
（`QueryBuilder.hs:231-237`）、型は関数自身のシグネチャが決めます。

`stripStatement` も直しています。文の接頭辞を判定する正規表現が
単語の**どこかに** `select`/`set` 等を含むかを見ていたため、理由文の途中に
その語があると理由が末尾だけに切り詰められていました。**行頭**の命令語だけを
見るようにしています。

**4. `Single (Composite …)` の `::text` キャスト**: `single_article` のような
複合型を返す関数を `GET` で呼ぶと、結果が `(2,…)::text as "t"` の **1 列**に
畳まれていました。上流の `funcTableName`（`Catalog/Routine.hs:135-139`）は
`SetOf (Composite …)` と `Single (Composite …)` の**両方**でテーブル名を返すので、
単一複合型もそのテーブルの行として読むのが正解です。`buildCall` の `::text` 分岐に
`!rowValued(fn)` を足し、真のスカラーだけがその分岐を通るようにしました。
あわせて、ルーティンの引数（`?id=2` の `id`）が結果の列フィルタとして
読み取り計画に混入していたのを止めています（`rpcReadSearch`）。

### 9.5 対応不要と判断した失敗

`test/postgrest-spec/KNOWN-NON-ISSUES.md` に詳細を記録しています。
**回帰として数えないでください。**

| ケース | 理由 |
| :--- | :--- |
| `QuerySpec` — `requesting parents and children` | `Content-Length` 断言のみの差。本文は期待リテラルと一致 |
| `QuerySpec` — `ilike` on data reps column | PostgreSQL 16 と 19 以降の文言差。エンジンの出力をそのまま通すのが上流 |
| `QuerySpec` — `Foreign table` | フィクスチャの CSV がコンテナ内 `/tmp` にあり、WSL 再起動で消える（環境修復で解消） |

`QuerySpec` の残り 4 件は、上記 2 ケース × pipeline モード 2 種です。

### 9.6 測定条件（重要）

**書き込み系 spec はロールバックが必須です。** anygrest 側は
`PGRST_DB_TX_ROLLBACK_ALL=true`、上流は設定ファイルの `db-tx-end = "rollback"`
で有効にします。無いと各リクエストの書き込みがコミットされ、後続の例が
「行が既にある」前提で落ちます。この 1 つの設定漏れで出ていた偽の失敗は

| Spec | 設定なし | 設定あり |
| :--- | ---: | ---: |
| `UpsertSpec` | 31 | **0** |
| `InsertSpec` | 46 | **4** |
| `UpdateSpec` | 28 | **4** |
| `DeleteSpec` | 11 | **0** |
| `SingularSpec` | 14 | **2** |

で、合計 **100 件超**でした。

また `test/spec/Main.hs` は spec エントリごとに異なる `AppConfig` を持ちます。
`baseCfg` 以外で動くのは 2 エントリです。

| エントリ | 差分 | 必要なサーバー |
| :--- | :--- | :--- |
| `Feature.Query.QuerySpec.specLegacyTargetNames` | `configUrlUseLegacyTargetNames = False` | `PGRST_URL_USE_LEGACY_TARGET_NAMES=false`（4396） |
| `Feature.Query.QueryLimitedSpec` | `configDbMaxRows = Just 2` | `MAX_ROWS=2`（4398） |

**`QueryLimitedSpec` を既定のサーバーで測ってはいけません。** `db-max-rows` が
無いと上限が働かず、上流は 0 件・anygrest は 18 件という無意味な差が出ます。

**フィクスチャを入れたら必ず `VACUUM ANALYZE` を流してください。** 上流は
フィクスチャ投入の 2 手目として実行しています（`nix/tools/withTools.nix:154-155`）。
無いと全テーブルの `reltuples` が `-1` のままになり、`count=planned` が読む
実行計画の行数見積り（`MainTx.hs:270`）がまったくのでたらめになります。
`RangeSpec` の `count=planned` 4 例が、**実装は正しいのに**落ちます。
`C:\repo\reload.sh` が投入と `VACUUM ANALYZE` をまとめて行います。

**書き込み系 spec を回したあとは、次の spec の前に `reload.sh` を流し直して
ください。** `PGRST_DB_TX_ROLLBACK_ALL=true` はリクエストを巻き戻しますが、spec
側の「行を戻す」ヘルパも同じく巻き戻るため、フィクスチャは**最初の状態から
ずれていきます**。これを踏むと、実装は正しいのに数百件が落ちます。

| 症状 | 実際 |
| :--- | :--- |
| `QuerySpec` が 66 件失敗、`matches with equality using not operator` など `Filtering response` が軒並み落ちる | **フィクスチャの劣化**。`reload.sh` の直後は 4 件 |
| `not.eq.5` が 9 行しか返さず、期待は 14 行 | 同上。直接叩くと正しい行が返る |

spec を 1 本回すごとに `reload.sh` を挟むのが確実です。

**既定のサーバーに `db-max-rows` を設定しないでください。** `baseCfg` は
`configDbMaxRows = Nothing`（`SpecHelper.hs:161`）です。`count=estimated` は
「数えた行数が `db-max-rows` を超えたら推定値を採る」判定を `Maybe` どうしで
行い（`MainTx.hs:270`）、`Ord (Maybe a)` では `Just n > Nothing` が**常に真**に
なります。上限の無いサーバーでも `max 実数 推定` を返すのが正しい挙動です。
`RelatedQueriesSpec` の "works with count=estimated" はこれを突いており、4 行
しか返らないのに総数は 5（プランナの見積り）になります。

## 10. 測定方法

```bash
# 1. フィクスチャ投入（書き込み系の前に必須）
SPEC_PG_CONTAINER=<container> pwsh -NoProfile -File ./test/postgrest-spec/load-fixtures.ps1

# 2. サーバーを 3 台起動する（baseCfg 以外で動くエントリが 2 つあるため）
#    4395: 既定設定 + PGRST_DB_TX_ROLLBACK_ALL=true
#    4396: 上記 + PGRST_URL_USE_LEGACY_TARGET_NAMES=false
#    4398: 上記 + MAX_ROWS=2
#    上流を測る場合は db-tx-end="rollback" を設定ファイルに書く

# 3. 測定
bash /mnt/c/repo/measure.sh <label>
```

**注意点**:

| 項目 | 内容 |
| :--- | :--- |
| `PGRST_DB_TX_ROLLBACK_ALL=true` は必須 | 無いと書き込みが残り、100 件超の偽失敗が出る（9.6） |
| `PGRST_URL_USE_LEGACY_TARGET_NAMES=false` の 2 台目が要る | `specLegacyTargetNames` は別 AppConfig（9.6） |
| `MAX_ROWS=2` の 3 台目が要る | `QueryLimitedSpec` は `configDbMaxRows = Just 2`。無いと上流 0 件／anygrest 18 件になる |
| spec バイナリの cwd | `cd /mnt/c/repo/postgrest` から実行しないと fixtures が読めない |
| 書き込み系の前はフィクスチャ再投入 | 汚れた fixtures は偽失敗を生む |
| 各例は 2 回実行される | pipeline モード off/on で件数が倍になる |
| サーバーは編集ごとに再起動 | `tsx` は起動時にソースを読む。古いままだと古いコードを測る |
| 失敗は**件数ではなくケース名の集合**で比較 | `comm -13`（新規）/ `comm -23`（解消）。件数は偽の安定を示す |
| `PGRST_TEST_REMOTE` を忘れると全件落ちる | 上流を測るとき必須。無いと spec がローカル DB を見に行き、FatalError で全件失敗する |
| 既知の対応不要ケースは除外して読む | `test/postgrest-spec/KNOWN-NON-ISSUES.md` |

作業メモと経緯は [`todo.md`](../todo.md) を参照してください。
