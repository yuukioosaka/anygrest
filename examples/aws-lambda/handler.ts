// AWS Lambda (API Gateway HTTP API or Function URL, payload v2).
// `handle` from `@hono/aws-lambda` converts APIGatewayProxyEventV2 <-> Request.
import { handle } from '@hono/aws-lambda';
import { Hono } from 'hono';
import { createAnygrest } from '../../src/app.ts';
import { connectDatabase } from '../../src/db/knex.ts';

const url = process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost/app';
const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('JWT_SECRET is required (see examples/postgres/schema.sql for the database).');

const app = new Hono();
app.get('/health', (c) => c.json({ ok: true }));

// Module scope survives across warm invocations, so build the app once.
const { knex, dialect } = connectDatabase({ client: 'postgres', connection: url });
const anygrest = await createAnygrest(
  { knex, dialect },
  {
    jwt: { secret, roleClaimKey: '$.role' },
    cors: { allowedOrigins: ['http://localhost:3000'] },
  },
);

app.all('*', (c) => anygrest.app.fetch(c.req.raw));

export const handler = handle(app);

export { app };
