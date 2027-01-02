"""Production upgrade checks with a fake Docker Engine CLI."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


PROD = Path(__file__).resolve().parent
REPOSITORY = "ghcr.io/maxine4j/homelab-paas"
PREVIOUS = f"{REPOSITORY}:{'a' * 40}"
REVISION = "b" * 40


class UpgradeTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.etc = self.root / "etc"
        self.etc.mkdir()
        self.pin = self.etc / "image"
        self.pin.write_text(PREVIOUS + "\n")
        self.config = self.etc / "config.yaml"
        self.config.write_text("keep-existing-config\n")
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for command in ("bash", "mktemp", "rm", "mv", "mkdir", "cp", "sleep"):
            (self.bin / command).symlink_to(shutil.which(command))
        self.executable("id", "#!/bin/sh\nprintf '0\\n'\n")
        self.executable("git", """#!/bin/sh
case "$1" in
    clone) for arg do destination=$arg; done
           mkdir -p "$destination/prod"
           cp "$TEST_LAUNCH" "$destination/prod/control-plane.sh" ;;
    -C) printf '%s\\n' "$TEST_REVISION" ;;
    *) exit 99 ;;
esac
""")
        self.executable("docker", """#!/bin/bash
printf '%s\\n' "$*" >> "$TEST_LOG"
case "$1 $2" in
    'container inspect')
        [[ "$3" == --format ]] || exit 1
        printf '%s\\n' 'old-id old-image prod control-plane' ;;
    'image inspect') printf '%s\\n' old-image ;;
    'start candidate-id') [[ ${TEST_FAIL:-} != start ]] ;;
    'start old-id'|'stop old-id'|'rename old-id'|'rm old-id'|'rm -f') ;;
    *) case "$1" in
        pull) [[ ${TEST_FAIL:-} != pull ]] ;;
        create) printf '%s\\n' candidate-id ;;
        inspect) printf '%s\\n' "$TEST_HEALTH" ;;
        *) exit 98 ;;
    esac ;;
esac
""")
        self.env = {
            **os.environ,
            "PATH": str(self.bin),
            "TEST_REVISION": REVISION,
            "TEST_LAUNCH": str(PROD / "control-plane.sh"),
            "TEST_LOG": str(self.root / "docker.log"),
            "TEST_HEALTH": "healthy",
        }

    def executable(self, name, content):
        path = self.bin / name
        path.write_text(content)
        path.chmod(0o700)

    def run_upgrade(self):
        script = (PROD / "upgrade-paas.sh").read_text().replace(
            "config_dir=/etc/homelab-paas", f"config_dir={self.etc}"
        )
        return subprocess.run(
            [str(self.bin / "bash")], input=script, text=True, env=self.env,
            capture_output=True, timeout=10,
        )

    def commands(self):
        log = self.root / "docker.log"
        return log.read_text() if log.exists() else ""

    def test_healthy_replacement_commits_pin(self):
        result = self.run_upgrade()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.pin.read_text(), f"{REPOSITORY}:{REVISION}\n")
        self.assertEqual(self.pin.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.config.read_text(), "keep-existing-config\n")
        self.assertIn("create --name homelab-paas-prod", self.commands())
        self.assertTrue(self.commands().endswith("rm old-id\n"))

    def test_pull_failure_leaves_current_container_and_pin(self):
        self.env["TEST_FAIL"] = "pull"
        result = self.run_upgrade()
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("stop old-id", self.commands())
        self.assertEqual(self.pin.read_text(), PREVIOUS + "\n")

    def test_unhealthy_replacement_restores_previous_container(self):
        self.env["TEST_HEALTH"] = "unhealthy"
        result = self.run_upgrade()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.pin.read_text(), PREVIOUS + "\n")
        self.assertTrue(self.commands().endswith(
            "rm -f candidate-id\nrename old-id homelab-paas-prod\nstart old-id\n"
        ))

    def test_missing_pin_fails_before_docker(self):
        self.pin.unlink()
        self.assertNotEqual(self.run_upgrade().returncode, 0)
        self.assertEqual(self.commands(), "")
