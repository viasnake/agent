#!/bin/bash
set -euo pipefail

source_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# Verified, relocatable runtimes; never replace the operating system interpreters.
NODE_VERSION=26.15.0
PYTHON_VERSION=3.14.11
PYTHON_BUILD=20261211

download_runtime() {
  local url=$1 checksum=$2 destination=$3
  curl --fail --location --silent --show-error --proto '=https' --proto-redir '=https' \
    --retry 3 --connect-timeout 15 --max-time 300 "$url" --output "$destination" || return
  if ! printf '%s  %s\n' "$checksum" "$destination" | sha256sum --check --status; then
    echo "Runtime checksum mismatch: $destination" >&2
    return 1
  fi
}

prepare_runtimes() {
  local destination=$1 node_arch python_arch node_hash python_hash
  case "$(uname -m)" in
    x86_64)
      node_arch=x64
      python_arch=x86_64
      node_hash=8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6
      python_hash=aaa35bdf0d0e1319bebdeb87b480c990ad47aecf3d76ac20bcfcb4f482907aaa
      ;;
    aarch64)
      node_arch=arm64
      python_arch=aarch64
      node_hash=9e5b85bcf94d014fa1790a3215f9d72974ad5832fa9f9b9459fa01d415fd30af
      python_hash=e3f52f9be7062b915c5c45d3d7f91dd757f3e28c9ad4e76d19f8fc75b0c8797e
      ;;
    *) echo 'Supported CPUs: x86-64 and ARM64' >&2; return 1 ;;
  esac
  local node_archive="node-v${NODE_VERSION}-linux-${node_arch}.tar.xz"
  local python_archive="cpython-${PYTHON_VERSION}+${PYTHON_BUILD}-${python_arch}-unknown-linux-gnu-install_only_stripped.tar.gz"
  download_runtime "https://nodejs.org/download/release/v${NODE_VERSION}/${node_archive}" \
    "$node_hash" "$destination/node.tar.xz" || return
  download_runtime "https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_BUILD}/${python_archive}" \
    "$python_hash" "$destination/python.tar.gz" || return
  mkdir "$destination/node" || return
  tar -xJf "$destination/node.tar.xz" -C "$destination/node" --strip-components=1 --no-same-owner || return
  tar -xzf "$destination/python.tar.gz" -C "$destination" --no-same-owner || return
  "$destination/node/bin/node" --version || return
  "$destination/python/bin/python3" -I -B -c 'import ssl, sqlite3, venv, ensurepip; import sys; print(sys.version)'
}

usage() {
  cat <<'EOF'
Usage: bash install/install.sh [options]
  --data-dir PATH     Persistent data directory (default: /srv/agent-data)
  --listen IP         Listen address (default: 0.0.0.0)
  --origin URL        Exact loopback browser origin; repeat as needed
  --update            Update a stopped installation, preserving settings and data
  --hot-update        Update only the application after active work finishes
  --build-only        Download runtimes and build without sudo or installation
  -h, --help          Show this help without downloading or changing anything

Run as a regular user on prepared Fedora Cloud Base 45. Installation uses sudo
for OS dependencies, dedicated runtime deployment and systemd service startup.
Stop agent.service explicitly before --update. --hot-update requires a running
installation with hot update support. Storage is never created or mounted.
EOF
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0

build_only=0
update=0
hot_update=0
install_args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --build-only) build_only=1; shift ;;
    --update) update=1; install_args+=("$1"); shift ;;
    --hot-update) hot_update=1; install_args+=("$1"); shift ;;
    --data-dir|--listen|--origin)
      if [[ $# -lt 2 || -z "$2" || "$2" == --* ]]; then
        echo "Missing value for $1" >&2
        exit 64
      fi
      install_args+=("$1" "$2")
      shift 2
      ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 64 ;;
  esac
done
if [[ "$build_only" == 1 && ${#install_args[@]} -ne 0 ]]; then
  echo '--build-only cannot be combined with installation options' >&2
  exit 64
fi
if [[ ( "$update" == 1 || "$hot_update" == 1 ) && ${#install_args[@]} -ne 1 ]]; then
  echo 'Update modes cannot be combined with other installation options' >&2
  exit 64
fi
case "$(uname -sm)" in
  'Linux x86_64'|'Linux aarch64') ;;
  *) echo 'A Linux x86-64 or ARM64 host is required' >&2; exit 1 ;;
esac

if [[ "$build_only" == 0 ]]; then
  if [[ "$(id -u)" == 0 ]]; then
    echo 'Run without sudo; the installer requests sudo only for system changes' >&2
    exit 1
  fi
  unset ID VERSION_ID VARIANT_ID
  source /etc/os-release
  if [[ "${ID:-}" != fedora || "${VARIANT_ID:-}" != cloud || "${VERSION_ID:-}" != 45 || ! -d /run/systemd/system ]]; then
    echo 'A running Fedora Cloud Base 45 systemd host is required' >&2
    exit 1
  fi
  if [[ "$hot_update" == 0 ]]; then
    if sudo /usr/bin/systemctl is-active --quiet agent.service; then
      echo 'Stop agent.service explicitly before installation or update' >&2
      exit 1
    fi
    sudo /usr/bin/dnf install -y acl ca-certificates /usr/bin/curl git-core gzip \
      libatomic libselinux-utils libstdc++ nftables \
      openssh-clients openssl policycoreutils procps-ng shadow-utils sudo tar util-linux xz
  fi
fi
if [[ "$hot_update" == 1 ]]; then
  export PATH="/opt/agent-node/bin:/opt/agent-python/bin:/usr/bin:/bin"
else
  for binary in curl tar xz sha256sum; do
    command -v "$binary" >/dev/null || { echo "Missing dependency: $binary" >&2; exit 1; }
  done
  runtime_root="$(mktemp -d)"
  trap 'rm -rf -- "${runtime_root:?}"' EXIT
  prepare_runtimes "$runtime_root"
  export PATH="$runtime_root/node/bin:$runtime_root/python/bin:/usr/bin:/bin"
fi
unset NODE_OPTIONS NODE_PATH PYTHONHOME PYTHONPATH
if [[ "$hot_update" == 1 ]]; then
  if [[ "$(/opt/agent-node/bin/node --version)" != "v$NODE_VERSION" ||
      "$(/opt/agent-python/bin/python3 --version)" != "Python $PYTHON_VERSION" ]]; then
    echo 'Installed runtime versions differ; use a stopped update' >&2
    exit 1
  fi
fi
cd "$source_root"
npm ci --ignore-scripts --no-audit --no-fund --no-update-notifier --no-color
npm --no-update-notifier run build
if [[ "$build_only" == 1 ]]; then
  echo 'Build complete; no installation or service changes were made'
  exit 0
fi

if [[ "$hot_update" == 1 ]]; then
  sudo /opt/agent-python/bin/python3 -E -s -B /opt/agent/install/install.py "$source_root" --hot-update
  echo 'Agent application updated.'
  exit 0
fi

sudo "$runtime_root/python/bin/python3" -E -s -B "$source_root/install/install.py" \
  "$source_root" "$runtime_root/node" "$runtime_root/python" "${install_args[@]}"
if [[ "$update" == 1 ]]; then
  sudo /usr/bin/systemctl start agent.service
else
  sudo /usr/bin/systemctl enable --now agent.service
fi
echo 'Installed. Open the configured loopback URL in the host browser.'
