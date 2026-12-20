#!/usr/bin/env bash
# Boot recovered filesystems with an external kernel/initramfs. No host mounts or KVM.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${STEELKEEP_ACCEPTANCE:-} == synthetic-restic ]]
[[ $(uname -m) == x86_64 && $EUID != 0 && -d $RUNNER_TEMP ]]
umask 077
export LC_ALL=C
repo=$(cd "$(dirname "$0")/.." && pwd -P)
work=$(mktemp -d "$RUNNER_TEMP/steelkeep-boot.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
cd "$work"
(( $(df -B1 --output=avail . | tail -1) >= 10 * 1024**3 ))

# Extract a matched Ubuntu kernel and modules in userspace, independently of
# the runner's own kernel. Never run package scripts or install these modules.
image=$(apt-cache depends linux-image-virtual | awk '$2 ~ /^linux-image-[0-9].*-generic$/ && !found {print $2; found=1}')
[[ $image == linux-image-*-generic ]]
abi=${image#linux-image-}
apt-get download "$image" "linux-modules-$abi" busybox-static
for deb in ./*.deb; do dpkg-deb -x "$deb" guest; done
kernel="$work/guest/boot/vmlinuz-$abi"
[[ -r $kernel ]]
mkdir -p guest/lib guest/usr/lib
if [[ -d guest/usr/lib/modules && ! -e guest/lib/modules ]]; then
  ln -s ../usr/lib/modules guest/lib/modules
elif [[ -d guest/lib/modules && ! -e guest/usr/lib/modules ]]; then
  ln -s ../../lib/modules guest/usr/lib/modules
fi
[[ -d guest/lib/modules/$abi ]]
depmod -b "$work/guest" "$abi"
mkdir -p modconf ram/{bin,dev,newroot} root/{bin,sbin,data,dev} data
for tree in ram root; do
  cp "$(find guest -type f -name busybox -print -quit)" "$tree/bin/busybox"
  ln -s busybox "$tree/bin/sh"
done

cat >ram/init <<'INIT'
#!/bin/sh
set -eu
/bin/busybox mount -t devtmpfs devtmpfs /dev
exec </dev/console >/dev/console 2>&1
INIT
# Only query module dependencies in the extracted guest tree. All insmod
# commands go into the guest init script and are executed inside QEMU.
for driver in virtio_pci virtio_blk ext4; do
  modprobe --show-depends -C "$work/modconf" -d "$work/guest" -S "$abi" "$driver" >> deps
done
modprobe --show-depends -C "$work/modconf" -d "$work/guest" -S "$abi" crc32c_generic >> deps || true
awk '$1=="insmod" && !seen[$2]++ {print $2}' deps > modules
while read -r module; do
  [[ $module == "$work/guest/"* ]]
  name=$(basename "$module" .zst)
  case "$module" in
    *.ko.zst) zstd -dc "$module" >"ram/$name" ;;
    *.ko) cp "$module" "ram/$name" ;;
    *) exit 1 ;;
  esac
  printf '/bin/busybox insmod /%s\n' "$name" >>ram/init
done < modules
cat >>ram/init <<'INIT'
for n in 1 2 3 4 5; do
  if [ -b /dev/vda ] && [ -b /dev/vdb ]; then break; fi
  /bin/busybox sleep 1
done
/bin/busybox mount -t ext4 -o ro,noload /dev/vda /newroot
export DATA_DISK=/dev/vdb
if [ ! -x /newroot/sbin/init ]; then
  /bin/busybox umount /newroot
  /bin/busybox mount -t ext4 -o ro,noload /dev/vdb /newroot
  export DATA_DISK=/dev/vda
fi
/bin/busybox mount -o move /dev /newroot/dev
exec /bin/busybox switch_root /newroot /sbin/init
INIT

cat >root/sbin/init <<'INIT'
#!/bin/sh
set -eu
/bin/busybox mount -t ext4 -o ro,noload "$DATA_DISK" /data
echo "STEELKEEP_BOOT_OK $(/bin/busybox cat /root-token) $(/bin/busybox cat /data/data-token)"
/bin/busybox poweroff -f
INIT
chmod 700 ram/init root/sbin/init
(cd ram && find . -print0 | cpio --null -o -H newc --owner=0:0 | gzip -1 > ../initrd)
head -c 2097152 /dev/urandom > data/payload
for disk in root data; do
  cat /proc/sys/kernel/random/uuid > "$disk/$disk-token"
  truncate -s 32M "$disk.raw"
  mke2fs -q -t ext4 -d "$disk" "$disk.raw"
  chmod 400 "$disk.raw"
done

# Use the normal image worker, assembler and restore CLI. The fixture replaces
# the remote upload with a local directory of encrypted parts and a manifest.
python3 -IB - "$repo" <<'PY'
import hashlib, importlib.util, subprocess as sp, sys
from pathlib import Path
repo = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location('fixture', repo / 'tests/disk-image.py')
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
base = Path.cwd()
key = base / 'identity'
sp.run(['age-keygen', '-o', key], check=True, stderr=sp.DEVNULL)
recipient = sp.check_output(['age-keygen', '-y', key], text=True).strip()
images = [base/'root.raw', base/'data.raw']
manifest = fixture.capture(images, recipient, base)
assert len(manifest['parts']) > 1
archive = base/'assembled.age'
scripts = repo/'scripts'
sp.run([sys.executable, scripts/'steelkeep-assemble.py', '--manifest', base/'manifest.json',
        '--sha256', manifest['sha256'], '--parts', base, '--output', archive], check=True)
assert hashlib.sha256(archive.read_bytes()).hexdigest() == manifest['sha256']
sp.run([sys.executable, scripts/'steelkeep-image.py', 'restore', '--archive', archive,
        '--sha256', manifest['sha256'], '--identity', key, '--target', base/'recovered'], check=True)
PY
for disk in root data; do cmp "$disk.raw" "recovered/$disk.raw"; done

# Expose only the freshly restored files as immutable block devices. Software
# emulation works without elevated privileges, nested virtualization or a NIC.
timeout 180 qemu-system-x86_64 -accel tcg -cpu max -m 512 -nodefaults -no-reboot \
  -display none -serial stdio -monitor none -nic none \
  -kernel "$kernel" -initrd initrd -append 'console=ttyS0 rdinit=/init panic=1 quiet' \
  -drive file=recovered/root.raw,format=raw,if=virtio,readonly=on \
  -drive file=recovered/data.raw,format=raw,if=virtio,readonly=on | tee console
tr -d '\r' <console | grep -Fx "STEELKEEP_BOOT_OK $(cat root/root-token) $(cat data/data-token)"
echo 'Recovered guest init read the expected data from both recovered disks.'
