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

**2026-12-13 実測。** 「anygrest の失敗数」ではなく、**上流 PostgREST 自身の失敗を
差し引いた真のギャップ**で示します。anygrest は 4395、上流は 4397 で、同じ DB・
同じフィクスチャに対して測定しています（測定条件は 9.6）。

### 9.1 完全一致（anygrest も上流も 0 件）

| Spec | 例数 |
| :--- | ---: |
| `EmbedDisambiguationSpec` | 8 |
| `EmbedInnerJoinSpec` | 26 |
| `RelatedQueriesSpec` | 14 |
| `SpreadQueriesSpec` | 24 |
| `RawOutputTypesSpec` | 8 |
| `UpsertSpec` | 90 |
| `NullsStripSpec`（2 件は対応不要） | 14 |

### 9.2 上流を下回っている spec

anygrest のほうが失敗が少ないものです。

| Spec | 例数 | anygrest | 上流 |
| :--- | ---: | ---: | ---: |
| `AggregateFunctionsSpec` | 82 | **26** | 70 |

`AggregateFunctionsSpec` の真のギャップは**マイナス 44**で、上流の弱点を踏んでいません。

### 9.3 上流と同数〜わずかに上回る spec

| Spec | 例数 | anygrest | 上流 | 差 |
| :--- | ---: | ---: | ---: | ---: |
| `JsonOperatorSpec` | 74 | 2 | 2 | **0** |
| `AndOrParamsSpec` | 82 | 2 | 0 | 2 |
| `RangeSpec` | 86 | 2 | 0 | 2 |
| `InsertSpec` | 148 | 4 | 14 | **−10** |

### 9.4 未実装の失敗（真のギャップ）

anygrest の失敗数 − 上流の失敗数。**対応が必要な件数**です。

| # | Spec | 例数 | anygrest | 上流 | **ギャップ** | 主な領域 |
| :-- | :--- | ---: | ---: | ---: | ---: | :--- |
| 1 | `RpcSpec` | 306 | 2 | 10 | **−8**※ | （上流のみ環境依存で失敗） |
| 2 | `ComputedRelsSpec` | 28 | 2 | 2 | **0** | 計算リレーション |
| 3 | `CustomMediaSpec` | 84 | 8 | 6 | **2** | カスタムメディアタイプ |
| 4 | `SingularSpec` | 56 | 4 | 10 | **−6** | （上流のみ環境依存で失敗） |
| 5 | `PlanSpec` | 88 | 84 | 82 | **2** | `vnd.pgrst.plan`（⛔ 対象外） |
| | **合計** | | | | **4** | |

`PlanSpec` は PostgreSQL の実行計画をそのまま返す機能で、anygrest では
**対象外**（§1 の ⛔）です。除外すると **2 件**です。

※ `RpcSpec` は anygrest 2 件・上流 5 件で、**anygrest の方が少なく**なって
います。ただし上流側が環境依存で落ちているためです（`HTTP request
env vars` 2 件・`executes the proc exactly once per request`・`proc return
types, cannot return composite type in hidden schema`）。両者に共通する失敗は
`temp_file_limit` の 1 件だけになりました。**実質的なギャップは 0 件**です。
件数だけを比べると過小評価になるので、必ず `comm` でケース名を突き合わせて
ください。

`RpcSpec` は 14 → 6 → 4 → **2 件**です（上流は 5 件ですが、うち 3 件は環境依存）。
内訳は 4 段階の修正でした。

**3. `varied_arguments`（可変長引数）**: 2 つの独立した原因がありました。
ひとつは引数の型検証で、`format_type()` が `pg_catalog` 外の型を
`test.enum_menagerie_type` のようにスキーマ修飾で返すため、素の型名だけを
許す許可リストが enum・domain・composite の引数をすべて弾いていたこと。
`QUALIFIED_TYPE`（ドット区切り・引用符付きの名前部分）を受理するようにしました。
もうひとつは位置指定呼び出しで、配列引数にだけ `?::text[]` とキャストを付けて
いたことです。上流は全引数を `unknown` リテラルとして束縛し（`QueryBuilder.hs:231-237`）、
型は関数自身のシグネチャが決めます。キャストを外しました。

