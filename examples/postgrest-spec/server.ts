/**
 * anygrest configured like the PostgREST instance the upstream Haskell spec
 * suite expects, for the port of `postgrest/test/spec` in `test/postgrest-spec`.
 *
 * The database is the stack in `test/postgrest-spec/docker-compose.yml`
 * (PostgreSQL + PostGIS + pg-safeupdate) with `test/spec/fixtures` loaded:
 *
 *   wsl -e docker compose -p anygrest-spec \
 *     -f test/postgrest-spec/docker-compose.yml up -d
 *
 * Settings mirror `nix/tools/withTools.nix`, which is what the suite runs
 * against upstream:
 *
 *   PGRST_DB_SCHEMAS=test        -> ANYGREST_SCHEMA
 *   PGOPTIONS=-c search_path=public,test  -> the login's own search_path
 *   PGRST_DB_ANON_ROLE=postgrest_test_anonymous
 *   PGRST_JWT_SECRET             -> JWT_SECRET (`test/spec/fixtures/jwt.sql`)
 *
 * Port 4300 by default: the `examples/*` examples take 4200-4299, so the two
 * never collide.
 *
 *   DATABASE_URL=postgres://Postgrest_Test_Authenticator:postgres@127.0.0.1:5432/postgres \
 *   npm run dev:postgrest-spec
 */
import { serve } from '@hono/node-server';
import { connectDatabase, createAnygrest, parseLogLevel, type Anygrest } from 'anygrest';

const url =
  process.env.DATABASE_URL ??
  'postgres://Postgrest_Test_Authenticator:postgres@127.0.0.1:5432/postgres';

// The scheme decides the engine: PostgreSQL is what the upstream harness
// runs, the other engines are the same fixture loaded into their own schema
// (`anygrest-mysql`, `anygrest-mssql`, `anygrest-oracle` in
// `test/integration/start.sh`). `ANYGREST_SCHEMA` names the schema the
// fixture fills there (`upstream`, `dbo`, `UPSTREAM`).
const scheme = url.slice(0, url.indexOf('://'));
if (!['postgres', 'mysql', 'mariadb', 'cockroachdb', 'sqlserver', 'oracle'].includes(scheme)) {
  throw new Error(`Unsupported DATABASE_URL '${url}'. Use a postgres://, mysql://, mariadb://, cockroachdb://, sqlserver:// or oracle:// URL.`);
}
const { knex, dialect } = connectDatabase({
  client: scheme as Parameters<typeof connectDatabase>[0]['client'],
  connection: url,
});

