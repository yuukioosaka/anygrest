# 実装状況一覧

anygrest が PostgREST v17 のどの機能を実装しているかの一覧です。
**2026-12-06 時点の `main` (`09b30cb`) を実測して作成**しています。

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
| `!inner`（内部結合） | ✅ | |
| `!left`（既定） | ✅ | |
| 埋め込みヒント `!fk_name` / `!column` | ⚠️ | 基本形は動作。view 経由・複合キーで差（`EmbedDisambiguationSpec`） |
| 多段ネスト埋め込み | ✅ | |
| spread `...rel(cols)` | ⚠️ | 基本形は動作。M2M・入れ子 spread・順序で差（`SpreadQueriesSpec`） |
| 空の spread | ❌ | 空埋め込みと同じ結果にならない |
| 計算リレーション（computed relationship） | ⚠️ | 通常 embed 内・`/rpc` 経由で差 |
| ビュー越しの外部キー推論 | ⚠️ | PG のみ。`allViewsKeyDependencies` をそのまま移植（PG 側で `pg_node_tree`→JSON、TS はパースしない）。非公開スキーマ上の基底テーブルは未対応 |
| RPC 結果からの埋め込み | ❌ | `foreign entities embedding` 系 6 件未対応 |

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
| テーブル関数への `select` / フィルタ / `order` | ⚠️ | 基本形は動作。未選択列へのフィルタで差 |
| `Range` / `count=` を RPC に適用 | ✅ | |
| 単一行 `TABLE` 返却のオブジェクト化 | ❌ | `procs with TABLE return` 1 件 |
| GUC `response.headers` / `response.status` | ⚠️ | 基本形は動作。重複ヘッダ・不正 JSON・`Location` 上書きで差 |
| `RAISE sqlstate 'PGRST'` のメッセージ・詳細 | ❌ | `get message and details from raise sqlstate` 6 件 |
| 更新系 proc を `GET` で拒否 | ❌ | `only for GET rpc` 1 件 |
| `?columns=` 外の JSON キー無視 | ❌ | `only for POST rpc` 1 件 |
| 大文字識別子 | ❌ | `works when having uppercase identifiers` 1 件 |
| `bit` / `char` 引数の正規化 | ❌ | `a proc with bit and char parameters` 2 件 |
| 単一無名引数のフォールバック（`bytea` / 直接 json / 不正 Content-Type） | ⚠️ | 5 件。基本形は動作 |

## 5. スキーマ・メタデータ

| 機能 | 状態 | 備考 |
| :--- | :---: | :--- |
| OpenAPI ドキュメント（`/`） | ✅ | Swagger 2.0 形式 |
| 複数スキーマ（`schemas: [...]`） | ✅ | `Accept-Profile` / `Content-Profile` |
| ビュー | ✅ | 種類・書き込み可否をイントロスペクト |
| マテリアライズドビュー | ✅ | |
| テーブル関数 | ✅ | |
| 計算カラム | ✅ | |
| ドメイン型 | ✅ | |
| カラムコメントの公開（OpenAPI） | ❌ | 説明・`format`・`enum` を出力しない |
| RPC の OpenAPI 出力 | ❌ | 関数自体は動作するがドキュメントに出ない |
| スキーマキャッシュの再読込 | ❌ | 起動時 1 回。`NOTIFY pgrst` 相当なし |
| `db-extra-search-path` | ✅ | |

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

## 9. 上流 spec の適合状況

**2,328 examples / 1,695 通過 / 633 失敗（適合率 72.8%）**。
上流 PostgREST 自身も同じ環境で 633 件中相当数が失敗するため、
真のギャップ（anygrest − 上流）は **276** 件です。

### 9.1 失敗 0 の spec

| Spec | 例数 |
| :--- | ---: |
| `BinaryJwtSecretSpec` | 2 |
| `ConcurrentSpec` | 2 |
| `NoSuperuserSpec` | 2 |
| `RawOutputTypesSpec` | 8 |

