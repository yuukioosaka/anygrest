# PostgREST 適合状況と残作業 — TODO

> 開発作業用のメモ（旧ルート `todo.md`）。利用者向けドキュメントではありません。

最終更新: 2026-12-06
対象: PostgREST v17 系（`test/spec` 上流スイート）との比較
基準コミット: `09b30cb`（PR #56 マージ後）
バージョン: 0.4.0

利用者向けの非互換一覧は `README.md` の「Limits and PostgREST differences」に、
機能ごとの実装状況は [`features.md`](features.md) に集約している。
この文書は作業メモ兼、**上流 spec の実測結果表**。

---

## 1. 測定方法

上流 PostgREST の Haskell spec バイナリを `PGRST_TEST_REMOTE` で anygrest に向けて実行する。

```bash
# サーバ（1 プロセス = 1 spec 設定）
pwsh -NoProfile -File ./test/postgrest-spec/start-worker.ps1 -Worktree <path> -Index <n> -RollbackAll -NoRollbackOverride

# spec
cd /mnt/c/repo/postgrest   # ← 必須。fixtures を cwd 相対で読む
PGRST_TEST_REMOTE=http://127.0.0.1:<port> <spec-binary> --match <Spec>
```

### 測定条件の注意（実測値がぶれる原因）

| 項目 | 内容 |
| :--- | :--- |
| **`-NoRollbackOverride` は必須** | 付けないと `PGRST_DB_TX_ALLOW_OVERRIDE` が有効になり、spec 内の書き込みがトランザクションに閉じ込められて状態遷移が壊れる。`ComputedRelsSpec` が 8 → 13、`InsertSpec` が 47 → 6 と**両方向にずれる** |
| **spec バイナリの cwd** | `cd /mnt/c/repo/postgrest` から実行しないと `test/spec/fixtures/*` の読み込みが全滅し、失敗数が水増しされる |
| **書き込み系の前はフィクスチャ再投入** | `load-fixtures.ps1` を実行。汚れた `items` は数十件の偽失敗を生む |
| **fixture の改行** | このチェックアウトの `schema.sql` は CRLF。`text/html` / `welcome.xml` / BOM 付き CSV の失敗はこれが原因で、anygrest のバグではない |
| **各例は 2 回実行される** | pipeline モード off/on。失敗数は「ケース数 × 2」になりやすい |

### spec ごとの起動時環境変数

`Main.hs:89` がリモートモードで `withConfig` を捨てるため、spec が要求する設定は**サーバ起動時**に環境変数で与える必要がある。

| Spec | 環境変数 |
| :--- | :--- |
| `RpcPreRequestGucsSpec` | `ANYGREST_PRE_REQUEST=custom_headers` |
| `ObservabilitySpec` | `PGRST_SERVER_TRACE_HEADER=X-Request-Id` |
| `RootSpec` | `PGRST_DB_ROOT_SPEC=root` |
| `DisabledOpenApiSpec` | `PGRST_OPENAPI_MODE=disabled` |
| `SecurityOpenApiSpec` | `PGRST_OPENAPI_SECURITY_ACTIVE=true`（`openapi-mode=disabled` と併用不可） |
| `AsymmetricJwtSpec` | `JWT_SECRET` に JWK / JWKSet を渡す |
| `AuthSpec` | `ANYGREST_PRE_REQUEST=test.switch_role` |
| `ErrorSpec`（verbosity） | `PGRST_CLIENT_ERROR_VERBOSITY=minimal` |
| `AggregateFunctionsSpec.disallowed` | `DB_AGGREGATES_ENABLED=false` |


---

## 2. spec 実測結果表

測定日: 2026-12-06 / 基準コミット: `09b30cb`（PR #56 マージ後）

**37 spec / 2,328 examples / 1,695 通過 / 633 失敗（適合率 72.8%）**

**上流 PostgREST 17 も同じホストで測定して差を取っている。** 上流自身も
485 失敗するため、**anygrest 固有のギャップは 288**（`PlanSpec` を除けば 204）。
失敗数の絶対値だけで判断しないこと。

