#!/bin/sh
set -eu
umask 077

if [ "${STEELKEEP_ACCEPTANCE:-}" != synthetic-restic ] || [ "$(uname -s)" != Linux ]; then
  echo 'Run only on the isolated Linux stand with STEELKEEP_ACCEPTANCE=synthetic-restic.' >&2
  exit 1
fi
command -v restic >/dev/null

fixture=$(mktemp -d /tmp/steelkeep-restic.XXXXXXXX)
trap 'rm -rf -- "$fixture"' EXIT
source_dir=$fixture/source
restore_dir=$fixture/restore
mkdir -p "$source_dir/config" "$source_dir/uploads" "$restore_dir"
printf '%s\n' 'services: {}' > "$source_dir/compose.yaml"
printf '%s\n' 'mode=fixture' > "$source_dir/config/app.conf"
printf '\000\001\002\377' > "$source_dir/uploads/sample.bin"
chmod 640 "$source_dir/config/app.conf"
ln -s config/app.conf "$source_dir/app.conf"
openssl rand -hex 32 > "$fixture/password"

fixture_restic() {
  env -i PATH="$PATH" restic --no-cache --repo "$fixture/repository" --password-file "$fixture/password" "$@"
}

(cd "$source_dir" && sha256sum compose.yaml config/app.conf uploads/sample.bin) > "$fixture/checksums"
fixture_restic init
fixture_restic backup --host steelkeep-fixture --tag recovery-proof "$source_dir"
fixture_restic check --read-data
fixture_restic restore latest --host steelkeep-fixture --tag recovery-proof --target "$restore_dir"

restored=$restore_dir$source_dir
(cd "$restored" && sha256sum -c "$fixture/checksums")
test "$(stat -c %a "$restored/config/app.conf")" = 640
test "$(readlink "$restored/app.conf")" = config/app.conf
printf '%s\n' 'Verified restored file bytes, mode and symbolic link.'