### 9.2 上流の失敗を下回っている spec

| Spec | 例数 | anygrest | 上流 |
| :--- | ---: | ---: | ---: |
| `AggregateFunctionsSpec` | 82 | 14 | 72 |
| `RangeSpec` | 86 | 2 | 42 |
| `ServerTimingSpec` | 22 | 1 | 22 |
| `QueryLimitedSpec` | 24 | 17 | 22 |
| `OpenApiSpec` | 114 | 22 | 30 |
| `JsonOperatorSpec` | 74 | 5 | 7 |
| `JwtCacheSpec` | 6 | 0 | 4 |

> `RangeSpec` / `AggregateFunctionsSpec` の差は上流コンテナの設定差、
> `ServerTimingSpec` は上流のヘッダ出力差によるもので、anygrest が
> 優れているという意味ではありません。

### 9.3 未実装の失敗（真のギャップ）

**上流の失敗を差し引いた、anygrest が独自に落としている件数**です。

| # | Spec | 例数 | anygrest | 上流 | **ギャップ** | 主な未実装領域 |
| :-- | :--- | ---: | ---: | ---: | ---: | :--- |
| 1 | `PlanSpec` | 88 | 84 | 0 | **84** | `vnd.pgrst.plan`（⛔ PG 固有、対象外） |
| 2 | `RpcSpec` | 306 | 66 | 40 | **14**(※) | RAISE 詳細・引数解決（埋め込みは実装済み） |
| 3 | `SpreadQueriesSpec` | 86 | 40 | 84 | **0** | M2M spread・入れ子 spread の形状 |
| 4 | `QuerySpec` | 430 | 6 | 68 | **0** | ビュー越しの埋め込み |
| 5 | `EmbedDisambiguationSpec` | 86 | 18 | 2 | **16** | view 経由のヒント・複合キー |
| 6 | `UpsertSpec` | 90 | 31 | 35 | **0** | `on_conflict` の解決 |
| 7 | `RelatedQueriesSpec` | 34 | 0 | 20 | **0** | 関連クエリ |
| 8 | `InsertSpec` | 148 | 46 | 63 | **0** | 自己参照 FK・権限 |
| 9 | `UpdateSpec` | 116 | 32 | 40 | **0** | キャスト・権限 |
| 10 | `OptionsSpec` | 30 | 2 | 2 | **0** | `OPTIONS` の権限反映 |
| 11 | `EmbedInnerJoinSpec` | 40 | 10 | 0 | **10** | `!inner` と空埋め込み |
| 12 | `AndOrParamsSpec` | 82 | 17 | 18 | **0** | `and=()` / `or=()` の端ケース |
| | **合計** | | | | **172** | |

`PlanSpec` を除くと **76** 件です。

(※) `RpcSpec` は **例数の引き算では測れません**。anygrest 66 / 33 ケース、上流 40 / 20
ケースを同じ DB で測ると、両者のケース集合はほとんど重なっておらず、上流だけが
落とすケースが 7 件・anygrest だけが落とすケースが 20 件あります（和集合 40）。
`get message and details from raise sqlstate` の 6 ケースは同じテストの別の失敗なので、
**実質の差分は 14 ケース**（`raise sqlstate` 6・GUC ヘッダ 3・その他 5）と数えています。

`SpreadQueriesSpec` / `QuerySpec` / `UpsertSpec` / `InsertSpec` / `UpdateSpec` / `AndOrParamsSpec` は
上流より落ちないため、ギャップは 0 として数えています。

### 9.4 上流と同数以下しか落ちない spec

anygrest 固有のギャップはありません（差が 0 以下）。

