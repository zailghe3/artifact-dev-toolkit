#!/bin/sh
set -eu

repo=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
image=postgres:17.12-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
scratch=$(mktemp -d)
container="adt-postgres-test-$(basename "$scratch")"
vector_container="${container}-vector"
files_container="${container}-files"
vector_image=pgvector/pgvector:0.8.2-pg17@sha256:feb68f4f15446397d8cac7f4fe48fe4586de83160d1fc48b46283312d1a33966
report_storage() {
  printf '\n%s\n' "$1"
  df -h "$repo" "$scratch"
  shift
  for database in "$@"; do
    if docker inspect "$database" >/dev/null 2>&1; then
      docker exec "$database" sh -c 'df -h "$PGDATA"; du -sh "$PGDATA"; du -sh "$PGDATA/pg_wal"'
    fi
  done
}
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    report_storage "Integration fixture storage at failure" "$container" "$vector_container" "$files_container" || true
    docker system df || true
  fi
  docker rm -fv "$container" "$vector_container" "$files_container" >/dev/null 2>&1 || true
  rm -rf "$scratch"
  exit "$status"
}
trap cleanup EXIT
cp "$repo/adt-runtime/scripts/init-postgres.sh" "$scratch/init-postgres.sh"
chmod 0444 "$scratch/init-postgres.sh"
printf '%s' 'disposable-app-test-password' > "$scratch/app-password"
printf '%s' 'disposable-bootstrap-test-password' > "$scratch/bootstrap-password"
chmod 0444 "$scratch/app-password" "$scratch/bootstrap-password"

start_database() {
  docker run --detach --name "$1" -p 127.0.0.1::5432 \
  --volume /var/lib/postgresql/data \
  -e POSTGRES_DB=adt -e POSTGRES_USER=adt_bootstrap \
  -e POSTGRES_PASSWORD_FILE=/run/secrets/adt_postgres_bootstrap_password \
  --mount "type=bind,src=$scratch/app-password,dst=/run/secrets/adt_postgres_app_password,readonly" \
  --mount "type=bind,src=$scratch/bootstrap-password,dst=/run/secrets/adt_postgres_bootstrap_password,readonly" \
  --mount "type=bind,src=$scratch/init-postgres.sh,dst=/docker-entrypoint-initdb.d/01-adt-role.sh,readonly" \
  "$2" >/dev/null

  attempt=0
  until docker exec -e PGPASSWORD=disposable-app-test-password "$1" \
  psql -h 127.0.0.1 -U adt_runtime -d adt -Atc 'SELECT 1' >/dev/null 2>&1; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 20 ]; then docker logs "$1"; exit 1; fi
    sleep 1
  done
}

start_database "$container" "$image"
start_database "$vector_container" "$vector_image"

docker exec "$container" createdb -U adt_bootstrap -O adt_runtime adt_ollama_browser
docker exec "$container" createdb -U adt_bootstrap -O adt_runtime adt_restore
docker exec "$container" createdb -U adt_bootstrap -O adt_runtime adt_coordinator
docker exec "$container" createdb -U adt_bootstrap -O adt_runtime adt_conversations
docker exec "$container" createdb -U adt_bootstrap -O adt_runtime adt_interactions
docker exec "$container" createdb -U adt_bootstrap -O adt_runtime adt_conditions
docker exec "$container" createdb -U adt_bootstrap -O adt_runtime adt_teams
docker exec "$container" createdb -U adt_bootstrap -O adt_runtime adt_team_journal
docker exec "$container" createdb -U adt_bootstrap -O adt_runtime adt_team_corrections
docker exec "$container" createdb -U adt_bootstrap -O adt_runtime adt_advisor
docker exec "$container" createdb -U adt_bootstrap -O adt_runtime adt_advisor_lifecycle
docker exec "$vector_container" psql -U adt_bootstrap -d adt -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION vector'
docker exec "$vector_container" createdb -U adt_bootstrap -O adt_runtime adt_vector_disabled
docker exec "$vector_container" createdb -U adt_bootstrap -O adt_runtime adt_vector_private
docker exec "$vector_container" createdb -U adt_bootstrap -O adt_runtime adt_vector_lifecycle
docker exec "$vector_container" createdb -U adt_bootstrap -O adt_runtime adt_configuration
docker exec "$vector_container" psql -U adt_bootstrap -d adt_configuration -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION vector'
docker exec "$vector_container" psql -U adt_bootstrap -d adt_vector_lifecycle -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION vector'
docker exec "$vector_container" psql -U adt_bootstrap -d adt_vector_private -v ON_ERROR_STOP=1 \
  -c 'CREATE SCHEMA private_vector' -c 'CREATE EXTENSION vector WITH SCHEMA private_vector'
