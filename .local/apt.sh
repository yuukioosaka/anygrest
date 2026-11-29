#!/bin/bash
apt-get update > /tmp/apt.log 2>&1
echo "exit=$?"
tail -3 /tmp/apt.log
apt-cache policy postgresql-16-pg-safeupdate
echo "=== search"
apt-cache search safeupdate