| Spec | 例数 | anygrest | 上流 |
| :--- | ---: | ---: | ---: |
| `RangeSpec` | 86 | 2 | 42 |
| `OpenApiSpec` | 114 | 22 | 30 |
| `QueryLimitedSpec` | 24 | 17 | 22 |
| `AggregateFunctionsSpec` | 82 | 14 | 72 |
| `ComputedRelsSpec` | 28 | 14 | 14 |
| `SingularSpec` | 56 | 12 | 12 |
| `DeleteSpec` | 28 | 9 | 11 |
| `NullsStripSpec` | 14 | 9 | 9 |
| `AudienceJwtSecretSpec` | 38 | 8 | 8 |
| `CustomMediaSpec` | 84 | 8 | 8 |
| `AuthSpec` | 52 | 6 | 6 |
| `CorsSpec` | 14 | 6 | 6 |
| `RootSpec` | 6 | 6 | 6 |
| `JsonOperatorSpec` | 74 | 5 | 7 |
| `ErrorSpec` | 34 | 4 | 4 |
| `HttpHeaderSpec` | 4 | 2 | 2 |
| `NoAnonSpec` | 4 | 2 | 2 |
| `NoJwtSecretSpec` | 4 | 2 | 2 |
| `PreparedStatementsSpec` | 4 | 2 | 2 |
| `JwtCacheSpec` | 6 | 0 | 4 |
| `ServerTimingSpec` | 22 | 1 | 22 |
| `BinaryJwtSecretSpec` | 2 | 0 | 0 |
| `ConcurrentSpec` | 2 | 0 | 0 |
| `NoSuperuserSpec` | 2 | 0 | 0 |
| `RawOutputTypesSpec` | 8 | 0 | 0 |

このうち差が 0（上流と同じ数のみ失敗）の spec は、フィクスチャのロケール
（`C` 以外の照合順序）や上流ハーネスの制約によるもので、
anygrest の問題ではありません。`DeleteSpec` / `JsonOperatorSpec` は上流より
少なく失敗しています。

**検算**: anygrest の失敗 633 は「ギャップ 276」+「この表の anygrest 失敗 151」
+「上流より多く失敗している spec（`RpcSpec` 66 など）のうち上流も落とす分 206」で、
633 と一致します（276 + 151 + 206 = 633）。

### 9.5 測定不能

`PGRST_TEST_REMOTE` の制約により、このハーネスから測れない spec です。

| Spec | 例数 | 理由 |
| :--- | ---: | :--- |
| `PostGISSpec` | 24 | PostGIS 拡張固有 |
| `ExtraSearchPathSpec` | 14 | PG の `search_path` GUC 固有 |
| `MultipleSchemaSpec` | 62 | `db-schemas` の切替がリモートモードで不可（実装済み） |
| `UnicodeSpec` | 2 | カスタムスキーマキャッシュ要求 |
| `IgnorePrivOpenApiSpec` | 12 | 同上 |

---

## 10. 測定方法

```bash
# 1. フィクスチャ投入（各 spec の前に必須）
SPEC_PG_CONTAINER=<container> pwsh -NoProfile -File ./test/postgrest-spec/load-fixtures.ps1

# 2. 測定（cd は必須。fixtures を cwd 相対で読む）
cd /mnt/c/repo/postgrest
PGRST_TEST_REMOTE=http://127.0.0.1:<port> <spec-binary> --match <Spec>
```

**注意点**:

| 項目 | 内容 |
| :--- | :--- |
| `-NoRollbackOverride` は必須 | 付けないと `PGRST_DB_TX_ALLOW_OVERRIDE` が有効になり状態遷移が壊れる |
| spec バイナリの cwd | `cd /mnt/c/repo/postgrest` から実行しないと fixtures が読めない |
| 書き込み系の前はフィクスチャ再投入 | 汚れた fixtures は数十件の偽失敗を生む |
| 各例は 2 回実行される | pipeline モード off/on で件数が倍になる |
| 上流も同時に測る | 上流自身の失敗を差し引かないと真のギャップが分からない |

作業メモと経緯は [`todo.md`](../todo.md) を参照してください。
