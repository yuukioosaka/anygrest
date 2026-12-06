# PostgREST 適合状況と残作業 — TODO

最終更新: 2026-12-06
対象: PostgREST v17 系（`test/spec` 上流スイート）との比較
基準コミット: `1603965`（PR #50 マージ後）
バージョン: 0.4.0

利用者向けの非互換一覧は `README.md` の「Limits and PostgREST differences」に集約している。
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
| **`-NoRollbackOverride` は必須** | 付けないと `PGRST_DB_TX_ALLOW_OVERRIDE` が有効になり、spec 内の書き込みがトランザクションに閉じ込められて状態遷移が壊れる。`ComputedRelsSpec` が 8 → 13、`InsertSpec` が 13 → 6 と**両方向にずれる** |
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

**43 spec / 2,272 examples / 1,745 通過 / 527 失敗（適合率 76.8%）**

### 2.1 通過済み（失敗 0）

| Spec | 例数 | 備考 |
| :--- | ---: | :--- |
| `BinaryJwtSecretSpec` | 2 | |
| `ConcurrentSpec` | 2 | |
| `NoSuperuserSpec` | 2 | |
| `ProxySpec` | 2 | 上流の `openapi.json` fixture 欠落を除けば一致 |
| `RawOutputTypesSpec` | 8 | |
| `ServerTimingSpec` | 22 | |
| `AsymmetricJwtSpec` | 4 | JWK を渡した場合 |
| `DisabledOpenApiSpec` | 2 | `openapi-mode=disabled` |
| `ObservabilitySpec` | 2 | trace header 有効時 |
| `RpcPreRequestGucsSpec` | 12 | pre-request 有効時 |
| `SecurityOpenApiSpec` | 2 | security-active 有効時 |

### 2.2 失敗が残る spec（優先度順）

| 優先 | Spec | 例数 | 失敗 | 適合率 | 主な未実装領域 |
| :--: | :--- | ---: | ---: | ---: | :--- |
| **1** | `RpcSpec` | 306 | **115** | 62% | RPC の返り値型・メディアタイプ・引数解決・エラー形状 |
| **2** | `QuerySpec` | 430 | **52** | 88% | 埋め込み・キャスト・順序・NULL の端ケース |
| **3** | `SpreadQueriesSpec` | 86 | **44** | 49% | 入れ子 spread の形状・配列順序 |
| **4** | `EmbedDisambiguationSpec` | 86 | **34** | 60% | 曖昧な関係の解決（ヒント・`!hint` 構文） |
| **5** | `AndOrParamsSpec` | 82 | **32** | 61% | `and=()` / `or=()` の論理パラメータ |
| 6 | `RangeSpec` | 86 | **32** | 63% | 範囲型の演算子・表現 |
| 7 | `UpdateSpec` | 116 | **32** | 72% | UPDATE のキャスト・返り値・権限 |
| 8 | `RelatedQueriesSpec` | 34 | **28** | 18% | 関連クエリ |
| 9 | `OpenApiSpec` | 114 | **22** | 81% | 権限反映・コメント・スキーマ横断 |
| 10 | `EmbedInnerJoinSpec` | 40 | **18** | 55% | `!inner` と空埋め込みの組み合わせ |
| 11 | `QueryLimitedSpec` | 24 | **16** | 33% | 制限付きロールでのクエリ |
| 12 | `AggregateFunctionsSpec` | 82 | **14** | 83% | 集約関数の端ケース |
| 13 | `InsertSpec` | 148 | **13** | 91% | 自己参照 FK・VIEW・権限 |
| 14 | `UpsertSpec` | 90 | **12** | 87% | `on_conflict` の解決 |
| 15 | `AudienceJwtSecretSpec` | 38 | **8** | 79% | `jwt-aud` の照合 |
| 16 | `ComputedRelsSpec` | 28 | **8** | 71% | 通常 embed 内の計算 embed・`/rpc` 経由 |
| 17 | `CustomMediaSpec` | 84 | **8** | 90% | カスタムメディアタイプ |
| 18 | `AuthSpec` | 52 | **6** | 88% | ロール切替の端ケース |
| 19 | `CorsSpec` | 14 | **6** | 57% | CORS ヘッダ |
| 20 | `ErrorSpec` | 34 | **4** | 88% | エラー詳細の形状 |
| 21 | `SingularSpec` | 56 | **2** | 96% | 単数応答の端ケース |
| 22 | `JsonOperatorSpec` | 74 | **2** | 97% | PG17 のエラー文言差（上流差分） |
| 23 | `DeleteSpec` | 28 | **2** | 93% | |
| 24 | `NullsStripSpec` | 14 | **2** | 86% | |
| 25 | `OptionsSpec` | 30 | **2** | 93% | |
| 26 | `HttpHeaderSpec` | 4 | **2** | 50% | |
| 27 | `NoAnonSpec` | 4 | **2** | 50% | |
| 28 | `NoJwtSecretSpec` | 4 | **2** | 50% | |
| 29 | `PgSafeUpdateSpec` | 8 | **2** | 75% | 拡張機能（上流専用） |
| 30 | `PreparedStatementsSpec` | 4 | **2** | 50% | `db-prepared-statements` |
| 31 | `RootSpec` | 6 | **2** | 67% | `db-root-spec` |
| 32 | `JwtCacheSpec` | 6 | **1** | 83% | |

