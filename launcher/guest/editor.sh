#!/bin/bash
# Called only through the instance-checked, checksummed live deployment channel.
set -euo pipefail
[[ $# == 1 && $1 == --hot-update ]]
read -r request key < install/editor-key
[[ $request =~ ^[0-9a-f]{16}$ && $key =~ ^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$ ]]

sudo -n /usr/bin/bash -se -- "$key" <<'ROOT'
set -euo pipefail
export PATH=/usr/sbin:/usr/bin
# The VM controller records stderr in the setup log. Never log the command or keys.
report_failure() {
    if (( $? != 0 )); then printf 'agent-editor:%s\n' "$step" >&2 || :; fi
}
step=service
trap report_failure EXIT
[[ $(systemctl is-enabled sshd.service || :) == masked ]]
systemctl is-active --quiet agent.service
step=tools
[[ -x /usr/sbin/sshd && -x /usr/bin/ssh-keygen && -x /usr/bin/setpriv ]]
step=work
[[ $(cat /run/agent-egress.ready) == "agent-work-egress-v2:$(id -u agent-work)" ]]
[[ $(getent passwd agent-work | cut -d: -f6) == /srv/agent-data/work/home ]]
[[ $(id -u agent-work) != 0 && $(id -u agent-work) != "$(id -u agent-control)" ]]

# A locked transport identity has no writable home or access to the data mount.
# Its only permitted command switches to work before interpreting the SSH command.
step=account
login=agent-editor
home=/home/agent-editor
if ! getent passwd "$login" >/dev/null; then
    ! getent group "$login" >/dev/null || exit 1
    [[ ! -e "$home" && ! -L "$home" ]]
    useradd --system --user-group --no-create-home --home-dir "$home" \
        --shell /bin/sh -c 'Agent Remote SSH' "$login"
fi
[[ $(getent passwd "$login" | cut -d: -f5-) == "Agent Remote SSH:$home:/bin/sh" ]]
uid=$(id -u "$login")
gid=$(id -g "$login")
[[ $uid != 0 && $gid != 0 && $(id -Gn "$login") == "$login" ]]
[[ $(getent passwd | awk -F: -v uid="$uid" -v gid="$gid" '$3 == uid || $4 == gid {print $1}') == "$login" ]]
[[ $(getent group | awk -F: -v gid="$gid" '$3 == gid {print $1 ":" $4}') == "$login:" ]]
[[ $(passwd -S "$login" | awk '{print $2}') == L ]]
for dir in "$home" "$home/.ssh"; do
    if [[ ! -e $dir && ! -L $dir ]]; then install -d -m 0755 "$dir"; fi
    [[ ! -L $dir && $(stat -c %u:%g:%a "$dir") == 0:0:755 ]]
done
step=keys
stage=$(mktemp -d /run/agent-editor.XXXXXXXX)
trap 'report_failure; rm -rf -- "$stage"' EXIT
cd "$stage"
printf 'ssh-ed25519 %s\n' "$1" > authorized_keys
ssh-keygen -l -f authorized_keys >/dev/null
step=sudoers
cat > agent-editor-work <<'WORK'
#!/bin/sh
set -eu
[ "$#" -eq 0 ] && [ "$(id -u)" = "$(id -u agent-work)" ] || exit 1
umask 077
cd /srv/agent-data/work/home
exec /usr/bin/env -i HOME=/srv/agent-data/work/home USER=agent-work LOGNAME=agent-work \
    SHELL=/bin/bash PATH=/opt/agent-node/bin:/opt/agent-python/bin:/usr/bin:/bin \
    TMPDIR=/srv/agent-data/work/tmp LANG=C.UTF-8 /usr/bin/setpriv --no-new-privs \
    /usr/bin/bash --noprofile --norc -c "${SSH_ORIGINAL_COMMAND:-exec /usr/bin/bash --noprofile --norc}"
WORK
cat > sudoers <<'SUDO'
Defaults!/usr/local/libexec/agent-editor-work !pam_session, !use_pty, env_keep += "SSH_ORIGINAL_COMMAND"
agent-editor ALL=(agent-work) NOPASSWD: NOSETENV: /usr/local/libexec/agent-editor-work ""
SUDO
visudo -cf sudoers >/dev/null
step=keys
if [[ ! -s /etc/ssh/ssh_host_ed25519_key ]]; then ssh-keygen -A; fi
step=config
cat > sshd_config <<'SSH'
Port 22
AddressFamily inet
HostKey /etc/ssh/ssh_host_ed25519_key
PidFile /run/agent-editor.pid
UsePAM yes
AllowUsers agent-editor
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
PubkeyAuthentication yes
AuthorizedKeysFile /home/agent-editor/.ssh/authorized_keys
StrictModes yes
PermitUserEnvironment no
PermitUserRC no
PermitTTY no
AllowAgentForwarding no
AllowStreamLocalForwarding no
AllowTcpForwarding local
X11Forwarding no
PermitTunnel no
PermitListen none
ForceCommand /usr/bin/sudo -n -u agent-work -- /usr/local/libexec/agent-editor-work
Subsystem sftp /usr/libexec/openssh/sftp-server
SSH
# Match the editor server port range inside the existing work preview policy.
printf 'PermitOpen' >> sshd_config
printf ' 127.0.0.1:%s' {3940..3999} >> sshd_config
printf '\n' >> sshd_config
/usr/sbin/sshd -t -f "$stage/sshd_config"
step=install
cat > agent-editor.service <<'UNIT'
[Unit]
Description=Agent local editor connection
BindsTo=agent.service
After=agent.service
RequiresMountsFor=/srv/agent-data
[Service]
Type=exec
ExecStartPre=/usr/bin/test -f /run/agent-egress.ready
ExecStart=/usr/sbin/sshd -D -e -f /etc/ssh/agent-editor.conf
# PAM can move SSH sessions out of the service cgroup.
ExecStopPost=-/usr/bin/loginctl terminate-user agent-editor
KillMode=control-group
PrivateTmp=yes
UNIT
changed=0
publish() {
    if ! cmp -s "$1" "$2"; then
        install -o root -g root -m "$3" "$1" "$2"
        restorecon "$2"
        changed=1
    fi
}
publish agent-editor-work /usr/local/libexec/agent-editor-work 0755
publish sudoers /etc/sudoers.d/agent-editor 0440
publish authorized_keys "$home/.ssh/authorized_keys" 0644
restorecon -R "$home"
publish sshd_config /etc/ssh/agent-editor.conf 0600
publish agent-editor.service /run/systemd/system/agent-editor.service 0644
step=start
if (( changed )); then
    systemctl daemon-reload
    systemctl restart agent-editor.service
else
    systemctl start agent-editor.service
fi
ROOT

# Pin the key supplied by the private serial peer before SSH connects.
trap 'echo "agent-editor:host-key" >&2' ERR
read -r type public _ < <(sudo -n /usr/bin/ssh-keygen -y -f /etc/ssh/ssh_host_ed25519_key)
[[ $type == ssh-ed25519 && $public =~ ^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$ ]]
printf '%s HOSTKEY %s\n' "$request" "$public" >&3
