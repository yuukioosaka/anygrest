# RpcSpec ハンドオーバー — 現状・上流の実装・失敗の記録

最終更新: 2026-12-08
対象: `docs/features.md` §9.3 の `RpcSpec` 行（ギャップ 62、最大の残件）

---

## 1. 現状（main `fa355a9` で実測）

| 計測 | examples | failures |
|---|---:|---:|
| anygrest `RpcSpec` | 306 | **83** |
| upstream PostgREST v12.2.3 `RpcSpec` | 306 | 40 |
| 真のギャップ | | **62**（distinct ケース 43） |

`docs/features.md` のギャップ値と一致。**この 83 が退行ゲート。**

### 失敗グループの内訳（distinct ケース、`--match` で切り出して計測）

| グループ | ケース | 実態 |
|---|---:|---|
| `foreign entities embedding` | 7 | **埋め込み。最重要。下記 §4** |
| `GUC headers on function calls` | 9 | `set_config` 由来ヘッダ、status override、単一無名引数 |
| `get message and details from raise sqlstate` | 6 | `RAISE` の `DETAIL`/`MESSAGE` 解析、`PT` コード |
| `single unnamed param` | 6 | 単一無名引数のフォールバック（Content-Type 別） |
| `a proc that returns a set` | 3 | 大部分は**実行順の状態汚染**（§6） |
| `only for POST/GET rpc` | 3 | `?columns` 無視、mutating proc の拒否 |
| `a proc with bit and char parameters` | 2 | `character`→`character varying` の型変更 |
| `overloaded_default` | 2 | 末尾デフォルト引数つきオーバーロード |
| `ambiguous overloaded functions` | 1 | 型キャスト無しの 300 Multiple Choices |
| `works when having uppercase identifiers` | 1 | 引用識別子の関数解決（`42883`） |
| `shaping the response returned by a proc` | 2 | `can limit/filter proc results` |
| `test table valued function with filter` | 2 | 未選択列に対するフィルタ |
| `procs with TABLE return` | 1 | 単一列 TABLE のオブジェクト返却 |
| `temp_file_limit` | 1 | 500 ステータス |
| `HTTP request env vars` | 2 | `Authorization` / `app settings` |
| `defaults to status 500 if RAISE code is PT…` | 1 | |

---

## 2. 上流 PostgREST の実装（これを踏襲するのが正解）

RPC の埋め込み対応は、上流では**驚くほど単純**である。特別扱いをしていない。

### 2.1 戻り値型をテーブル名に落とす

`src/library/PostgREST/Catalog/Routine.hs:134-138`

```haskell
funcTableName :: Routine -> Maybe TableName
funcTableName proc = case pdReturnType proc of
  SetOf (Composite qi _) -> Just $ qiName qi
  Single (Composite qi _) -> Just $ qiName qi
  _ -> Nothing
```

**`SETOF` かどうかで分岐していない。** 複合型を返すなら `SETOF` でも `Single` でも
同じ「テーブル名」になる。

### 2.2 そのテーブルとして普通の読み取り計画を組む

`src/library/PostgREST/Plan.hs:238-240`

```haskell
let relIdentifier = QualifiedIdentifier pdSchema (fromMaybe pdName $ Routine.funcTableName proc)
    -- done so a set returning function can embed other relations
rPlan <- readPlan relIdentifier conf sCache apiRequest
```

`readPlan` はテーブル読み取りと**完全に同じ関数**。`select`、`order`、埋め込み、フィルタ、
`limit`/`offset`、`count` すべてここで解決される。

### 2.3 最後に `from` だけ CTE に差し替える

`src/library/PostgREST/Plan.hs:600-608`

```haskell
let
  newFrom = QualifiedIdentifier mempty sourceCTEName
  newAlias = Just (qiName $ from rPlan)
  newReadPlan = case action of
    -- the CTE for mutations/rpc is used as WITH sourceCTEName .. SELECT .. FROM sourceCTEName as alias,
    -- we use the table name as an alias so findRel can find the right relationship.
    ActDb (ActRelationMut _ _) -> rPlan{from = newFrom, fromAlias = newAlias}
    ActDb (ActRoutine _ _) -> rPlan{from = newFrom, fromAlias = newAlias}
    _ -> rPlan
```