### 2.3 未対応・測定不能

| Spec | 例数 | 失敗 | 現状 | 判断 |
| :--- | ---: | ---: | :--- | :--- |
| `PlanSpec` | 88 | **84** | `application/vnd.pgrst.plan+json` / `+text` 未実装 | ❌ PostgreSQL 固有（`EXPLAIN`） |
| `PostGISSpec` | 24 | 24 | **測定不能**（カスタムスキーマキャッシュ要求） | ⛔ 対象外（PostGIS 固有） |
| `ExtraSearchPathSpec` | 14 | 14 | **測定不能**（同上） | ⛔ 対象外（PG 固有 GUC） |
| `MultipleSchemaSpec` | 62 | 62 | **測定不能**（`db-schemas` の切替が `PGRST_TEST_REMOTE` で不可） | ⚠️ 実装済みだが未検証 |
| `UnicodeSpec` | 2 | 2 | **測定不能**（カスタムスキーマキャッシュ要求） | ⛔ 対象外 |
| `IgnorePrivOpenApiSpec` | 12 | 12 | **測定不能**（同上） | ⛔ 対象外 |
| `RollbackSpec` | 0 | — | このビルドに含まれない | — |

> **測定不能**の 5 spec（計 114 examples）は、失敗しているのではなく `PGRST_TEST_REMOTE` の制約でこのハーネスから測れない。実装の有無とは無関係。
> `PlanSpec` は測定可能で、純粋に未実装（`EXPLAIN` 依存のため対象外）。

### 2.4 集計

| 区分 | spec 数 | examples |
| :--- | ---: | ---: |
| 測定対象（実行可能） | 43 | 2,272 |
| 　うち通過済み（失敗 0） | 11 | 60 |
| 　うち失敗あり | 32 | 2,212 |
| 測定不能（対象外） | 6 | 164 |
| このビルドに無い | 1 | 0 |

---

## 3. 優先度サマリ（実装すべきもの）

spec 失敗数 × 影響度で並べた、実際に手を入れるべき順。

| # | 領域 | spec 失敗 | 影響 | 規模 | エンジン | 備考 |
| :-- | :--- | ---: | :--- | :--: | :--- | :--- |
| 1 | **RPC の返り値・メディアタイプ** | 115 | 大 | 中 | 全 | `RpcSpec`。単一最大のギャップ |
| 2 | **`and` / `or` 論理パラメータ** | 32 | 大 | 中 | 全 | `AndOrParamsSpec` |
| 3 | **範囲型の演算子** | 32 | 中 | 中 | PG 系のみ | `RangeSpec`。他エンジンは代替不可 |
| 4 | **UPDATE の権限・キャスト** | 32 | 中 | 中 | 全 | `UpdateSpec` |
| 5 | **関連クエリ** | 28 | 中 | 大 | 全 | `RelatedQueriesSpec` |
| 6 | **`!inner` と空埋め込み** | 18 | 中 | 中 | 全 | `EmbedInnerJoinSpec` |
| 7 | **制限付きロールのクエリ** | 16 | 中 | 小 | 全 | `QueryLimitedSpec` |
| 8 | **OpenAPI の権限反映** | 22 | 中 | 中 | 全 | `OpenApiSpec`。`follow-privileges` |
| 9 | **入れ子 spread の形状** | 44 | 小 | 中 | 全 | 設計制限。1 段ごとに 1 文増で対応可 |
| 10 | **埋め込みの曖昧性解決** | 34 | 小 | 中 | 全 | ヒント構文の網羅 |

### 対象外（PostgreSQL 固有 / エンジン制約）

