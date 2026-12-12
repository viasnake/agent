#!/bin/bash
# The only peer is the VM owner's local QEMU socket. No network listener.
set -u
port=/dev/virtio-ports/org.viasnake.agent
id=$(sudo -n cat /var/lib/cloud/data/instance-id) || exit 1
ui=@PORT@
log=/home/fedora/agent-setup.log

check() {
    local ID VARIANT_ID VERSION_ID
    . /etc/os-release
    [[ "$ID:$VARIANT_ID:$VERSION_ID" == fedora:cloud:45 ]] &&
    [[ $(getenforce) == Enforcing ]] &&
    mountpoint -q /srv/agent-data &&
    [[ $(findmnt -no SOURCE -M /srv/agent-data) == "$(readlink -e /dev/disk/by-id/virtio-agentdata)" ]] &&
    sudo -n cloud-init status --wait >/dev/null
}

reply() { printf '%s %s\n' "$request" "$1" >&3; }

deploy() (
    set -eu
    mode=$1
    src=$(mktemp -d /var/tmp/agent-install.XXXXXXXX)
    trap 'rm -rf -- "$src"' EXIT
    cd "$src"
    reply SEND
    timeout 120 head -c "$2" <&3 > source.tar.gz
    printf '%s  source.tar.gz\n' "$3" | sha256sum --check --status
    tar -xzf source.tar.gz --no-same-owner
    case "$mode" in
        initial)
            test ! -f /etc/agent/installation.json
            sudo -n restorecon /srv/agent-data
            sudo -n matchpathcon -V /srv/agent-data
            bash install/install.sh --origin "http://127.0.0.1:$ui" --origin "http://localhost:$ui" ;;
        update)
            sudo -n systemctl stop agent.service
            bash install/install.sh --update ;;
        hot) bash install/install.sh --hot-update ;;
    esac
)

# A new connection sends one line and, for a deployment, a bounded archive.
# Nothing from the serial port is evaluated as a shell command.
exec 3<>"$port" || exit 1
while true; do
    if ! read -r peer request action size hash <&3; then sleep 1; continue; fi
    [[ "$request" =~ ^[a-f0-9]{16}$ ]] || continue
    [[ "$peer" == "$id" ]] || { reply MISMATCH; continue; }
    if [[ "$action" == stop ]]; then
        reply STOPPING
        sudo -n systemctl --no-block poweroff
        exit
    fi
    if ! check; then reply INVALID; continue; fi
    case "$action" in
        status) reply READY ;;
        start)
            if [[ ! -f /etc/agent/installation.json ]]; then reply INITIAL
            elif sudo -n systemctl start agent.service; then reply OK
            else reply ERROR; fi ;;
        initial|update|hot)
            if [[ "$size" =~ ^[1-9][0-9]{0,7}$ && "$hash" =~ ^[a-f0-9]{64}$ ]] &&
               [[ "$action" != initial || ! -f /etc/agent/installation.json ]]; then
                deploy "$action" "$size" "$hash" >"$log" 2>&1
                if [[ $? == 0 ]]; then reply OK; else reply ERROR; fi
            else
                reply ERROR
            fi ;;
        logs)
            {
                tail -n 40 "$log" 2>/dev/null
                sudo -n journalctl --no-pager -u agent.service -n 20
            } | sed "s/^/$request LOG /" >&3
            reply END ;;
        *) reply UNKNOWN ;;
    esac
done
