import os
import subprocess
import sys


class KeyStore:
    service = "ark-ma-workbench"

    def __init__(self):
        self.value = os.environ.get("ARK_API_KEY")
        if not self.value and sys.platform == "darwin":
            result = self.security("find-generic-password", "-w")
            if result.returncode == 0:
                self.value = result.stdout.rstrip("\n")

    def security(self, command, *args):
        return subprocess.run(
            ["/usr/bin/security", command, "-s", self.service, "-a", "ark", *args],
            capture_output=True,
            check=False,
            text=True,
        )

    def set(self, value, remember):
        if remember and (
            sys.platform != "darwin" or self.security("add-generic-password", "-U", "-w", value).returncode
        ):
            raise RuntimeError("Keychain write failed")
        self.value = value

    def clear(self):
        if sys.platform == "darwin":
            if self.security("delete-generic-password").returncode not in {0, 44}:
                raise RuntimeError("Keychain delete failed")
        self.value = None

    def status(self):
        return {
            "has_key": bool(self.value),
            "masked_key": "ark-…" + self.value[-4:]
            if self.value and len(self.value) > 4
            else ("••••" if self.value else None),
        }