`stripStatement` も直しています。文の接頭辞を判定する正規表現が
単語の**どこかに** `select`/`set` 等を含むかを見ていたため、理由文の途中に
その語があると理由が末尾だけに切り詰められていました。**行頭**の命令語だけを
見るようにしています。

**1. 引用符付き引数名**: `"fullName"` のような引数を JSON ボディで渡すと空文字に
なっていました。原因は 3 箇所で名前を小文字に畳んでいたことです — `json_to_record`
の列名、呼び出し側の引数参照、そして結果 JSON のキー（`caseInsensitiveKeys` は
再帰するため、関数が返した `{"fullName": …}` まで畳んでいた）。

**2. ヒントの類似度**: `Perhaps you meant …` の候補選択が独自の
最長共通部分文字列比で、`Data.FuzzySet` の**bigram/trigram コサイン類似度 +
Levenshtein** ではありませんでした。`(a, b)` 対 `(a, b, smthelse)` は本来 0.375
（閾値 0.33 超）ですが、0.3125 と出てヒントが出ませんでした。あわせて
`noRpcError` が渡された候補集合を無視して名前で引き直していた点、および
`SchemaCache.hs` の `callable` 判定（引数が全て名前付き、または無名 1 個が
text/xml/json/jsonb/bytea）を欠いていた点も直しています。引用符付きの引数名（`"fullName"`、`"SSN"`）を
持つ関数を JSON ボディで呼ぶと、引数が空文字で返っていました。原因は 3 箇所で
名前を小文字に畳んでいたことです — `json_to_record` の列名、呼び出し側の引数
参照、そして結果 JSON のキー（`caseInsensitiveKeys` は再帰するため、関数が
返した `{"fullName": …}` まで畳んでいた）。上流は `proargnames` を畳まずに
`pgFmtIdent . cfName` で参照するので、宣言された綴りのまま扱うのが正解です。

`QueryLimitedSpec` と `DeleteSpec` はどちらも **0 件**になりました。
`QueryLimitedSpec` は §10 の `db-max-rows=2` サーバーで測る必要があります。
この設定の無いサーバーで測ると失敗が 18 件出ますが、それは**測定条件の
取り違え**であって実装の差ではありません（§10 の表を参照）。

**4. `Single (Composite …)` の `::text` キャスト**: `single_article` のような
複合型を返す関数を `GET` で呼ぶと、結果が `(2,…)::text as "t"` の **1 列**に畳まれていました。上流の `funcTableName`
（`Catalog/Routine.hs:135-139`）は `SetOf (Composite …)` と `Single (Composite …)` の
**両方**でテーブル名を返すので、単一複合型もそのテーブルの行として読むのが正解です。
`buildCall` の `::text` 分岐に `!rowValued(fn)` を足し、真のスカラーだけがその分岐を
通るようにしました。これで `GET` も `POST` と同じ lateral join の経路を通ります。
あわせて、ルーティンの引数（`?id=2` の `id`）が結果の列フィルタとして読み取り計画に
混入していたのを止めています（`rpcReadSearch`）。

これにより `RpcSpec` は **4 → 2 件**（残るのは上流でも落ちる `temp_file_limit` のみ）に
なり、`foreign entities embedding` の `GET`/`POST` 両方が通ります。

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

| 設定なし | 設定あり |
| :--- | :--- |
| `RangeSpec` 10 件 | **2 件**（残りは 9.5 の `Content-Length` のみ） |

`/items?id=gt.8` が `Content-Range: 0-6/753` を返したらこれです（正しくは
`0-6/8`）。`C:\repo\reload.sh` が投入と `VACUUM ANALYZE` をまとめて行います。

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