**別名はテーブル名のまま**にする。これが `findRel` にリレーションを見つけさせる鍵。

### 2.4 まとめ

```
関数呼び出し
  → 戻り値型（Composite）をテーブル名に落とす
  → 通常の readPlan をそのテーブルに対して組む（埋め込みも普通に解決される）
  → FROM を pgrst_source CTE に差し替え、AS <テーブル名> で別名
```

これだけ。**RPC 専用の読み取り実装は存在しない。**

---

## 3. anygrest の現状構造と、その問題

anygrest は RPC 用に**別系統の実装**を持っている。ここが難所の正体。

| 関数 | 場所 | 役割 |
|---|---|---|
| `executeRead` | `src/sql/read.ts:~270` | テーブル読み取り（埋め込み・射影・ページング・カウント全部入り） |
| `readCall` | `src/sql/rpc-read.ts` | RPC 専用。射影・ページング・カウントを**自前で**組む |
| `readReturnType` | `src/sql/rpc.ts:579` | `executeRead` に `sourceQuery` を渡す**半端な橋渡し** |
| 分岐 | `src/sql/rpc.ts:357` | `setReturning && rowType` なら `readReturnType`、そうでなければ `readCall` |

上流のような「1本の読み取り計画 + FROM 差し替え」になっていない。

---

## 4. `foreign entities embedding`（7ケース / 14 failures）— 最重要

| ケース | 必要なもの |
|---|---|
| `can embed if related tables are in the exposed schema` | o2m / m2o の基本形 |
| `can embed if the related tables are in a hidden schema but exposed as views` | 関連テーブルがビュー |
| `can embed if rpc returns domain of table type` | `CREATE DOMAIN … AS test.projects` |
| `can embed an O2O relationship` | one-to-one |
| `can embed an M2M relationship table` | 中間テーブル |
| `can embed an M2M relationship table that has a parent relationship table` | 親を持つ中間テーブル |
| `cannot embed if the related table is not in the exposed schema` | `PGRST200` を返す（黙って捨てない） |

### 失敗の形

```
POST /rpc/getproject?select=id,name,client:clients(id),tasks(id)  {"id":1}
  期待: [{"id":1,"name":"Windows 7","client":{"id":1},"tasks":[{"id":1},{"id":2}]}]
  実際: 埋め込みが黙って捨てられ、素の列だけ返る
```

### 既に動いている部分

`src/sql/rpc-read.ts` は**計算リレーション**（`computedEmbed`）だけは
`select` の `kind === 'relation'` ノードに対して既に解決している。
効いていないのは**通常の FK リレーション**。

---

## 5. 前回の失敗（`feat/rpc-embed-foreign`）— 触ってはいけない箇所

**採用しない。** 参考として `wip/rpc-embed-abandoned` ブランチに保存済み。

### 何をしたか

`src/sql/rpc.ts:356-362` で、`setReturning` かつ戻り値型がテーブルに解決できる
ルーチンを**すべて `readReturnType` に迂回**させた。

```ts
if (match.fn.setReturning === true && rowType) {
  return readReturnType(database, schema, match, rowType, controls, page, { ... });
}
```

### 結果

| ビルド | failures |
|---|---:|
| ベースライン `f57e072` | **83** |
| 最初のコミット `5d99d2e` **単独** | **111** |
| `clearSelect()` 追加後 `1789eca` | 111 |

**最初のコミット単独で既に 111。** `clearSelect()` は無関係だった。

収支: **1件直して 15件壊した**（下記）。

### 破壊の診断（実測に基づく）