vector_endpoint=$(docker port "$vector_container" 5432/tcp)
endpoint=$(docker port "$container" 5432/tcp)
cd "$repo"
report_storage "Operational PostgreSQL fixtures before integration" "$container" "$vector_container"
ADT_TEST_ADVISOR_POSTGRES_URL="postgresql://adt_runtime:disposable-app-test-password@$endpoint/adt_advisor" \
ADT_TEST_ADVISOR_LIFECYCLE_URL="postgresql://adt_runtime:disposable-app-test-password@$endpoint/adt_advisor_lifecycle" \
ADT_TEST_CONFIGURATION_POSTGRES_URL="postgresql://adt_runtime:disposable-app-test-password@$vector_endpoint/adt_configuration" \
ADT_TEST_ADVISOR_PGVECTOR_URL="postgresql://adt_runtime:disposable-app-test-password@$vector_endpoint/adt" \
ADT_TEST_ADVISOR_PGVECTOR_DISABLED_URL="postgresql://adt_runtime:disposable-app-test-password@$vector_endpoint/adt_vector_disabled" \
ADT_TEST_ADVISOR_PGVECTOR_PRIVATE_URL="postgresql://adt_runtime:disposable-app-test-password@$vector_endpoint/adt_vector_private" \
ADT_TEST_ADVISOR_PGVECTOR_LIFECYCLE_URL="postgresql://adt_runtime:disposable-app-test-password@$vector_endpoint/adt_vector_lifecycle" \
ADT_TEST_POSTGRES_CONTAINER="$container" \
ADT_TEST_POSTGRES_URL="postgresql://adt_runtime:disposable-app-test-password@$endpoint/adt" \
ADT_TEST_POSTGRES_RESTORE_URL="postgresql://adt_runtime:disposable-app-test-password@$endpoint/adt_restore" \
  node --test test/integration/postgres-runtime-integration.test.mjs test/integration/conversation-postgres.test.mjs \
    test/integration/workflow-interactions-postgres.test.mjs test/integration/workflow-conditions-postgres.test.mjs test/integration/ollama-browser-postgres.test.mjs \
    test/integration/agent-teams-postgres.test.mjs \
    test/integration/advisor-improvement-postgres.test.mjs \
    test/integration/advisor-lifecycle-postgres.test.mjs test/integration/application-configuration-postgres.test.mjs

report_storage "Operational PostgreSQL fixtures after integration" "$container" "$vector_container"
docker rm -fv "$container" "$vector_container" >/dev/null

# The Files suite owns a fresh cluster and a separate object gateway. Reclaim
# the operational databases and their WAL before starting either fixture.
start_database "$files_container" "$image"
docker exec "$files_container" createdb -U adt_bootstrap -O adt_runtime adt_files
files_endpoint=$(docker port "$files_container" 5432/tcp)
report_storage "Files PostgreSQL fixture before integration" "$files_container"
ADT_TEST_FILES_POSTGRES_URL="postgresql://adt_runtime:disposable-app-test-password@$files_endpoint/adt_files" \
  adt-runtime/scripts/test-files.sh
report_storage "Files PostgreSQL fixture after integration" "$files_container"
