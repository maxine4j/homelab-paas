"""Hermetic production upgrade checks; no Docker daemon or root required."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
SHA = "b" * 40
PREVIOUS_SHA = "a" * 40
IMAGE = "ghcr.io/maxine4j/homelab-paas"
UPGRADE_COMMANDS = [
    "config --quiet",
    "pull --policy always paas",
    "up -d --no-deps --pull never --wait --wait-timeout 120 paas",
]
HEALTH_COMMANDS = ["ps -q paas", "inspect paas-container"]


class UpgradeTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.etc = self.root / "etc"
        self.etc.mkdir()
        self.compose = self.etc / "docker-compose.yaml"
        template = (ROOT / "prod/etc/homelab-paas/docker-compose.yaml").read_text()
        self.installed = (template.replace("replace-with-release-tag-or-commit-sha", PREVIOUS_SHA)
                          .replace("envoyproxy/envoy:v1.37.0", "envoyproxy/envoy:custom")
                          .replace("platform: {}", "platform: {name: existing-platform}"))
        self.compose.write_text(self.installed)
        for name in ("config.yaml", "envoy.yaml", "env/service.env"):
            path = self.etc / name
            path.parent.mkdir(exist_ok=True)
            path.write_text("keep-secret\n")
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for name in ("bash", "mktemp", "rm", "mv"):
            (self.bin / name).symlink_to(shutil.which(name))
        self.executable("id", "#!/bin/sh\nprintf '0\\n'\n")
        self.executable("git", """#!/bin/sh
if [ "$1" = clone ]; then
    [ "$2" = --depth ] && [ "$3" = 1 ] && [ "$4" = --single-branch ] && [ "$5" = --branch ] && [ "$6" = main ] && [ "$7" = https://github.com/maxine4j/homelab-paas ] || exit 98
    [ "${TEST_FAIL:-}" != clone ] || exit 1
    for arg do destination=$arg; done
    printf '%s' "$destination" > "$TEST_CHECKOUT"
elif [ "$1" = -C ] && [ "$3" = rev-parse ] && [ "$4" = HEAD ]; then
    printf '%s\\n' "$TEST_SHA"
else
    exit 99
fi
""")
        self.executable("docker", """#!/bin/bash
if [[ "$1" == inspect ]]; then
    [[ "$2" == --format && "$4" == paas-container ]] || exit 98
    printf '%s\\n' 'inspect paas-container' >> "$TEST_LOG"
    printf '%s\\n' "$TEST_HEALTH"
    exit
fi
[[ "$1" == compose && "$2" == -f ]] || exit 98
file=$3
shift 3
[[ -f "$file" && "$file" == "$TEST_DIR/".docker-compose.upgrade.* ]] || exit 97
[[ $(< "$file") == *"ghcr.io/maxine4j/homelab-paas:$TEST_SHA"* ]] || exit 96
[[ $(< "$TEST_INSTALLED") == *"ghcr.io/maxine4j/homelab-paas:$TEST_PREVIOUS_SHA"* ]] || exit 95
printf '%s\\n' "$*" >> "$TEST_LOG"
case "$*" in
    'config --quiet') ;;
    'pull --policy always paas') ;;
    'up -d --no-deps --pull never --wait --wait-timeout 120 paas') ;;
    'ps -q paas') printf '%s\\n' paas-container ;;
    *) exit 94 ;;
