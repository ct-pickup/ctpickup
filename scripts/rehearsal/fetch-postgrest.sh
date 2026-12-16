#!/bin/bash
# Downloads PostgREST (the same server Supabase runs in front of Postgres) into .cache/postgrest/postgrest for the dress rehearsal.
# Public release asset from GitHub. Nothing here touches a database.
set -eu
V="${POSTGREST_VERSION:-v12.2.3}"
DIR="$(cd "$(dirname "$0")/../.." && pwd)/.cache/postgrest"
mkdir -p "$DIR"
curl -fsSL "https://github.com/PostgREST/postgrest/releases/download/$V/postgrest-$V-linux-static-x64.tar.xz" -o "$DIR/pgrst.tar.xz"
tar -xJf "$DIR/pgrst.tar.xz" -C "$DIR"
chmod +x "$DIR/postgrest"
echo "PostgREST $V ready at $DIR/postgrest"
