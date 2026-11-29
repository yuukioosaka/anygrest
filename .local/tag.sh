#!/bin/bash
set -eux
git clone --depth 1 https://github.com/michal-z/pg_safeupdate.git /tmp/su
cd /tmp/su
git tag | tail -5
ls