esac
[[ "${TEST_FAIL:-}" != "$1" ]]
""")
        self.env = {
            **os.environ,
            "PATH": str(self.bin),
            "TEST_SHA": SHA,
            "TEST_PREVIOUS_SHA": PREVIOUS_SHA,
            "TEST_DIR": str(self.etc),
            "TEST_INSTALLED": str(self.compose),
            "TEST_HEALTH": "healthy",
            "TEST_LOG": str(self.root / "docker.log"),
            "TEST_CHECKOUT": str(self.root / "checkout-path"),
        }

    def executable(self, name, content):
        path = self.bin / name
        path.write_text(content)
        path.chmod(0o700)

    def run_upgrade(self):
        script = (ROOT / "prod/upgrade-paas.sh").read_text().replace(
            "config_dir=/etc/homelab-paas", "config_dir=" + str(self.etc)
        )
        return subprocess.run(
            [str(self.bin / "bash")], input=script, text=True,
            env=self.env, capture_output=True, timeout=10,
        )

    def commands(self):
        path = self.root / "docker.log"
        return path.read_text().splitlines() if path.exists() else []

    def assert_checkout_removed(self):
        path = self.root / "checkout-path"
        if path.exists():
            self.assertFalse(Path(path.read_text()).exists())
        self.assertEqual(list(self.etc.glob(".docker-compose.upgrade.*")), [])

    def test_replaces_only_paas_and_saves_image_pin_after_health_check(self):
        result = self.run_upgrade()
        self.assertEqual(result.returncode, 0, result.stderr)
        expected = self.installed.replace(PREVIOUS_SHA, SHA)
        self.assertEqual(self.compose.read_text(), expected)
        self.assertEqual(self.compose.stat().st_mode & 0o777, 0o600)
        for name in ("config.yaml", "envoy.yaml", "env/service.env"):
            self.assertEqual((self.etc / name).read_text(), "keep-secret\n")
        self.assertEqual(self.commands(), UPGRADE_COMMANDS + HEALTH_COMMANDS)
        self.assert_checkout_removed()

    def test_preparation_failures_leave_running_installation_untouched(self):
        for failure, expected in (("clone", []), ("config", UPGRADE_COMMANDS[:1]),
                                  ("pull", UPGRADE_COMMANDS[:2])):
            with self.subTest(failure=failure):
                (self.root / "docker.log").unlink(missing_ok=True)
                self.env["TEST_FAIL"] = failure
                result = self.run_upgrade()
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.compose.read_text(), self.installed)
                self.assertEqual(self.commands(), expected)
                self.assert_checkout_removed()

    def test_invalid_revision_fails_before_stopping(self):
        self.env["TEST_SHA"] = "not-a-sha"
        result = self.run_upgrade()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.commands(), [])
        self.assertEqual(self.compose.read_text(), self.installed)
        self.assert_checkout_removed()

    def test_missing_paas_image_fails_before_stopping(self):
        self.compose.write_text(self.installed.replace("    paas:", "    other:"))
        result = self.run_upgrade()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.commands(), [])
        self.assertIn(PREVIOUS_SHA, self.compose.read_text())
        self.assert_checkout_removed()

    def test_replacement_failure_preserves_previous_pin_and_reports_recovery(self):
        self.env["TEST_FAIL"] = "up"
        result = self.run_upgrade()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.compose.read_text(), self.installed)
        self.assertIn(f"{IMAGE}:{PREVIOUS_SHA}", result.stderr)
        self.assertIn("logs --tail=100 paas", result.stderr)
        self.assertEqual(self.commands(), UPGRADE_COMMANDS)
        self.assert_checkout_removed()

    def test_unhealthy_replacement_preserves_previous_pin(self):
        self.env["TEST_HEALTH"] = "unhealthy"
        result = self.run_upgrade()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.compose.read_text(), self.installed)
        self.assertIn(f"{IMAGE}:{PREVIOUS_SHA}", result.stderr)
        self.assertEqual(self.commands(), UPGRADE_COMMANDS + HEALTH_COMMANDS)
        self.assert_checkout_removed()

    def test_nonroot_or_missing_installation_fails_before_clone(self):
        self.executable("id", "#!/bin/sh\nprintf '1000\\n'\n")
        result = self.run_upgrade()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("sudo", result.stderr)
        self.executable("id", "#!/bin/sh\nprintf '0\\n'\n")
        self.compose.unlink()
        result = self.run_upgrade()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / "checkout-path").exists())
        self.assertEqual(self.commands(), [])


if __name__ == "__main__":
    unittest.main()