| 項目 | 理由 |
| :--- | :--- |
| `PlanSpec`（`vnd.pgrst.plan`） | PostgreSQL の `EXPLAIN` 出力が前提 |
| `PostGISSpec` | PostGIS 拡張固有 |
| `ExtraSearchPathSpec` | PG の `search_path` GUC 固有 |
| `UnicodeSpec` | カスタムスキーマキャッシュ要求（ハーネス制約） |
| `PgSafeUpdateSpec` | 上流専用の安全更新拡張 |
| view embedding | カタログ依存が強く、エンジン差が大きい |

---

## 4. その他の未実装機能（spec 外）

### 4.1 設定オプション

実装済み（参考）: `db-max-rows` / `db-aggregates-enabled` / `db-pre-request` /
`db-extra-search-path` / `server-cors-allowed-origins` / `server-timing-enabled` /
`jwt-secret` / `jwt-aud` / `jwt-role-claim-key` / `db-tx-rollback-all` /
`db-tx-allow-override` / `url-use-legacy-target-names` / `openapi-mode` /
`openapi-security-active` / `db-root-spec` / `openapi-server-proxy-uri`。

| 未対応の設定 | 影響 | 備考 |
| :--- | :--- | :--- |
| `db-prepared-statements` | 小 | プリペアド制御なし（`PreparedStatementsSpec` 2 失敗） |
| `db-hoisted-tx-settings` | 小 | トランザクション外の GUC 指定なし |
| `db-plan-enabled` | 小 | `vnd.pgrst.plan` と対（対象外） |
| `app-settings` | 小 | アプリ固有設定を DB に渡せない |
| `jwt-secret-is-base64` | 小 | base64 のまま渡すと HMAC キーが変わる |

### 4.2 クエリ言語（エンジン別）

| 機能 | PG | CRDB | MySQL | MariaDB | MSSQL | Oracle | 理由 |
| :--- | :--: | :--: | :--: | :--: | :--: | :--: | :--- |
| `cs` / `cd` / `ov` / `sl` / `sr` / `adj`（配列・範囲） | ✅ | ✅ | — | — | — | — | 配列・範囲型が無い |
| `fts` / `plfts`（全文検索） | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | 索引・解析器が異なり結果が変わる |
| `phfts` / `wfts` / `fts(config)` | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | CockroachDB も未対応 |
| `(any)` / `(all)` 量化子 | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | 配列型が無い |

### 4.3 運用・可観測性

| 機能 | 状態 | 備考 |
| :--- | :--: | :--- |
| リクエストログ（構造化） | ❌ | 1 リクエスト = 1 行のアクセスログが無い |
| ログレベルの制御 | ❌ | `debug?: boolean` の on/off のみ |
| logger 注入 | ❌ | 標準出力固定 |
| リクエスト ID / 相関 ID | ⚠️ | `X-Request-Id` の受理のみ（`ObservabilitySpec` は通過） |
| メトリクス出力 | ❌ | `/metrics` 相当が無い |
| ヘルスチェック | ❌ | DB 疎通確認用エンドポイントが無い |
| スキーマキャッシュ再読込 | ❌ | 起動時 1 回。`NOTIFY pgrst, 'reload schema'` 相当が無い |
| 大きな応答のストリーミング | ❌ | 全件メモリ展開 |

### 4.4 スキーマ・メタデータ

| 機能 | 状態 | 備考 |
| :--- | :--: | :--- |
| ビュー経由の外部キー推論 | ⚠️ | PostgreSQL の単一テーブル越しのみ |
| カラムコメントの公開 | ❌ | OpenAPI に出ない（`OpenApiSpec` 失敗の一部） |

---

## 5. 品質ゲート（PR を出す前に）

現在の基準値。

| 項目 | 基準 |
| :--- | :--- |
| `npm test` | **623 tests / 621 pass / 1 fail / 1 skip** |
| 既知の失敗 | `test/frameworks.test.ts`（`swagger: '2.0'` 欠落）。**ベースでも失敗する** |
| `npx tsc --noEmit` | クリーン |
| 回帰ゲート spec | 下記の値を悪化させないこと |

```
SingularSpec          2
JsonOperatorSpec      2
InsertSpec           13
UpsertSpec           12
QuerySpec            52
CustomMediaSpec       8
EmbedDisambiguation  34
EmbedInnerJoin       18
SpreadQueries        44
AggregateFunctions   14
ComputedRelsSpec      8
```

> 値は **`-NoRollbackOverride` 条件下**のもの。条件を変えると上下するので、比較は必ず同一条件で行う。

---

## 6. README の記述ズレ（要修正）

| 箇所 | 現状の記述 | 実際 |
| :--- | :--- | :--- |
| 「Limits and PostgREST differences」match/imatch | PostgreSQL と MySQL/MariaDB のみ対応と記載 | 0.4.0 で 6 エンジン全対応 |
