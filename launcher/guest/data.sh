#!/bin/bash
set -eu
disk=/dev/disk/by-id/virtio-agentdata
data=/srv/agent-data
[[ -b "$disk" ]]
expected=agent-empty-@ID@
if ! blkid -p "$disk" >/dev/null; then
    # Only the just-created image has this VM's marker at the superblock.
    # Never force creation on a recognized filesystem or an unmarked drive.
    signatures=$(wipefs --no-act --noheadings --output TYPE "$disk")
    [[ -z "$signatures" ]]
    [[ $(dd if="$disk" bs=1 skip=1024 count="${#expected}" status=none) == "$expected" ]]
    mkfs.ext4 -F -L agentdata "$disk"
fi
[[ $(blkid -p -s TYPE -o value "$disk") == ext4 ]]
[[ $(blkid -p -s LABEL -o value "$disk") == agentdata ]]
uuid=$(blkid -p -s UUID -o value "$disk")
[[ "$uuid" =~ ^[0-9a-f-]{36}$ ]]
install -d -m 0755 "$data"
if ! findmnt --fstab -n -M "$data" >/dev/null; then
    printf 'UUID=%s %s ext4 defaults,nofail 0 2\n' "$uuid" "$data" >> /etc/fstab
    systemctl daemon-reload
fi
if ! mountpoint -q "$data"; then mount "$data"; fi
[[ $(findmnt -no SOURCE -M "$data") == "$(readlink -e "$disk")" ]]
restorecon "$data"