> 網羅的な機能別の実装状況は [`features.md`](features.md) を参照。
> この文書は作業メモとして、spec 単位の数値と残作業を残す。

### 2.1 通過済み（失敗 0）

| Spec | 例数 | 備考 |
| :--- | ---: | :--- |
| `BinaryJwtSecretSpec` | 2 | |
| `ConcurrentSpec` | 2 | |
| `NoSuperuserSpec` | 2 | |
| `RawOutputTypesSpec` | 8 | |

### 2.2 上流の失敗を下回る spec

| Spec | 例数 | anygrest | 上流 | 備考 |
| :--- | ---: | ---: | ---: | :--- |
| `RangeSpec` | 86 | 2 | 42 | 上流コンテナの設定差 |
| `AggregateFunctionsSpec` | 82 | 14 | 72 | 同上 |
| `ServerTimingSpec` | 22 | 1 | 22 | 上流のヘッダ出力差 |
| `QueryLimitedSpec` | 24 | 17 | 22 | |
| `OpenApiSpec` | 114 | 22 | 30 | |
| `JsonOperatorSpec` | 74 | 5 | 7 | PG17 のエラー文言差 |
| `JwtCacheSpec` | 6 | 0 | 4 | |

### 2.3 失敗が残る spec（優先度順）

**ギャップ = anygrest の失敗 − 上流の失敗**。この列が実際に直すべき件数。

| 優先 | Spec | 例数 | anygrest | 上流 | ギャップ | 主な未実装領域 |
| :--: | :--- | ---: | ---: | ---: | ---: | :--- |
| — | `PlanSpec` | 88 | 84 | 0 | 84 | 2026-12-06 時点は `vnd.pgrst.plan` 未実装（現在は実装済み、既定 off） |
| **1** | `RpcSpec` | 306 | 66 | 40 | **14**(※) | RAISE 詳細・引数解決（埋め込みは実装済み） |
| — | `SpreadQueriesSpec` | 86 | 40 | 84 | **0** | M2M spread・入れ子 spread の形状 |
| — | `QuerySpec` | 430 | 6 | 68 | **0** | ビュー越しの埋め込み |
| **2** | `EmbedDisambiguationSpec` | 86 | 18 | 2 | **16** | view 経由のヒント・複合キー |
| — | `UpsertSpec` | 90 | 31 | 35 | **0** | `on_conflict` の解決 |
| **3** | `RelatedQueriesSpec` | 34 | 0 | 20 | **0** | 関連クエリ |
| — | `InsertSpec` | 148 | 46 | 63 | **0** | 自己参照 FK・権限 |
| — | `UpdateSpec` | 116 | 32 | 40 | **0** | キャスト・権限 |
| — | `OptionsSpec` | 30 | 2 | 2 | **0** | `OPTIONS` の権限反映 |
| **4** | `EmbedInnerJoinSpec` | 40 | 10 | 0 | **10** | `!inner` と空埋め込み |
| — | `AndOrParamsSpec` | 82 | 17 | 18 | **0** | `and=()` / `or=()` の端ケース |
| | **合計** | | | | **160** | |

`PlanSpec` を除くと **76** 件です（上記 `PlanSpec` の数値は実装前の計測）。

(※) `RpcSpec` は **例数の引き算では測れません**。anygrest 66 / 33 ケース、上流 40 / 20
ケースを同じ DB で測ると、両者のケース集合はほとんど重なっておらず、上流だけが
落とすケースが 7 件・anygrest だけが落とすケースが 20 件あります（和集合 40）。
`get message and details from raise sqlstate` の 6 ケースも中身は別の失敗なので、
**実質の差分は 14 ケース**（`raise sqlstate` 6・GUC ヘッダ 3・その他 5）と数えています。
### 2.4 上流と同数のみ失敗する spec（ギャップ 0）

