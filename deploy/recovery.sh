#!/usr/bin/env bash
# Run from the repository root. The source stays stopped after a backup.
set -euo pipefail
umask 077
root=${BACKUP_ROOT:-.demo-data/backups}
mkdir -p "$root"
root=$(cd "$root" && pwd)
compose=(docker compose --env-file deploy/.env -f deploy/compose.yml)
dbs=(materials intake review)
writers=()
objects=false
objects=true
dbs+=(demo)
writers=(demo intake materials review)
backup() {
  local name dir db service
  name="$(date -u +%Y%m%dT%H%M%SZ)-$$"
  dir="$root/.$name"
  mkdir "$dir"
  if (( ${#writers[@]} )); then "${compose[@]}" stop "${writers[@]}" >&2; fi
  if $objects; then "${compose[@]}" stop s3 >&2; fi
  for db in "${dbs[@]}"; do
    "${compose[@]}" exec -T postgres pg_dump -U platform_admin -Fc "$db" > "$dir/$db.dump"
  done
  if $objects; then
    docker run --rm --volumes-from "$("${compose[@]}" ps -aq s3)":ro postgres:17.6 \
      tar --xattrs --numeric-owner -C /data -cf - . > "$dir/objects.tar"
  fi
  "${compose[@]}" stop postgres >&2
  if (( ${#writers[@]} )); then
    echo 'services:' > "$dir/images.yml"
    for service in "${writers[@]}"; do
      image=$(docker inspect -f '{{.Image}}' "$("${compose[@]}" ps -aq "$service")")
      [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
      tag="sapientum-recovery-$service:${image:7}"
      docker tag "$image" "$tag"
      printf '  %s:\n    image: %s\n' "$service" "$tag" >> "$dir/images.yml"
    done
    sed 's/pg_isready -U/pg_isready -h 127.0.0.1 -U/' deploy/compose.yml > "$dir/compose.yml"
    cp deploy/postgres/initialize.sh "$dir/initialize.sh"
  fi
  date +%s > "$dir/created"
  if [[ ${1:-} == --protect ]]; then touch "$dir/protected"; fi
  (cd "$dir"; sha256sum *.dump created $(ls *.tar *.yml *.sh 2>/dev/null || true) > SHA256SUMS)
  mv "$dir" "$root/$name"
  echo "$name"
}
verify() {
  [[ "$1" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9]+$ ]]
  dir="$root/$1"
  [[ -d "$dir" && ! -L "$dir" ]]
  (cd "$dir"; sha256sum --strict -c SHA256SUMS)
  for db in "${dbs[@]}"; do test -s "$dir/$db.dump"; done
  if $objects; then test -s "$dir/objects.tar"; fi
  age=$(( $(date +%s) - $(cat "$dir/created") ))
  (( age >= 0 && age <= ${MAX_AGE_SECONDS:-86400} )) || { echo "Stale backup" >&2; exit 1; }
}
restore() {
  verify "$1"
  local project="recovery-$(date +%s)-$$-$RANDOM"
  clone=("${compose[@]}" -p "$project")
  if (( ${#writers[@]} )); then
    mkdir -p "$dir/postgres"
    cp "$dir/initialize.sh" "$dir/postgres/initialize.sh"
    chmod 644 "$dir/postgres/initialize.sh"
    clone=(docker compose --env-file deploy/.env -p "$project" -f "$dir/compose.yml" -f "$dir/images.yml")
  fi
  [[ -z $(docker volume ls -q --filter "label=com.docker.compose.project=$project") ]]
  [[ -z $(docker ps -aq --filter "label=com.docker.compose.project=$project") ]]
  if [[ ${2:-} == --test ]]; then
    trap '"${clone[@]}" down -v' EXIT
  fi
  "${clone[@]}" up -d --wait --wait-timeout 120 postgres
  for db in "${dbs[@]}"; do
    "${clone[@]}" exec -T postgres pg_restore --exit-on-error --single-transaction -U platform_admin -d "$db" < "$dir/$db.dump"
    "${clone[@]}" exec -T postgres psql -U platform_admin -d "$db" -v ON_ERROR_STOP=1 -c 'SELECT current_database(),count(*) FROM pg_tables WHERE schemaname=$$public$$'
  done
  if $objects; then
    "${clone[@]}" create s3
    docker run --rm -i --volumes-from "$("${clone[@]}" ps -aq s3)" postgres:17.6 \
      tar --xattrs --numeric-owner -C /data -xf - < "$dir/objects.tar"
  fi
  "${clone[@]}" up -d --no-build --wait --wait-timeout 180
  echo "Restored project $project"
  if [[ ${2:-} == --test ]] && (( ${#writers[@]} )); then
    node demo/restart-smoke.mjs after
    node demo/delivery-smoke.mjs verify
  fi
}
case "${1:-}" in
  backup) backup "${2:-}" ;;
  verify) verify "${2:?generation}" ;;
  restore) restore "${2:?generation}" "${3:-}" ;;
  rotate)
    kept=0
    while read -r name; do
      [[ "$name" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9]+$ ]] || continue
      [[ ! -e "$root/$name/protected" && -f "$root/$name/SHA256SUMS" ]] || continue
      kept=$((kept+1))
      if (( kept > 5 )); then rm -rf -- "$root/$name"; fi
    done < <(ls -1 "$root" | sort -r) ;;
  *) echo "Use backup [--protect], verify NAME, restore NAME [--test] or rotate" >&2; exit 2 ;;
esac
