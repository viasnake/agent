#!/bin/bash
# Configuration-only deployment. The VM controller has already verified the
# instance and stopped agent.service using the normal cold update protocol.
set -euo pipefail
[[ $# == 1 && $1 == --update ]]
[[ $(systemctl show agent.service -p ActiveState --value) == inactive ]]
sudo -n /opt/agent-python/bin/python3 -I -B - "$(cat install/port)" <<'PY'
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile


def updated_config(original, port):
    if not 1024 <= port <= 65535 or 3000 <= port < 4000:
        raise ValueError("Invalid host port")
    config = json.loads(original)
    server = config["server"]
    origins = server["origins"]
    if (server.get("port") != 8080 or not isinstance(origins, list)
            or len(origins) != 2 or not re.fullmatch(r"http://127\.0\.0\.1:[0-9]+", origins[0])
            or origins[1] != origins[0].replace("127.0.0.1", "localhost")):
        raise ValueError("Expected the managed loopback origins")
    server["origins"] = [f"http://127.0.0.1:{port}", f"http://localhost:{port}"]
    return (json.dumps(config, indent=2) + "\n").encode()


def replace(path, info, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        temp = Path(out.name)
        try:
            out.write(data)
            out.flush()
            os.fchown(out.fileno(), info.st_uid, info.st_gid)
            os.fchmod(out.fileno(), stat.S_IMODE(info.st_mode))
            os.fsync(out.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)
    subprocess.run(["/usr/sbin/restorecon", str(path)], check=True)


def main(port):
    path = Path("/etc/agent/config.yaml")
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or info.st_uid != 0 or info.st_mode & 0o022 or info.st_size > 1024 * 1024):
        raise ValueError("Unexpected Agent configuration file")
    original = path.read_bytes()
    updated = updated_config(original, port)
    try:
        if original != updated:
            replace(path, info, updated)
        subprocess.run(["/usr/bin/systemctl", "start", "agent.service"], check=True)
    except Exception:
        if original != updated:
            replace(path, info, original)
        raise


if __name__ == "__main__":
    main(int(sys.argv[1]))
PY
