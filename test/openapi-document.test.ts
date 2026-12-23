/**
 * The OpenAPI document's own builders: the Swagger types of columns and
 * routine arguments, the routine path items, the proxy/version/security
 * options, the schema comments and the MariaDB privilege catalog.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Knex } from 'knex';
import {
  OpenApiCache,
  buildOpenApi,
  emptySchema,
  loadOpenApiMeta,
  normalizedRootSpec,
  openApiCacheKey,
  openApiDisabled,
  openApiModeOf,
  runRootSpec,
  versionParts,
  visibleSchema,
  type OpenApiMeta,
} from '../src/openapi.ts';
import type { AnygrestOptions } from '../src/app.ts';
import type { Dialect } from '../src/db/knex.ts';
import { SchemaCache, type ColumnMeta, type FunctionMeta, type RelationMeta, type TableMeta } from '../src/db/schema.ts';

type Doc = Record<string, unknown> & {
  info: { title: string; description: string; version: string };
  externalDocs: { url: string };
  host: string;
  basePath: string;
  schemes: string[];
  paths: Record<string, Record<string, unknown>>;
  definitions: Record<string, { properties?: Record<string, Record<string, unknown>>; required?: string[]; description?: string }>;
  parameters: Record<string, Record<string, unknown>>;
  securityDefinitions?: Record<string, unknown>;
  security?: unknown[];
};

function column(name: string, overrides: Partial<ColumnMeta> = {}): ColumnMeta {
  return {
    name,
    dataType: 'text',
    nullable: true,
    defaultValue: null,
    isGenerated: false,
    isPrimaryKey: false,
    isUnique: false,
    foreignKey: null,
    ...overrides,
  };
}

function table(name: string, columns: ColumnMeta[], overrides: Partial<TableMeta> = {}): TableMeta {
  return {
    name,
    columns,
    primaryKey: columns.filter((entry) => entry.isPrimaryKey).map((entry) => entry.name),
    forward: [],
    reverse: [],
    ...overrides,
  };
}

function fn(overrides: Partial<FunctionMeta> & Pick<FunctionMeta, 'name'>): FunctionMeta {
  return {
    arguments: [],
    returnType: 'integer',
    setReturning: false,
    composite: false,
    volatile: false,
    variadic: false,
    hasDefaults: false,
    requiredCount: 0,
    ...overrides,
  };
}

function cacheWith(
  tables: TableMeta[],
  functions: FunctionMeta[] = [],
  dialectName = 'postgres',
): SchemaCache {
  const tableMap = new Map(tables.map((entry) => [entry.name, entry]));
  const functionMap = new Map<string, FunctionMeta[]>();
  for (const routine of functions) {
    const key = routine.name.toLowerCase();
    functionMap.set(key, [...(functionMap.get(key) ?? []), routine]);
  }
  return new SchemaCache(null, 'postgres', tableMap, functionMap, 'public', new Map(), dialectName as never);
}

function fakeKnex(respond: (sql: string, bindings?: unknown[]) => unknown): Knex {
  const knex = {
    raw: async (sql: string, bindings?: unknown[]) => respond(sql, bindings),
    transaction: async (work: (trx: unknown) => Promise<unknown>) => work(knex),
  };
  return knex as unknown as Knex;
}

const ADDRESS = { host: 'db.internal', port: 4321 };

function build(schema: SchemaCache, meta: OpenApiMeta | null = null, options = {}): Doc {
  return buildOpenApi(schema, meta, options, ADDRESS) as unknown as Doc;
}

function metaOf(over: Partial<OpenApiMeta> = {}): OpenApiMeta {
  return {
    schemaDescription: null,
    tableComments: new Map(),
    columnComments: new Map(),
    functionComments: new Map(),
    ...over,
  };
}

describe('openapi option helpers', () => {
  it('answers PGRST126 for the disabled root', () => {
    const error = openApiDisabled();
    assert.equal(error.status, 404);
    assert.equal(error.code, 'PGRST126');
    assert.equal(error.message, 'Root endpoint metadata is disabled');
  });

  it('treats a blank db-root-spec as unset', () => {
    assert.equal(normalizedRootSpec(undefined), null);
    assert.equal(normalizedRootSpec('   '), null);
    assert.equal(normalizedRootSpec(' root '), 'root');
  });

  it('normalizes the openapi-mode values', () => {
    assert.equal(openApiModeOf('ignore-privileges'), 'ignore-privileges');
    assert.equal(openApiModeOf(' IgnorePriv '), 'ignore-privileges');
    assert.equal(openApiModeOf('disabled'), 'disabled');
    assert.equal(openApiModeOf('something-else'), 'follow-privileges');
    assert.equal(openApiModeOf(undefined), 'follow-privileges');
  });

  it('splits a version into its pretty and docs forms', () => {
    assert.deepEqual(versionParts('17'), { pretty: '17 (pre-release)', docs: 'latest' });
    assert.deepEqual(versionParts('12.1.0'), { pretty: '12.1', docs: 'v12' });
    assert.deepEqual(versionParts('0.8.11'), { pretty: '0.8', docs: 'v0' });
  });

  it('keys cached documents by mode, schema, content and role', () => {
    const cache = cacheWith([table('posts', [column('id')])]);
    const key = openApiCacheKey(cache, 'admin', 'follow-privileges');
    assert.equal(key, openApiCacheKey(cache, 'admin', 'follow-privileges'));
    assert.notEqual(key, openApiCacheKey(cache, 'reader', 'follow-privileges'));
    assert.notEqual(key, openApiCacheKey(cache, 'admin', 'ignore-privileges'));
    const cached = new OpenApiCache(2);
    cached.set(key, { ok: true });
    assert.deepEqual(cached.get(key), { ok: true });
    assert.equal(cached.get('missing'), undefined);
    cached.clear();
    assert.equal(cached.size, 0);
  });
});

describe('buildOpenApi: column schemas', () => {
  const columns = [
    column('id', { dataType: 'integer', nullable: false, isPrimaryKey: true }),
    column('small', { dataType: 'smallint' }),
    column('big', { dataType: 'bigint' }),
    column('flag', { dataType: 'boolean' }),
    column('amount', { dataType: 'numeric' }),
    column('ratio', { dataType: 'real' }),
    column('precise', { dataType: 'double precision' }),
    column('name', { dataType: 'character varying' }),
    column('fixed', { dataType: 'character' }),
    column('doc', { dataType: 'json' }),
    column('payload', { dataType: 'jsonb' }),
    column('tags', { dataType: 'text[]' }),
    column('ids', { dataType: 'integer[]' }),
    column('jsons', { dataType: 'json[]' }),
    column('code', { dataType: 'character(3)' }),
    column('short', { dataType: 'character varying(64)' }),
    column('mood', { dataType: 'mood', enumLabels: ['happy', 'sad'] }),
    column('domain_col', { dataType: 'my_domain', formatType: 'integer' }),
    column('label', { dataType: 'text', defaultValue: "'hello'::text" }),
    column('count', { dataType: 'integer', defaultValue: '5' }),
    column('seq', { dataType: 'integer', defaultValue: "nextval('posts_id_seq'::regclass)" }),
    column('broken', { dataType: 'text', defaultValue: "'a\"b'::text" }),
  ];

  it('maps every PostgreSQL type to its Swagger type, format and items', () => {
    const doc = build(cacheWith([table('posts', columns)]));
    const properties = doc.definitions.posts!.properties!;
    const of = (name: string) => properties[name]!;
    assert.equal(of('id').type, 'integer');
    assert.equal(of('id').format, 'int32');
    assert.equal(of('small').format, 'int32');
    assert.equal(of('big').format, 'int64');
    assert.equal(of('flag').type, 'boolean');
    assert.equal(of('amount').type, 'number');
    assert.equal(of('ratio').type, 'number');
    assert.equal(of('precise').type, 'number');
    assert.equal(of('name').type, 'string');
    assert.equal(of('fixed').type, 'string');
    assert.equal(of('doc').type, undefined);
    assert.equal(of('payload').type, undefined);
    assert.equal(of('tags').type, 'array');
    assert.deepEqual(of('tags').items, { type: 'string' });
    assert.equal(of('ids').type, 'array');
    assert.deepEqual(of('ids').items, { type: 'integer' });
    // An array of an untyped type has no element type to name.
    assert.deepEqual(of('jsons').items, {});
    assert.equal(of('code').maxLength, 3);
    assert.equal(of('code').format, 'character');
    assert.equal(of('short').format, 'character varying');
    assert.deepEqual(of('mood').enum, ['happy', 'sad']);
    // The nominal format type wins over the domain name.
    assert.equal(of('domain_col').type, 'integer');
    assert.equal(of('domain_col').format, 'int32');
  });

  it('renders a default only when it is JSON', () => {
    const doc = build(cacheWith([table('posts', columns)]));
    const properties = doc.definitions.posts!.properties!;
    assert.equal(properties.label!.default, 'hello');
    assert.equal(properties.count!.default, 5);
    // `nextval(...)` and an unbalanced quote are not JSON literals.
    assert.equal('default' in properties.seq!, false);
    assert.equal('default' in properties.broken!, false);
  });

  it('notes the primary key and the foreign key in the column description', () => {
    const forward: RelationMeta = {
      name: 'posts_client_id_fkey',
      sourceTable: 'posts',
      sourceColumn: 'client_id',
      targetTable: 'clients',
      targetColumn: 'id',
      cardinality: 'many',
    };
    const posts = table(
      'posts',
      [
        column('id', { dataType: 'integer', nullable: false, isPrimaryKey: true }),
        column('client_id', { dataType: 'integer' }),
      ],
      { forward: [forward] },
    );
    const clients = table('clients', [column('id', { dataType: 'integer', nullable: false, isPrimaryKey: true })]);
    const meta = metaOf({
      columnComments: new Map([['posts.id', 'the key'], ['posts.client_id', 'who owns it']]),
    });
    const doc = build(cacheWith([posts, clients]), meta);
    const properties = doc.definitions.posts!.properties!;
    assert.equal(
      properties.id!.description,
      'the key\n\nNote:\nThis is a Primary Key.<pk/>',
    );
    assert.equal(
      properties.client_id!.description,
      'who owns it\n\nNote:\nThis is a Foreign Key to `clients.id`.<fk table=\'clients\' column=\'id\'/>',
    );
    assert.deepEqual(doc.definitions.posts!.required, ['id']);
    // The row filter parameter carries the bare comment, without the notes.
    assert.equal(doc.parameters['rowFilter.posts.id']!.description, 'the key');
    assert.equal(doc.parameters['rowFilter.posts.client_id']!.description, 'who owns it');
    assert.equal(doc.parameters['body.posts']!.in, 'body');
  });

  it('leaves out required when no column is not-null, like a view', () => {
    const view = table('post_view', [column('id')], { kind: 'view', readOnly: true });
    const doc = build(cacheWith([view]));
    assert.equal('required' in doc.definitions.post_view!, false);
    const item = doc.paths['/post_view']!;
    assert.ok('get' in item);
    assert.equal('post' in item, false);
    assert.equal('patch' in item, false);
    assert.equal('delete' in item, false);
  });
});

describe('buildOpenApi: table path items', () => {
  it('lists the write methods of a writable table and only GET for one that is not', () => {
    const posts = table('posts', [column('id', { dataType: 'integer', nullable: false, isPrimaryKey: true })]);
    const doc = build(cacheWith([posts]));
    const item = doc.paths['/posts']!;
    assert.ok('get' in item && 'post' in item && 'patch' in item && 'delete' in item);

    // `makePathItem` asks whether the relation is writable at all: any one
    // write capability lists the three write methods together.
    const partial = table('logs', [column('id')], { insertable: false, updatable: true, deletable: false });
    const logs = build(cacheWith([partial])).paths['/logs']!;
    assert.ok('post' in logs && 'patch' in logs && 'delete' in logs);

    const frozen = table('frozen', [column('id')], { insertable: false, updatable: false, deletable: false });
    assert.equal('post' in build(cacheWith([frozen])).paths['/frozen']!, false);

    const readOnly = table('ro', [column('id')], { readOnly: true });
    assert.equal('post' in build(cacheWith([readOnly])).paths['/ro']!, false);
  });

  it('summarizes a table comment as its first line and the rest as the description', () => {
    const posts = table('posts', [column('id')]);
    const meta = metaOf({
      tableComments: new Map([['posts', 'The posts\r\n\r\nMore about posts']]),
      schemaDescription: 'My API\n\nThe description',
    });
    const doc = build(cacheWith([posts]), meta);
    const get = doc.paths['/posts']!.get as { summary: string; description?: string };
    assert.equal(get.summary, 'The posts');
    assert.equal(get.description, 'More about posts');
    assert.equal(doc.definitions.posts!.description, 'The posts\n\nMore about posts');
    assert.equal(doc.info.title, 'My API');
    assert.equal(doc.info.description, 'The description');
  });

  it('only lists GET when the engine reports every write capability as false', () => {
    const frozen = table('frozen', [column('id')], { insertable: false, updatable: false, deletable: false });
    const frozenItem = build(cacheWith([frozen])).paths['/frozen']!;
    assert.ok('get' in frozenItem);
    assert.equal('post' in frozenItem, false);
    assert.equal('patch' in frozenItem, false);
    assert.equal('delete' in frozenItem, false);

    // Capabilities left undefined count as writable.
    const unknown = table('unknown', [column('id')], { insertable: false, updatable: false });
    assert.ok('post' in build(cacheWith([unknown])).paths['/unknown']!);
  });

  it('ignores a foreign key that spans several columns', () => {
    const composite: RelationMeta = {
      name: 'posts_pair_fkey',
      sourceTable: 'posts',
      sourceColumn: 'client_id',
      targetTable: 'clients',
      targetColumn: 'id',
      cardinality: 'many',
      columns: [
        { column: 'client_id', foreignColumn: 'id' },
        { column: 'tenant_id', foreignColumn: 'tenant_id' },
      ],
    };
    const posts = table('posts', [column('client_id', { dataType: 'integer' })], { forward: [composite] });
    const doc = build(cacheWith([posts, table('clients', [column('id', { dataType: 'integer' })])]));
    assert.equal('description' in doc.definitions.posts!.properties!.client_id!, false);
  });

  it('prefers the foreign key whose target is a table over one to a view', () => {
    const relation = (name: string, targetTable: string): RelationMeta => ({
      name,
      sourceTable: 'posts',
      sourceColumn: 'client_id',
      targetTable,
      targetColumn: 'id',
      cardinality: 'many',
    });
    const posts = table('posts', [column('client_id', { dataType: 'integer' })], {
      forward: [relation('to_view', 'clients_view'), relation('to_table', 'clients')],
    });
    const clients = table('clients', [column('id', { dataType: 'integer' })]);
    const clientsView = table('clients_view', [column('id', { dataType: 'integer' })], { kind: 'view' });
    const doc = build(cacheWith([posts, clients, clientsView]));
    assert.match(
      doc.definitions.posts!.properties!.client_id!.description as string,
      /This is a Foreign Key to `clients\.id`/,
    );
  });

  it('keeps a single-line comment as the summary only', () => {
    const posts = table('posts', [column('id')]);
    const doc = build(cacheWith([posts]), metaOf({ tableComments: new Map([['posts', 'Just a summary']]) }));
    const get = doc.paths['/posts']!.get as { summary: string; description?: string };
    assert.equal(get.summary, 'Just a summary');
    assert.equal(get.description, undefined);
  });
});

describe('buildOpenApi: routine path items', () => {
  it('describes a non-volatile routine with GET and POST', () => {
    const routine = fn({
      name: 'add',
      arguments: [
        { name: 'a', type: 'integer' },
        { name: 'b', type: 'integer' },
        { name: null, type: 'integer' },
        { name: 'extra', type: 'text' },
        { name: 'opts', type: 'json' },
      ],
      requiredCount: 2,
    });
    const doc = build(cacheWith([], [routine]), metaOf({ functionComments: new Map([['add', 'Adds\nAdds numbers']]) }));
    const item = doc.paths['/rpc/add']!;
    const get = item.get as { parameters: Record<string, unknown>[]; summary: string; description?: string };
    const post = item.post as { parameters: Record<string, unknown>[] };
    assert.equal(get.summary, 'Adds');
    assert.equal(get.description, 'Adds numbers');
    assert.deepEqual(
      get.parameters.map((param) => [param.name, param.required, param.in, param.type, param.format]),
      [
        ['a', true, 'query', 'integer', 'int32'],
        ['b', true, 'query', 'integer', 'int32'],
        ['extra', false, 'query', 'string', 'text'],
        // An untyped argument travels as a string.
        ['opts', false, 'query', 'string', 'json'],
      ],
    );
    const args = post.parameters[0] as { name: string; schema: Record<string, unknown> };
    assert.equal(args.name, 'args');
    assert.deepEqual(args.schema, {
      type: 'object',
      required: ['a', 'b'],
      properties: {
        a: { type: 'integer', format: 'int32' },
        b: { type: 'integer', format: 'int32' },
        extra: { type: 'string', format: 'text' },
        opts: { format: 'json' },
      },
      description: 'Adds\nAdds numbers',
    });
  });

  it('describes a volatile routine with POST only', () => {
    const routine = fn({ name: 'bump', volatile: true, arguments: [], requiredCount: 0 });
    const doc = build(cacheWith([], [routine]));
    const item = doc.paths['/rpc/bump']!;
    assert.equal('get' in item, false);
    const post = item.post as { parameters: Record<string, unknown>[] };
    assert.deepEqual(post.parameters[0], { name: 'args', required: true, in: 'body', schema: { type: 'object' } });
  });

  it('drops the served schema qualifier from an argument type', () => {
    const routine = fn({
      name: 'pick',
      arguments: [
        { name: 'mood', type: 'public.mood' },
        { name: 'tags', type: 'public.text[]' },
        { name: 'counts', type: 'integer[]' },
        { name: 'other', type: 'other.mood' },
      ],
      requiredCount: 0,
    });
    const doc = build(cacheWith([], [routine]));
    const post = doc.paths['/rpc/pick']!.post as { parameters: Record<string, unknown>[] };
    const schema = (post.parameters[0] as { schema: { properties: Record<string, Record<string, unknown>> } }).schema;
    assert.equal(schema.properties.mood!.type, 'string');
    assert.equal(schema.properties.mood!.format, 'mood');
    assert.deepEqual(schema.properties.tags!.items, { type: 'string' });
    assert.equal(schema.properties.counts!.type, 'array');
    assert.equal(schema.properties.counts!.format, 'integer[]');
    // A qualifier of another schema is part of the type name.
    assert.equal(schema.properties.other!.format, 'other.mood');
    const get = doc.paths['/rpc/pick']!.get as { parameters: Record<string, unknown>[] };
    assert.deepEqual(
      get.parameters.map((param) => [param.name, param.type, param.format]),
      [
        ['mood', 'string', 'mood'],
        ['tags', 'string', 'text[]'],
        ['counts', 'string', 'integer[]'],
        ['other', 'string', 'other.mood'],
      ],
    );
  });

  it('gives a variadic argument collectionFormat multi with its element type', () => {
    const routine = fn({
      name: 'sum',
      arguments: [
        { name: 'factor', type: 'integer' },
        { name: 'values', type: 'integer[]' },
      ],
      variadic: true,
      requiredCount: 1,
    });
    const doc = build(cacheWith([], [routine]));
    const item = doc.paths['/rpc/sum']!;
    const get = item.get as { parameters: Record<string, unknown>[] };
    assert.deepEqual(get.parameters[1], {
      name: 'values',
      required: false,
      collectionFormat: 'multi',
      in: 'query',
      items: { type: 'integer', format: 'int32' },
      type: 'array',
    });
    const post = item.post as { parameters: Record<string, unknown>[] };
    const schema = (post.parameters[0] as { schema: { properties: Record<string, Record<string, unknown>>; required?: unknown } }).schema;
    // A variadic parameter's items are the array type itself.
    assert.deepEqual(schema.properties.values!.items, { type: 'array' });
    assert.deepEqual(schema.required, ['factor']);
  });

  it('names an untyped variadic element as a string and an array element as its own type', () => {
    const untyped = fn({
      name: 'collect',
      arguments: [{ name: 'values', type: 'json[]' }],
      variadic: true,
      requiredCount: 0,
    });
    const untypedDoc = build(cacheWith([], [untyped]));
    const untypedGet = untypedDoc.paths['/rpc/collect']!.get as { parameters: Record<string, unknown>[] };
    // The format is the element's (`typeFromArray`), not the array's.
    assert.deepEqual(untypedGet.parameters[0]!.items, { type: 'string', format: 'json' });
    const untypedPost = untypedDoc.paths['/rpc/collect']!.post as { parameters: Record<string, unknown>[] };
    const untypedSchema = (untypedPost.parameters[0] as { schema: { properties: Record<string, unknown> } }).schema;
    // `makePropertyItems` sees the array's element as an array too.
    assert.deepEqual(untypedSchema.properties.values, {
      type: 'array',
      items: { type: 'array' },
      format: 'json[]',
    });

    const nested = fn({
      name: 'flatten',
      arguments: [{ name: 'values', type: 'integer[][]' }],
      variadic: true,
      requiredCount: 0,
    });
    const nestedDoc = build(cacheWith([], [nested]));
    const nestedGet = nestedDoc.paths['/rpc/flatten']!.get as { parameters: Record<string, unknown>[] };
    assert.deepEqual(nestedGet.parameters[0]!.items, { type: 'array', format: 'integer[]' });
  });

  it('lists a routine under the tables allowlist function too', () => {
    const posts = table('posts', [column('id')]);
    const secrets = table('secrets', [column('id')]);
    const doc = build(cacheWith([posts, secrets]), null, {
      tables: (candidate: TableMeta) => candidate.name === 'posts',
    });
    assert.deepEqual(Object.keys(doc.definitions), ['posts']);
    assert.equal('/secrets' in doc.paths, false);
    assert.equal('/posts' in doc.paths, true);

    const listed = build(cacheWith([posts, secrets]), null, { tables: ['secrets'] });
    assert.deepEqual(Object.keys(listed.definitions), ['secrets']);
  });
});

describe('buildOpenApi: document options', () => {
  const schema = cacheWith([table('posts', [column('id')])]);

  it('uses the server address when no proxy is configured', () => {
    const doc = build(schema);
    assert.equal(doc.host, 'db.internal:4321');
    assert.equal(doc.basePath, '/');
    assert.deepEqual(doc.schemes, ['http']);
    assert.equal(doc.swagger, '2.0');
    assert.equal(doc.info.title, 'PostgREST API');
    assert.equal(doc.info.description, 'This is a dynamic API generated by PostgREST');
    // NOTE: `buildOpenApi` prefixes `version.docs` with another `v`, and
    // `versionParts` already returns `v0`, so the URL spells `vv0`.
    assert.equal(doc.externalDocs.url, 'https://postgrest.org/en/vv0/references/api.html');
  });

  it('takes host, base path and scheme from the proxy URI', () => {
    const https = build(schema, null, { openApiServerProxyUri: 'https://proxy.example:8443/api/v1' });
    assert.equal(https.host, 'proxy.example:8443');
    assert.equal(https.basePath, '/api/v1');
    assert.deepEqual(https.schemes, ['https']);

    const http = build(schema, null, { openApiServerProxyUri: 'http://proxy.example' });
    assert.equal(http.host, 'proxy.example:80');
    assert.equal(http.basePath, '/');
    assert.deepEqual(http.schemes, ['http']);

    // A non-HTTP scheme defaults to port 443 and has no path.
    const other = build(schema, null, { openApiServerProxyUri: 'ftp://proxy.example' });
    assert.equal(other.host, 'proxy.example:443');
    assert.equal(other.basePath, '/');
    assert.deepEqual(other.schemes, ['https']);

    // A malformed URI falls back to this server's own address.
    const malformed = build(schema, null, { openApiServerProxyUri: '::not a uri' });
    assert.equal(malformed.host, 'db.internal:4321');
  });

  it('reports the configured version, title and description', () => {
    const doc = build(schema, null, {
      openApiVersion: '10.2.3',
      openApiTitle: 'My API',
      openApiDescription: 'My description',
    });
    assert.equal(doc.info.version, '10.2');
    assert.equal(doc.info.title, 'My API');
    assert.equal(doc.info.description, 'My description');
    // NOTE: see the `vv0` note above: the docs version carries its own `v`.
    assert.equal(doc.externalDocs.url, 'https://postgrest.org/en/vv10/references/api.html');

    const preRelease = build(schema, null, { openApiVersion: '17' });
    assert.equal(preRelease.info.version, '17 (pre-release)');
    assert.equal(preRelease.externalDocs.url, 'https://postgrest.org/en/latest/references/api.html');
  });

  it('names the JWT security definition when security is active', () => {
    const doc = build(schema, null, { openApiSecurityActive: true });
    assert.deepEqual(doc.security, [{ JWT: [] }]);
    assert.deepEqual(doc.securityDefinitions, {
      JWT: {
        type: 'apiKey',
        name: 'Authorization',
        in: 'header',
        description: 'Add the token prepending "Bearer " (without quotes) to it',
      },
    });
    assert.equal('security' in build(schema), false);
  });

  it('takes the title from the schema comment and falls back for an empty one', () => {
    const titled = build(schema, metaOf({ schemaDescription: 'Schema title' }));
    assert.equal(titled.info.title, 'Schema title');
    assert.equal(titled.info.description, 'This is a dynamic API generated by PostgREST');

    const blank = build(schema, metaOf({ schemaDescription: '' }));
    assert.equal(blank.info.title, 'PostgREST API');
    assert.equal(blank.info.description, 'This is a dynamic API generated by PostgREST');
  });
});

describe('loadOpenApiMeta', () => {
  const schema = cacheWith([table('posts', [column('id')])], [], 'postgres');

  it('reads the schema, relation, column and routine comments', async () => {
    const knex = fakeKnex((sql) => {
      if (sql.includes('obj_description(n.oid')) return { rows: [{ description: 'Schema comment' }] };
      if (sql.includes('col_description')) {
        return { rows: [{ table: 'posts', name: 'id', comment: 'the id' }, { table: 'posts', name: 'label' }] };
      }
      if (sql.includes('pg_proc')) return { rows: [{ name: 'render', comment: 'renders' }] };
      if (sql.includes('relkind')) return { rows: [{ name: 'posts', comment: 'the posts' }] };
      return [];
    });
    const meta = await loadOpenApiMeta({ knex, dialectName: 'postgres' }, schema);
    assert.ok(meta);
    assert.equal(meta.schemaDescription, 'Schema comment');
    assert.equal(meta.tableComments.get('posts'), 'the posts');
    assert.equal(meta.columnComments.get('posts.id'), 'the id');
    assert.equal(meta.columnComments.get('posts.label'), '');
    assert.equal(meta.functionComments.get('render'), 'renders');
  });

  it('treats a missing relation or routine comment as an empty string', async () => {
    const knex = fakeKnex((sql) => {
      if (sql.includes('obj_description(n.oid')) return { rows: [] };
      if (sql.includes('col_description')) return { rows: [] };
      if (sql.includes('pg_proc')) return { rows: [{ name: 'render' }] };
      if (sql.includes('relkind')) return { rows: [{ name: 'posts' }] };
      return [];
    });
    const meta = await loadOpenApiMeta({ knex, dialectName: 'postgres' }, schema);
    assert.equal(meta?.tableComments.get('posts'), '');
    assert.equal(meta?.functionComments.get('render'), '');
  });

  it('treats a result without rows as an empty catalog', async () => {
    const knex = fakeKnex((sql) => (sql.includes('obj_description(n.oid') ? { rows: [{ description: 'Schema' }] } : {}));
    const meta = await loadOpenApiMeta({ knex, dialectName: 'postgres' }, schema);
    assert.equal(meta?.schemaDescription, 'Schema');
    assert.equal(meta?.tableComments.size, 0);
    assert.equal(meta?.functionComments.size, 0);
  });

  it('reads a plain row array and a missing schema description', async () => {
    const knex = fakeKnex((sql) => (sql.includes('obj_description(n.oid') ? [{ description: null }] : []));
    const meta = await loadOpenApiMeta({ knex, dialect: 'postgres' }, schema);
    assert.ok(meta);
    assert.equal(meta.schemaDescription, null);
    assert.equal(meta.tableComments.size, 0);
  });

  it('stringifies a numeric description', async () => {
    const knex = fakeKnex((sql) => (sql.includes('obj_description(n.oid') ? { rows: [{ description: 42 }] } : { rows: [] }));
    const meta = await loadOpenApiMeta({ knex, dialectName: 'cockroachdb' }, schema);
    assert.equal(meta?.schemaDescription, '42');
  });

  it('answers null on an engine without comments and when the query fails', async () => {
    const mustNotRun = fakeKnex(() => {
      throw new Error('must not be called');
    });
    assert.equal(await loadOpenApiMeta({ knex: mustNotRun }, cacheWith([], [], 'sqlite')), null);

    const failing = fakeKnex(() => {
      throw new Error('catalog denied');
    });
    assert.equal(await loadOpenApiMeta({ knex: failing, dialectName: 'postgres' }, schema), null);
  });
});

describe('visibleSchema: MariaDB SHOW GRANTS', () => {
  const run = (cache: SchemaCache, knex: Knex) =>
    visibleSchema({ knex }, cache, 'follow-privileges', async (work) => work({ knex }));

  const tables = () => [
    table('posts', [column('id')]),
    table('secrets', [column('id')]),
    table('extra', [column('id')]),
  ];
  const routines = () => [fn({ name: 'render' }), fn({ name: 'other' }), fn({ name: 'hidden' })];

  it('keeps the tables and functions the login and its roles were granted', async () => {
    const cache = cacheWith(tables(), routines(), 'mariadb');
    const grants = [
      { Grants: 'GRANT SELECT, INSERT ON `app`.`posts` TO `u`@`%`' },
      { Grants: 'GRANT SELECT ON `app`.`secrets` TO `role1`' },
      { Grants: 'GRANT SELECT ON `other`.`x` TO `u`@`%`' },
      { Grants: 'GRANT SELECT ON `app`.`y` TO `someone`@`%`' },
      { Grants: 'GRANT USAGE ON `app`.`y` TO `u`@`%`' },
      { Grants: 'GRANT EXECUTE ON FUNCTION `app`.`render` TO `u`@`%`' },
      { Grants: 'GRANT ALL ON FUNCTION `app`.`other` TO `role1`' },
      { Grants: 'GRANT EXECUTE ON FUNCTION `other`.`render` TO `u`@`%`' },
      { Grants: 'GRANT EXECUTE ON PROCEDURE `app`.`p` TO `u`@`%`' },
      { Grants: 'GRANT SELECT ON TABLE `app`.`t` TO `u`@`%`' },
      { Grants: 'not a grant' },
      { Grants: 'GRANT SELECT ON `app` TO `u`@`%`' },
    ];
    const knex = fakeKnex((sql) => {
      if (sql === 'SHOW GRANTS') return grants;
      if (sql.includes('ENABLED_ROLES')) return [{ name: 'role1' }];
      if (sql.includes('CURRENT_USER')) return [{ name: 'u' }];
      if (sql.includes('DATABASE()')) return [{ name: 'app' }];
      throw new Error(`unexpected query: ${sql}`);
    });
    const visible = await run(cache, knex);
    assert.deepEqual([...visible.tables.keys()].sort(), ['posts', 'secrets']);
    assert.deepEqual([...visible.functions.keys()].sort(), ['other', 'render']);
  });

  it('expands a wildcard table grant to the database tables', async () => {
    const cache = cacheWith(tables(), routines(), 'mariadb');
    const knex = fakeKnex((sql) => {
      if (sql === 'SHOW GRANTS') return [{ Grants: 'GRANT ALL PRIVILEGES ON *.* TO `u`@`%`' }];
      if (sql.includes('ENABLED_ROLES')) return [];
      if (sql.includes('CURRENT_USER')) return [{ name: 'u' }];
      if (sql.includes('information_schema.TABLES')) return [{ name: 'posts' }, { name: 'secrets' }, { name: 'extra' }];
      if (sql.includes('DATABASE()')) return [{ name: 'app' }];
      throw new Error(`unexpected query: ${sql}`);
    });
    const visible = await run(cache, knex);
    assert.deepEqual([...visible.tables.keys()].sort(), ['extra', 'posts', 'secrets']);
    assert.deepEqual([...visible.functions.keys()], []);
  });

  it('reads the grantee and database from upper-cased column names', async () => {
    const cache = cacheWith(tables(), [], 'mariadb');
    const knex = fakeKnex((sql) => {
      if (sql === 'SHOW GRANTS') {
        return [{ Grants: 'GRANT SELECT ON `app`.`posts` TO `u`@`%`' }, { Grants: 'GRANT USAGE ON `app`.`posts` TO `u`@`%`' }];
      }
      if (sql.includes('ENABLED_ROLES')) return [];
      if (sql.includes('CURRENT_USER')) return [{ NAME: 'u' }];
      if (sql.includes('DATABASE()')) return [{ NAME: 'app' }];
      throw new Error(`unexpected query: ${sql}`);
    });
    const visible = await run(cache, knex);
    assert.deepEqual([...visible.tables.keys()], ['posts']);
  });

  it('NOTE: a bare USAGE ON *.* grant also expands to every table', async () => {
    // Every MariaDB login's `SHOW GRANTS` starts with `GRANT USAGE ON *.* TO …`,
    // and the parser adds the wildcard before it looks at the privileges, so
    // the document lists every table of the database whatever the role was
    // granted (a fail-open in `follow-privileges`).
    const cache = cacheWith(tables(), routines(), 'mariadb');
    const knex = fakeKnex((sql) => {
      if (sql === 'SHOW GRANTS') return [{ Grants: 'GRANT USAGE ON *.* TO `u`@`%`' }];
      if (sql.includes('ENABLED_ROLES')) return [];
      if (sql.includes('CURRENT_USER')) return [{ name: 'u' }];
      if (sql.includes('information_schema.TABLES')) return [{ name: 'posts' }, { name: 'secrets' }, { name: 'extra' }];
      if (sql.includes('DATABASE()')) return [{ name: 'app' }];
      throw new Error(`unexpected query: ${sql}`);
    });
    const visible = await run(cache, knex);
    assert.deepEqual([...visible.tables.keys()].sort(), ['extra', 'posts', 'secrets']);
  });
});

describe('runRootSpec', () => {
  const cache = cacheWith([], [fn({ name: 'root' })]);
  const handle = { knex: fakeKnex(() => ({ rows: [] })), dialect: 'postgres' as Dialect };
  const inTransaction = async <T>(work: (h: { knex: Knex; dialect: Dialect }) => Promise<T>): Promise<T> => work(handle);

  it('answers the single value of a scalar routine', async () => {
    const value = await runRootSpec(
      'root',
      async () => ({ rows: [{ value: 42 }], scalar: true }),
      inTransaction,
      cache,
    );
    assert.equal(value, 42);
    assert.equal(
      await runRootSpec('root', async () => ({ rows: [], scalar: true }), inTransaction, cache),
      null,
    );
  });

  it('answers the first row of a set-returning routine', async () => {
    const calls: Array<{ name: string; method: string; query: string; body: unknown }> = [];
    const value = await runRootSpec(
      'ROOT',
      async (_handle, _cache, name, query, body, method) => {
        calls.push({ name, method, query: query.toString(), body });
        return { rows: [{ spec: { openapi: '2.0' } }, { spec: { other: true } }], scalar: false };
      },
      inTransaction,
      cache,
    );
    assert.deepEqual(value, { spec: { openapi: '2.0' } });
    assert.deepEqual(calls, [{ name: 'ROOT', method: 'GET', query: '', body: null }]);
    assert.equal(
      await runRootSpec('root', async () => ({ rows: [], scalar: false }), inTransaction, cache),
      null,
    );
  });

  it('answers PGRST202 for a routine no role may call', async () => {
    await assert.rejects(
      () => runRootSpec('missing', async () => ({ rows: [], scalar: true }), inTransaction, cache),
      (error: unknown) => {
        const anygrest = error as { status?: number; code?: string; message?: string };
        assert.equal(anygrest.status, 404);
        assert.equal(anygrest.code, 'PGRST202');
        assert.equal(
          anygrest.message,
          'Could not find the function public.missing without parameters in the schema cache',
        );
        return true;
      },
    );
  });
});

describe('emptySchema', () => {
  it('keeps the schema and dialect but drops every relation and routine', () => {
    const cache = cacheWith([table('posts', [column('id')])], [fn({ name: 'root' })]);
    const empty = emptySchema(cache);
    assert.equal(empty.schema, 'public');
    assert.equal(empty.tables.size, 0);
    assert.equal(empty.functions.size, 0);
    assert.equal(cache.tables.size, 1);
  });
});

describe('buildOpenApi: comments and description blocks', () => {
  it('joins the primary key and foreign key notes without a comment', () => {
    const forward: RelationMeta = {
      name: 'posts_client_id_fkey',
      sourceTable: 'posts',
      sourceColumn: 'client_id',
      targetTable: 'clients',
      targetColumn: 'id',
      cardinality: 'many',
    };
    const posts = table('posts', [column('client_id', { dataType: 'integer', isPrimaryKey: true })], {
      forward: [forward],
      primaryKey: ['client_id'],
    });
    const doc = build(cacheWith([posts, table('clients', [column('id', { dataType: 'integer', isPrimaryKey: true })])]));
    const description = doc.definitions.posts!.properties!.client_id!.description as string;
    assert.equal(
      description,
      "Note:\nThis is a Primary Key.<pk/>\nThis is a Foreign Key to `clients.id`.<fk table='clients' column='id'/>",
    );
  });

  it('names the row filter description only when a comment exists', () => {
    const posts = table('posts', [column('id', { dataType: 'integer' })]);
    const doc = build(cacheWith([posts]));
    assert.equal('description' in doc.parameters['rowFilter.posts.id']!, false);
  });

  it('falls back to the server address when no proxy and no custom options are given', () => {
    const doc = buildOpenApi(cacheWith([table('posts', [column('id')])]), null, {}, { host: 'localhost', port: 3000 }) as unknown as Doc;
    assert.equal(doc.host, 'localhost:3000');
    assert.deepEqual(doc.schemes, ['http']);
  });
});
