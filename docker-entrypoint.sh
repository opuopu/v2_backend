#!/bin/sh
# Apply pending database migrations, then start the server.
# The worker uses the same image with RUN_MIGRATIONS=0, so only the API container migrates.
set -e
if [ "${RUN_MIGRATIONS:-1}" = "1" ]; then
  npx prisma migrate deploy
fi
exec "$@"