const anygrest: Anygrest = await createAnygrest(
  { knex, dialect },
  {
    jwt: {
      // `PGRST_JWT_SECRET=` (empty) is PostgREST started without a secret: an
      // attempted auth then answers 500 PGRST300 and everything else works.
      // `baseCfg`'s `secret` (`SpecHelper.hs:152`: `reallyreallyreallyreallyverysafe`)
      // is test-harness material: the scripts under `test/postgrest-spec/`
      // (`start-worker.ps1`, `serve-spec.ps1`) and the README set `JWT_SECRET`
      // explicitly. There is no fallback here: an unset secret would otherwise
      // be the upstream suite's published key, which anyone could sign with.
      ...(process.env.PGRST_JWT_SECRET === ''
        ? {}
        : {
            secret:
              process.env.JWT_SECRET ||
              (() => {
                throw new Error(
                  'JWT_SECRET is required for the PostgREST spec server (set it to the ' +
                    "upstream suite's secret, e.g. JWT_SECRET='reallyreallyreallyreallyverysafe').",
                );
              })(),
          }),
      // `jwt-aud` (`PGRST_JWT_AUD`); a configured audience is matched against
      // the `aud` claim (`Auth/Jwt.hs:75-81`), an absent one ignores it.
      ...(process.env.JWT_AUD ? { audience: process.env.JWT_AUD } : {}),
      // `db-anon-role`; `PGRST_DB_ANON_ROLE=` (empty) is a server without one,
      // where a request carrying no token is 401 PGRST302.
      ...(process.env.PGRST_DB_ANON_ROLE === ''
        ? { anonymousRole: undefined }
        : { anonymousRole: process.env.PGRST_DB_ANON_ROLE || 'postgrest_test_anonymous' }),
      roleClaimKey: '$.role',
      // `jwt-cache-max-entries`; PostgREST caches 0 entries without the setting.
      cacheMaxEntries: Number(process.env.PGRST_JWT_CACHE_MAX_ENTRIES ?? 0),
      // The legacy `jwt.required: false` answers 200 to a token that cannot be
      // verified, while PostgREST answers PGRST301/PGRST303 (`AuthSpec.hs`), so
      // the spec server keeps PostgREST's strict answer: a tokenless request
      // still runs as `db-anon-role` without it.
    },
    // `server-cors-allowed-origins` (`PGRST_SERVER_CORS_ALLOWED_ORIGINS`); an
    // empty list allows any origin with `*` (`Cors.hs`).
    ...(process.env.PGRST_SERVER_CORS_ALLOWED_ORIGINS
      ? {
          cors: {
            allowedOrigins: process.env.PGRST_SERVER_CORS_ALLOWED_ORIGINS
              .split(',')
              .map((origin) => origin.trim())
              .filter((origin) => origin !== ''),
          },
        }
      : {}),
    // `client-error-verbosity` (`PGRST_CLIENT_ERROR_VERBOSITY`); the spec suite
    // expects PostgREST's default (`verbose`), while anygrest's own default is
    // `minimal`, so the example keeps `verbose` unless the env overrides it.
    clientErrorVerbosity: (process.env.PGRST_CLIENT_ERROR_VERBOSITY ?? 'verbose') as NonNullable<
      Parameters<typeof createAnygrest>[1]
    >['clientErrorVerbosity'],
    // `server-timing-enabled`, on unless turned off.
    ...(process.env.PGRST_SERVER_TIMING === 'false' ? { serverTiming: false } : {}),
    // `server-trace-header` (`PGRST_SERVER_TRACE_HEADER`); `ObservabilitySpec`
    // starts the server with `X-Request-Id`, every other spec without one.
    ...(process.env.PGRST_SERVER_TRACE_HEADER ? { traceHeader: process.env.PGRST_SERVER_TRACE_HEADER } : {}),
    // `log-level`: the spec helper runs PostgREST at `crit` so its stdout stays
    // the spec's own output (`SpecHelper.hs:183` `configLogLevel = LogCrit`).
    logLevel: parseLogLevel(process.env.ANYGREST_LOG_LEVEL ?? 'crit'),
    // `debug` prints a request's failed statement and its driver error to
    // stderr (the spec runs at `crit`, which keeps the log to the spec's own
    // output); off unless asked, like `src/server.ts` (`ANYGREST_DEBUG`).
    ...(process.env.ANYGREST_DEBUG === 'true' ? { debug: true } : {}),
    // `db-tx-rollback-all`: every request's transaction is rolled back unless
    // it asked to commit (`MainTx.hs` `rollbackRequested`), which is how the
    // suite runs a write spec without the fixtures drifting.
    ...(process.env.PGRST_DB_TX_ROLLBACK_ALL === 'true' ? { txRollbackAll: true } : {}),
    // `db-tx-allow-override`: off, `Prefer: tx=` is ignored (`Preferences.hs`
    // `fromHeaders`). `RollbackDisallowedSpec` and `RollbackForcedSpec` run it so.
    ...(process.env.PGRST_DB_TX_ALLOW_OVERRIDE === 'false' ? { txAllowOverride: false } : {}),
    // `db-schemas`: the schema `/` and `Accept-Profile` address. It also becomes
    // the transaction's `search_path` (`db-schemas` + `db-extra-search-path`),
    // which is why statements must not quote the schema into the relation name
    // (`"test"."authors"` would bypass the role swap PostgREST relies on).
    // `db-schemas` + `db-extra-search-path`. Upstream's `baseCfg` sets
    // `configDbExtraSearchPath = []` and supplies `public` through the login
    // role's `PGOPTIONS`, so an extra path is opt-in here: `QuerySpec` asserts
    // that a `public` extension operator is unreachable without one
    // ("cannot use ltree(in public schema) extension operators if no extra
    // search path added"). Set `ANYGREST_EXTRA_SEARCH_PATH=public` for the
    // spec server when public types have to resolve.
    context: {
      schema: process.env.ANYGREST_SCHEMA ?? 'test',
      extraSearchPath: (process.env.ANYGREST_EXTRA_SEARCH_PATH ?? '')
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name !== ''),
      // `configAppSettings` (`SpecHelper.hs:153`): every request's transaction
      // writes these, so a routine reads them with `current_setting`.
      appSettings: {
        'app.settings.app_host': 'localhost',
        'app.settings.external_api_secret': '0123456789abcdef',
      },
    },
    // `db-pre-request`; the suite sets it per spec (`test.load_safeupdate`).
    preRequest: process.env.ANYGREST_PRE_REQUEST,
    // `url-use-legacy-target-names` (`Plan.hs:1094-1108`): `specLegacyTargetNames`
    // runs the suite with it off.
    urlUseLegacyTargetNames: process.env.PGRST_URL_USE_LEGACY_TARGET_NAMES !== 'false',
    // `baseCfg` leaves `configDbMaxRows` unset (`SpecHelper.hs:161`), so the
    // default server is uncapped; `QueryLimitedSpec` is the only entry that
    // caps it, and `spec.sh` gives that one its own server.
    maxRows: process.env.MAX_ROWS === undefined ? undefined : Number(process.env.MAX_ROWS),
    // `AggregateFunctionsSpec` runs with `db-aggregates-enabled` on; only its
    // "disallowed" half asserts the default, so the flag defaults to on here.
    dbAggregates: process.env.DB_AGGREGATES_ENABLED !== 'false',
    // `db-plan-enabled` is off by default (as in PostgREST). PlanSpec
    // registers its own server with it on; the shared spec server is started
    // with `DB_PLAN_ENABLED=true` when the plan specs are run.
    ...(process.env.DB_PLAN_ENABLED === 'true' ? { dbPlanEnabled: true } : {}),
    // The PostgREST spec suite expects `GET /` to serve the document by
    // default; anygrest turns it off unless asked for.
    openapi: true,
    // `openapi-mode`, `db-root-spec`, `openapi-server-proxy-uri` and
    // `openapi-security-active` are per-spec settings upstream; the remote
    // suite cannot reload them, so each is measured with its own server start
    // (`DisabledOpenApiSpec`, `RootSpec`, `ProxySpec`, `SecurityOpenApiSpec`).
    ...(process.env.PGRST_OPENAPI_MODE ? { openApiMode: process.env.PGRST_OPENAPI_MODE as 'follow-privileges' | 'ignore-privileges' | 'disabled' } : {}),
    ...(process.env.PGRST_DB_ROOT_SPEC ? { rootSpec: process.env.PGRST_DB_ROOT_SPEC } : {}),
    ...(process.env.PGRST_OPENAPI_SERVER_PROXY_URI ? { openApiServerProxyUri: process.env.PGRST_OPENAPI_SERVER_PROXY_URI } : {}),
    ...(process.env.PGRST_OPENAPI_SECURITY_ACTIVE === 'true' ? { openApiSecurityActive: true } : {}),
    // `PGRST_OPENAPI_VERSION` is not an upstream setting: the suite asserts the
    // documentation URL of the release it was built for (`Version.hs`
    // `docsVersion`), which is `latest` for the `17` pre-release it ships as.
    ...(process.env.PGRST_OPENAPI_VERSION ? { openApiVersion: process.env.PGRST_OPENAPI_VERSION } : {}),
  },
);

const port = Number(process.env.PORT ?? 4300);
serve({ fetch: anygrest.fetch, port }, (info) => {
  console.log(`anygrest (${dialect}, schema ${anygrest.schemaName}) on http://localhost:${info.port}`);
  console.log('  anon: curl "http://localhost:%d/authors?select=id,name"', info.port);
});

export { anygrest };
