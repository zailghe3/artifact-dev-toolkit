#!/bin/sh
set -eu

: "${ADT_TEST_FILES_POSTGRES_URL:?Set a disposable PostgreSQL database URL}"
image='ghcr.io/versity/versitygw:v1.12.0@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158'
scratch=$(mktemp -d)
container="adt-files-test-$(basename "$scratch")"
cleanup() {
  docker rm -fv "$container" >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT
docker run --detach --name "$container" -p 127.0.0.1::7070 \
  -e ROOT_ACCESS_KEY=adt-test-root -e ROOT_SECRET_KEY=adt-test-root-secret \
  -v /objects -v /sidecar -v /iam \
  "$image" --port :7070 --health /health --admin-port :7071 --region eu-west-2 --iam-dir /iam posix --sidecar /sidecar /objects >/dev/null
endpoint="http://$(docker port "$container" 7070/tcp)"
attempt=0
until curl -fsS "$endpoint/health" >/dev/null 2>&1; do
  attempt=$((attempt+1))
  if [ "$attempt" -ge 20 ]; then docker logs "$container"; exit 1; fi
  sleep 1
done
docker exec -e ADMIN_ACCESS_KEY_ID=adt-test-root -e ADMIN_SECRET_ACCESS_KEY=adt-test-root-secret \
  -e ADMIN_REGION=eu-west-2 -e ADMIN_ENDPOINT_URL=http://127.0.0.1:7071 "$container" \
  versitygw admin create-user --access adt-test-application --secret adt-test-application-secret --role user >/dev/null
ADT_TEST_FILES_ENDPOINT="$endpoint" ADT_TEST_FILES_CONTAINER="$container" node --test test/integration/files-postgres.test.mjs
