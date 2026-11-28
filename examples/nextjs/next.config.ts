import type { NextConfig } from 'next';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const nextConfig: NextConfig = {
  // The examples live inside this repository, which has its own lockfile. Pin the
  // project root so Next does not walk up to the repo root and rewrite imports.
  turbopack: { root: dirname(fileURLToPath(import.meta.url)) },

  // Next.js 16 bundles with Turbopack by default, but Turbopack does not follow
  // the `anygrest` symlink that `file:../..` installs (`Module not found:
  // Can't resolve 'anygrest'`). The build scripts therefore pass --webpack.
  // In a real project where anygrest comes from the npm registry, Turbopack
  // works and this can be removed.
  webpack: (config) => {
    // Knex requires its dialect drivers lazily; keep the whole package external
    // so pg/mysql2/oracledb are never resolved at build time.
    config.externals = [...(config.externals ?? []), 'knex'];
    return config;
  },

  // Also keep the optional drivers out of the server bundle for Turbopack and
  // for any other bundler that honours this option.
  serverExternalPackages: [
    'knex',
    'sqlite3',
    'better-sqlite3',
    'pg',
    'mysql2',
    'mysql',
    'mariadb',
    'tedious',
    'oracledb',
  ],
};

export default nextConfig;