| Spec | 例数 | 失敗 |
| :--- | ---: | ---: |
| `ComputedRelsSpec` | 28 | 14 |
| `SingularSpec` | 56 | 12 |
| `DeleteSpec` | 28 | 9 |
| `NullsStripSpec` | 14 | 9 |
| `AudienceJwtSecretSpec` | 38 | 8 |
| `CustomMediaSpec` | 84 | 8 |
| `AuthSpec` | 52 | 6 |
| `CorsSpec` | 14 | 6 |
| `RootSpec` | 6 | 6 |
| `ErrorSpec` | 34 | 4 |
| `HttpHeaderSpec` | 4 | 2 |
| `NoAnonSpec` | 4 | 2 |
| `NoJwtSecretSpec` | 4 | 2 |
| `PreparedStatementsSpec` | 4 | 2 |

フィクスチャのロケール（`C` 以外の照合順序）や上流ハーネスの制約によるもので、
anygrest の問題ではない。

### 2.5 未対応・測定不能

| Spec | 例数 | 現状 | 判断 |
| :--- | ---: | :--- | :--- |
| `PlanSpec` | 88 | `vnd.pgrst.plan` 実装済み（既定 off、`dbPlanEnabled: true` で有効） | ✅ 残余は `test/postgrest-spec/KNOWN-NON-ISSUES.md` を参照 |
| `PostGISSpec` | 24 | 測定不能（カスタムスキーマキャッシュ要求） | ⛔ 対象外（PostGIS 固有） |
| `ExtraSearchPathSpec` | 14 | 測定不能（同上） | ⛔ 対象外（PG 固有 GUC） |
| `MultipleSchemaSpec` | 62 | 測定不能（`db-schemas` の切替が `PGRST_TEST_REMOTE` で不可） | ⚠️ 実装済みだが未検証 |
| `UnicodeSpec` | 2 | 測定不能（同上） | ⛔ 対象外 |
| `IgnorePrivOpenApiSpec` | 12 | 測定不能（同上） | ⛔ 対象外 |

> **測定不能**の 5 spec（計 114 examples）は、失敗しているのではなく
> `PGRST_TEST_REMOTE` の制約でこのハーネスから測れない。実装の有無とは無関係。

### 2.6 集計

| 区分 | spec 数 | examples |
| :--- | ---: | ---: |
| 測定対象（実行可能） | 37 | 2,328 |
| 　うち通過済み（失敗 0） | 4 | 14 |
| 　うち上流より少ない失敗 | 7 | 408 |
| 　うち上流と同数の失敗 | 14 | 370 |
| 　うち上流より多い失敗 | 12 | 1,536 |
| 測定不能（対象外） | 5 | 114 |

検算: ギャップ 288 + 上流と同数以下の spec の anygrest 失敗 151 + 上流も落とす分 194 = 633。

---

## 3. 優先度サマリ（実装すべきもの）

`features.md` の機能表と対応させた、実際に手を入れるべき順。

| # | 領域 | ギャップ | 影響 | 規模 | エンジン | 備考 |
| :-- | :--- | ---: | :--- | :--: | :--- | :--- |
| 1 | **RPC の RAISE 詳細・引数解決** | 14 | 大 | 中 | 全 | `RpcSpec`（差は `raise sqlstate` 6 / GUC ヘッダ 3 / その他 5 ケース） |
| 2 | **M2M / 入れ子 spread** | 40 | 小 | 中 | 全 | `SpreadQueriesSpec`。1 段ごとに 1 文増で対応可 |
| 3 | **Query の埋め込み端ケース** | 20 | 大 | 中 | 全 | `QuerySpec` |
| 4 | **view 経由の埋め込みヒント** | 22 | 小 | 中 | 全 | `EmbedDisambiguationSpec` |
| 5 | **`on_conflict` の解決** | 11 | 中 | 小 | 全 | `UpsertSpec` |
| 6 | **関連クエリ** | 0 | 中 | 大 | 全 | `RelatedQueriesSpec` |
| 7 | **INSERT / UPDATE の権限・FK** | 8 | 中 | 中 | 全 | `InsertSpec` + `UpdateSpec` |
| 8 | **`OPTIONS` の権限反映** | 2 | 小 | 小 | 全 | `OptionsSpec` |
| 9 | **`!inner` と空埋め込み** | 2 | 中 | 小 | 全 | `EmbedInnerJoinSpec` |
| 10 | **`and=()` / `or=()` の端ケース** | 2 | 大 | 小 | 全 | `AndOrParamsSpec` |

