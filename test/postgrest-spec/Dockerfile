# The clean PostGIS + pg-safeupdate database for the PostgREST spec port.
#
# ``postgis/postgis`` ships PostGIS for the server but is based on Debian
# bullseye, whose PGDG repository no longer publishes a Release file (so no
# matching ``postgresql-server-dev-16`` is installable). The module is therefore
# built in a ``postgres:16-bookworm`` stage, where the server's own headers are
# available, and only the compiled files are carried into the PostGIS image.
#
# ``pg_safeupdate`` is BSD-3, from ``eradman/pg-safeupdate`` 1.7; its PGXS
# sources are vendored in ``vendor/`` so the build is reproducible offline.
# Upstream's ``Makefile`` only installs the shared object, so the extension
# control/sql files are vendored too and copied in explicitly.
ARG PG_MAJOR=16

FROM postgres:${PG_MAJOR}-bookworm AS safeupdate
COPY vendor/ /tmp/safeupdate/
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends build-essential postgresql-server-dev-${PG_MAJOR}; \
    make -C /tmp/safeupdate; \
    make -C /tmp/safeupdate install; \
    rm -rf /var/lib/apt/lists/*

FROM postgis/postgis:${PG_MAJOR}-3.4
COPY --from=safeupdate /usr/lib/postgresql/${PG_MAJOR}/lib/safeupdate.so /usr/lib/postgresql/${PG_MAJOR}/lib/
COPY vendor/safeupdate.control /usr/share/postgresql/${PG_MAJOR}/extension/
COPY vendor/safeupdate--1.7.sql /usr/share/postgresql/${PG_MAJOR}/extension/