| # | 壊れたもの | 原因 |
|---|---|---|
| 1 | FTS（tsvector の `fts`、`phraseto_tsquery`） | FTS 式のレンダリングが**別名に依存**する。`executeRead` が `rowType.name` で `buildSelectList` を組むが、`from` はその別名の**サブクエリ**で、関数が宣言していない列を参照してしまう |
| 2 | GUC ヘッダ（`succeeds setting the headers`） | `readReturnType` は `{rows, scalar, void, single, negotiation, total}` しか返さず、`readCall` が埋めていた**レスポンスヘッダ経路**（GUC / `single`）を迂回する |
| 3 | 戻り列が関数名と同名 | `readCall` は `anygrest_rpc.<col> AS <name>` で別名を付けていたが、`readReturnType` はサブクエリを `rowType.name` で別名化するため**自己参照**になる |
| 4a | `includes total count` | `read.ts:1241-1243` が `knex.select('??.*').from(...)` に `.count({c:'*'})` を重ね `SELECT "items".*, count(*)` → **42803** |
| 4b | `returns paginated results`（Range / limit-offset） | **別原因**。`limit`/`offset` を `executeRead` のオプションとして渡すため、埋め込み計画の**内側**で窓が適用され、外側で再度絞られて `[]` になる |
| 5 | `returns single row from table` / `shaping` 系 | `pageSource` が keys 無しで `named.*` を返すため、**リレーションの既定射影**になり `{"id":2}` が `{"id":2,"body":…,"owner":…}` になる |

### 最も広い blast radius

**`src/sql/rpc.ts:356-362` の迂回分岐。**
これが 100 件以上の RpcSpec ケースが書かれている `readCall` 経路から、
すべてのテーブル返却ルーチンを黙って外した。

### 前回のエージェントの結論

> never route the whole read through `executeRead`; resolve only the embed nodes against
> `rowType` and keep `readCall`/`readReturnType`, the derived-table alias, the projection,
> the paging and the count exactly as they were.

---

## 6. 計測の注意（これを守らないと数字が嘘になる）

### 6.1 実行順による状態汚染

`a proc that returns a set` グループを**単独**で流すと 22 examples / 2 failures。
全体実行だと 9 ケース落ちる。差分の正体:

```
全体実行:    [{"id":4}]           ← id=3 が消えている
単独実行:    [{"id":3},{"id":4}]   ← 正しい
curl 直叩き: [{"id":3},{"id":4}]   ← 正しい
```

`test.items` の id=3 が別のテストに削除され、fixtures 再ロードでは戻りきらない。
`includes exact count if requested` も同様の疑い。

**対策**: グループ単独で計測し、全体の数字と突き合わせる。差分は汚染として扱う。

### 6.2 必ず fixtures を再ロードしてから計測

```powershell
cd C:\repo\wt\<worktree>
$env:SPEC_PG_CONTAINER='spec-pg'
pwsh -NoProfile -File test\postgrest-spec\load-fixtures.ps1
```

### 6.3 ケース名の集合で比較する（件数ではなく）

```powershell
wsl -e bash -c '
S=/mnt/c/repo/postgrest/dist-newstyle/build/x86_64-linux/ghc-9.10.3/postgrest-17/t/spec/build/spec/spec
cd /mnt/c/repo/postgrest
PGRST_TEST_REMOTE=http://127.0.0.1:<port> $S --match "RpcSpec" > /tmp/x.log 2>&1
grep -E "^[0-9]+ examples" /tmp/x.log
grep -E "^  [0-9]+\)" /tmp/x.log | sed "s/^  [0-9]*) //;s/pipeline mode = [a-z]*, //" | sort -u > /tmp/mine.txt
'
# ベースライン(/tmp/base.txt)と比較
comm -13 /tmp/base.txt /tmp/mine.txt   # 新規に壊れたもの ← 空でなければ不合格
```

`cd /mnt/c/repo/postgrest` は**必須**（fixtures が cwd 相対）。
各 example は pipeline off/on の **2回**走るので、failure 数はケース数の約2倍。

### 6.4 サーバ起動の罠

```powershell
cd C:\repo\wt\<worktree>
cmd /c "set DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/app&& set PORT=<port>&& npx tsx examples/postgrest-spec/server.ts > C:\repo\<name>.log 2>&1"
```

- `&&` の**前にスペースを入れてはいけない**（値に末尾空白が残り `database "app " does not exist`）
- `PGRST_DB_ANON_ROLE` は**設定しない**（既定の `postgrest_test_anonymous` が正しい。
  `Postgrest_Test_Anon` を設定すると 401 になる）
- 起動前に `netstat -ano | Select-String ':<port>.*LISTENING'` で残プロセスを確認し、
  いれば `Stop-Process -Id <pid> -Force`。**古いサーバを見て計測すると全部嘘になる**
- 計測前の健全性確認:
  `curl.exe -s -H "Accept-Profile: test" http://127.0.0.1:<port>/projects -o NUL -w "%{http_code}"`
  が **200** であること