### `RpcSpec` の内訳（33 ケース / 66 examples）

> `RpcSpec` は各ケースが pipeline off/on の 2 回走るため、33 ケースの失敗が
> 66 examples になる（この spec では全ケースが両モードで落ちる）。
> フィクスチャを読み直し、上流コンテナを同じ DB に対して再起動したうえで
> 測った値: anygrest 66 / 33 ケース、上流 40 / 20 ケース。
> 両者は重なっていないため **例数の差 26 はギャップではありません**（※ 2.3 節）。

| 項目 | ケース | 状態 |
| :--- | ---: | :--- |
| GUC headers on function calls | 9 | ⚠️ 部分実装（`single unnamed param` 6・ヘッダ重複 1・不正 JSON 1・trigger 上書き 1・GUC status 2） |
| foreign entities embedding（埋め込み） | 7 | ✅ 実装済み（14 examples / 0 failures） |
| get message and details from raise sqlstate | 6 | ❌ 未実装 |
| その他単発 | 18 | ❌ 未実装 |

その他単発の内訳（18 ケース）:

| 項目 | ケース | 状態 |
| :--- | ---: | :--- |
| `test table valued function with filter` | 3 | ⚠️ 部分実装（logical filter / null embed） |
| `shaping the response returned by a proc` | 2 | ❌ 未実装 |
| `a proc with bit and char parameters` | 1 | ❌ 未実装 |
| `HTTP request env vars`（`app-settings`） | 2 | ❌ `app-settings` 未対応 |
| `a proc that returns a set`（`includes exact count`） | 1 | ❌ 未実装 |
| `ambiguous overloaded functions …`（300） | 1 | ❌ 未実装 |
| `defaults to status 500 if RAISE code is PT not followed by a number` | 1 | ❌ 未実装 |
| `only for GET rpc, should fail on mutating procs` | 1 | ❌ 未実装 |
| `only for POST rpc, ignores json keys not included in ?columns` | 1 | ❌ 未実装 |
| `procs with TABLE return`（単一行 TABLE のオブジェクト化） | 1 | ❌ 未実装 |
| `test function temp_file_limit` | 1 | ❌ 未実装 |
| `works when having uppercase identifiers` | 1 | ❌ 未実装 |

### 対象外（PostgreSQL 固有 / エンジン制約）

| 項目 | 理由 |
| :--- | :--- |
| `PostGISSpec` | PostGIS 拡張固有 |
| `ExtraSearchPathSpec` | PG の `search_path` GUC 固有 |
| `UnicodeSpec` / `IgnorePrivOpenApiSpec` | カスタムスキーマキャッシュ要求（ハーネス制約） |
| `PgSafeUpdateSpec` | 上流専用の安全更新拡張 |
| ビュー定義 SQL の TypeScript パース | ビューの関係は PostgreSQL 自身に解析させる（`allViewsKeyDependencies` の `replace()` 連鎖 + `json_array_elements`）。TS 側で SQL テキスト／`pg_node_tree` を読む実装は行わない |
| 非公開スキーマ上の基底テーブルの FK 読み取り | `test.books` のようにビュー越しにしか見えない基底テーブル（`private.*`）へは到達していない。カタログ参照に `SET ROLE` が要るため、セッションスコープの管理と合わせて別途対応 |

---

## 4. その他の未実装機能（spec 外）

利用者向けの整理は [`features.md`](features.md) にある。
ここでは設定オプションだけ列挙する。

### 4.1 設定オプション

