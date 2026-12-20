// AWS Lambda (API Gateway HTTP API or Function URL, payload v2).
// `handler` converts an APIGatewayProxyEventV2 to a web `Request`, calls the
// `(Request) => Response` handler `createAnygrest` returns, and converts the
// `Response` back — no web framework needed.
import { createAnygrest } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';

const url = process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost/app';
const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('JWT_SECRET is required (see examples/postgres/schema.sql for the database).');

// Module scope survives across warm invocations, so build the app once.
const { knex, dialect } = connectDatabase({ client: 'postgres', connection: url });
const anygrest = await createAnygrest(
  { knex, dialect },
  {
    jwt: { secret, roleClaimKey: '$.role' },
    cors: { allowedOrigins: ['http://localhost:3000'] },
  },
);

/** The subset of an API Gateway HTTP API (payload v2) event this adapter reads. */
export interface ApiGatewayV2Event {
  rawPath: string;
  rawQueryString?: string;
  headers?: Record<string, string>;
  cookies?: string[];
  requestContext?: { http?: { method?: string } };
  body?: string;
  isBase64Encoded?: boolean;
}

export interface ApiGatewayV2Result {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded: boolean;
}

const HEALTH = new Response(JSON.stringify({ ok: true }), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

export async function handler(event: ApiGatewayV2Event): Promise<ApiGatewayV2Result> {
  const method = (event.requestContext?.http?.method ?? 'GET').toUpperCase();
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  const url = `https://${event.headers?.host ?? 'lambda.local'}${event.rawPath}${query}`;

  const headers = new Headers();
  for (const [name, value] of Object.entries(event.headers ?? {})) headers.append(name, value);
  if (event.cookies?.length) headers.set('cookie', event.cookies.join('; '));

  const hasBody = event.body !== undefined && method !== 'GET' && method !== 'HEAD';
  const body = hasBody ? (event.isBase64Encoded ? Buffer.from(event.body!, 'base64') : event.body) : undefined;

  const response =
    method === 'GET' && event.rawPath === '/health'
      ? HEALTH
      : await anygrest.app.fetch(new Request(url, { method, headers, body }));
  const buffer = Buffer.from(await response.arrayBuffer());
  const resultHeaders: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') resultHeaders[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) resultHeaders['set-cookie'] = cookies.join(', ');
  return {
    statusCode: response.status,
    headers: resultHeaders,
    body: buffer.toString('base64'),
    isBase64Encoded: true,
  };
}