### 6.5 ゲート

| Spec | 上限 |
|---|---:|
| **`RpcSpec`** | **83** |
| `QuerySpec` | 6 |
| `RelatedQueriesSpec` | 0 |
| `EmbedDisambiguationSpec` | 18 |
| `EmbedInnerJoinSpec` | 10 |
| `SpreadQueriesSpec` | 40 |

**各コミットで `RpcSpec` が 83 を超えたら即リバート。**

---

## 7. 再開手順

```powershell
# 1. worktree
cd C:\repo\anygrest
git fetch origin
git worktree add C:\repo\wt\rpc2 -b feat/rpc-embed-clean origin/main
cd C:\repo\wt\rpc2
cmd /c mklink /J node_modules C:\repo\anygrest\node_modules

# 2. 型チェック
npx tsc --noEmit ; npm run typecheck

# 3. サーバ（4381 など未使用ポート）
cmd /c "set DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/app&& set PORT=4381&& npx tsx examples/postgrest-spec/server.ts > C:\repo\rpc2.log 2>&1"

# 4. ベースライン更新（main を 4380 などで起動して /tmp/base.txt を作る）
```

---

## 8. 推奨アプローチ（上流に従う）

前回の失敗は「`readCall` を `executeRead` に置き換えた」こと。次は**置き換えない**。

### 原則

1. **`readCall` の射影・ページング・カウントには一切触れない。**
   壊れた 15 件はすべてここ由来。
2. **`readReturnType` への迂回分岐も触らない。**
3. 触るのは**埋め込みノードの解決とレンダリングだけ**。

### 具体的に

`src/sql/rpc-read.ts` の `readCall` 内、既に `computedEmbed` を呼んでいる箇所の隣に、
`computedEmbed` が引き取らなかった `kind === 'relation'` ノードを
既存の埋め込み計画で解決する処理を足す。

- 解決先は上流と同じく「戻り値型が指すテーブル」(`rowType`)
- 描画は `src/sql/read.ts` の既存埋め込みレンダリング（`json_agg` / `LEFT JOIN LATERAL`）を使う
- リレーションが見つからない場合は `missingRelation()` で **`PGRST200`** を投げる
  （`src/sql/read.ts:~514`）

### 上流の 3 ステップをなぞる

| 上流 | anygrest での対応先 |
|---|---|
| `funcTableName`（`Routine.hs:134`） | `src/db/schema.ts` の `rowTypeOf` / `schema.table()` |
| `readPlan relIdentifier`（`Plan.hs:238`） | `src/sql/read.ts` の埋め込み計画（既存） |
| `from = sourceCTEName`（`Plan.hs:604`） | `readCall` の `knex.from(source)`（既存） |

### 段階と計測

1. **露出スキーマの基本形（o2m + m2o）だけ**を通す → 計測 → コミット
2. **O2O** を足す → 計測 → コミット
3. **M2M 2件**を足す → 計測 → コミット
4. **ドメイン型**を足す → 計測 → コミット
5. **ビュー経由**を足す → 計測 → コミット
6. **`PGRST200` の拒否** → 計測 → コミット

各段階で `RpcSpec` 全体を計測し、**83 を超えたら即リバート**。
グループ単独計測も併用する:

```powershell
$S --match "foreign entities embedding"
```

### 最初に読むべきもの

- `src/sql/rpc-read.ts` の `readCall`（特に `computedEmbed` を呼ぶ箇所と `projection`）
- `src/sql/read.ts` の `readEntity`（埋め込みレンダリングの実装）
- `src/sql/read.ts` の `computedEmbed` / `missingRelation`
- 上流 `/mnt/c/repo/postgrest/src/library/PostgREST/Plan.hs` の `addRels` / `addRelSelects`
- 上流 `/mnt/c/repo/postgrest/test/spec/Feature/Query/RpcSpec.hs:393-470`（当該グループ）

---

## 9. 保存物

| もの | 場所 |
|---|---|
| 前回の失敗ブランチ | `wip/rpc-embed-abandoned`（`1789eca`） |
| 関連クエリのストール分 | `wip/related-queries-stalled`（`6d9e247`） |
| 埋め込みの正しい実装例 | `d206c89`（RelatedQueries、null-on-embed を `EXISTS` で実装） |