実装済み: `db-max-rows` / `db-aggregates-enabled` / `db-pre-request` /
`db-extra-search-path` / `server-cors-allowed-origins` / `server-timing-enabled` /
`jwt-secret` / `jwt-aud` / `jwt-role-claim-key` / `db-tx-rollback-all` /
`db-tx-allow-override` / `url-use-legacy-target-names` / `openapi-mode` /
`openapi-security-active` / `db-root-spec` / `openapi-server-proxy-uri` /
`db-plan-enabled`（`dbPlanEnabled`、既定 off）。

| 未対応の設定 | 影響 | 備考 |
| :--- | :--- | :--- |
| `db-prepared-statements` | 小 | プリペアド制御なし（`PreparedStatementsSpec` は上流と同数） |
| `db-hoisted-tx-settings` | 小 | トランザクション外の GUC 指定なし |
| `db-pipeline-mode` | 小 | BEGIN..COMMIT のパイプライン化なし（逐次実行のみ） |
| `app-settings` | 小 | アプリ固有設定を DB に渡せない |
| `jwt-secret-is-base64` | 小 | base64 のまま渡すと HMAC キーが変わる |

### 4.2 運用・可観測性

| 機能 | 状態 | 備考 |
| :--- | :--: | :--- |
| リクエストログ（構造化 / Apache 形式） | ✅ | `log.ts` |
| ログレベルの制御・logger 注入 | ❌ | `debug?: boolean` の on/off のみ |
| メトリクス出力 | ❌ | `/metrics` 相当が無い |
| ヘルスチェック | ❌ | DB 疎通確認用エンドポイントが無い |
| スキーマキャッシュ再読込 | ❌ | 起動時 1 回。`NOTIFY pgrst, 'reload schema'` 相当が無い |
| 大きな応答のストリーミング | ❌ | 全件メモリ展開 |

### 4.3 スキーマ・メタデータ

| 機能 | 状態 | 備考 |
| :--- | :--: | :--- |
| ビュー経由の外部キー推論 | ⚠️ | PG のみ。`allViewsKeyDependencies` を移植済み（PG 側でパース）。非公開スキーマ上の基底テーブルは未対応 |
| カラムコメントの公開 | ❌ | OpenAPI に出ない |
| RPC の OpenAPI 出力 | ❌ | 関数自体は動作するがドキュメントに出ない |

---

## 5. 品質ゲート（PR を出す前に）

現在の基準値（`main` `09b30cb` を実測）。

| 項目 | 基準 |
| :--- | :--- |
| `npm test` | **626 tests / 624 pass / 1 fail / 1 skip** |
| 既知の失敗 | `test/frameworks.test.ts`（`swagger: '2.0'` 欠落）。**ベースでも失敗する** |
| `npx tsc --noEmit` | クリーン |

回帰ゲート spec（**この値を悪化させないこと**）:

```
RpcSpec              66
QuerySpec             6
InsertSpec           46
UpsertSpec           31
SpreadQueries        40
EmbedDisambiguation  18
UpdateSpec           32
RelatedQueries        0
EmbedInnerJoin       10
AndOrParams          17
AggregateFunctions   14
ComputedRelsSpec     14
SingularSpec         12
DeleteSpec            9
CustomMediaSpec       8
RangeSpec             2
OptionsSpec           2
```

> 値は **`-NoRollbackOverride` 条件下**のもの。条件を変えると上下するので、
> 比較は必ず同一条件で行う。各 spec の前に `load-fixtures.ps1` を実行しないと
> 数十件の偽失敗が出る（`UpdateSpec` が 33 → 38 など）。

---

## 6. 更新履歴

| 日付 | コミット | 内容 |
| :--- | :--- | :--- |
| 2026-12-06 | `09b30cb` | RPC の複合型・`record` 返却を PostgREST に一致（RpcSpec 99 → 81） |
| 2026-12-06 | `0c2ce45` | RPC の返り値形状・引数解決・Range ページング（RpcSpec 115 → 99） |
| 2026-12-06 | `215f2b2` | PATCH ヘッダ・ドメイン・`?columns=` の解決（UpdateSpec） |
