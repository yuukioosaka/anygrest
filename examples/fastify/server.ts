// Fastify 5: anygrest served through a catch-all route under /rest/v1.
// `anygrest` comes from the npm package (`npm install anygrest knex pg`).
import Fastify from 'fastify';
import { connectDatabase, createAnygrest, type Anygrest } from 'anygrest';

// The API is served under /rest/v1 (the path supabase-js asks for).
export const PREFIX = ['rest', 'v1'];
export const MOUNT = `/${PREFIX.join('/')}`;

const url = process.env.DATABASE_URL ?? 'postgres://authenticator:authenticator@localhost/app';
const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('JWT_SECRET is required (see examples/postgres/schema.sql for the database).');

let instance: Promise<Anygrest> | undefined;
function getInstance(): Promise<Anygrest> {
  instance ??= (async () => {
    const { knex, dialect } = connectDatabase({ client: 'postgres', connection: url });
    return createAnygrest(
      { knex, dialect },
      {
        pathPrefix: PREFIX,
        jwt: { secret, roleClaimKey: '$.role' },
        cors: {
          allowedOrigins: [
            'http://localhost:3000',
          ],
        },
      },
    );
  })();
  return instance;
}

const fastify = Fastify({ logger: false });

// Fastify hands us the raw Node request/reply; reassemble them into the
// standard Request/Response pair `app.fetch` works with. The prefix is part of
// the routes (`pathPrefix`), so the URL is passed through as it is.
fastify.all(`${MOUNT}/*`, async (request, reply) => {
  const anygrest = await getInstance();
  const host = `http://${request.headers.host ?? 'localhost'}`;
  const reqUrl = new URL(request.url, host);

  const init: RequestInit = { method: request.method, headers: request.headers as HeadersInit };
  if (request.body !== undefined && request.body !== null) {
    init.body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
  }

  const response = await anygrest.app.fetch(new Request(reqUrl, init));

  reply.status(response.status);
  response.headers.forEach((value, key) => reply.header(key, value));
  return reply.send(response.body ? Buffer.from(await response.arrayBuffer()) : null);
});

export const server = fastify;

/** Closes the server and the database pool (tests / graceful shutdown). */
export async function dispose(): Promise<void> {
  await fastify.close();
  if (!instance) return;
  const anygrest = await instance;
  instance = undefined;
  await anygrest.close();
}

if (process.env.ANYGREST_SERVE !== 'false') {
  const port = Number(process.env.PORT ?? 3000);
  // Local-only by default: an example server is not meant to be exposed to
  // the network. Set HOST=0.0.0.0 to listen on every interface.
  await fastify.listen({ port, host: process.env.HOST ?? '127.0.0.1' });
  console.log(`fastify + anygrest on http://localhost:${port}${MOUNT}/posts`);
}
