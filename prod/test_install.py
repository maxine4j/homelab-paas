"""Exercise the Bash installer's terminal, host state and Docker boundaries."""

import errno
import os
from pathlib import Path
import pty
import select
import shutil
import subprocess
import sys
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[1]
HEAD = "a" * 40
ANCESTOR = "b" * 40
DIGEST = "sha256:" + "c" * 64
TOKEN = 'do-token"private'
KEY = "tskey-auth-private"
CODE = "ABCDEFGHIJKLMNO1"
INPUT = f"example.test\n{TOKEN}\n"


class InstallerTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.env = {**os.environ, "TEST_ROOT": str(self.root), "TEST_SCENARIO": "clean"}
        self.etc = self.root / "etc"
        self.var = self.root / "var"
        self.runtime = self.root / "run"
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.env["PATH"] = str(self.bin)
        for name in ("bash", "install", "mktemp", "mv", "rm", "stty"):
            (self.bin / name).symlink_to(shutil.which(name))
        self.executable("id", "#!/bin/sh\nprintf '0\\n'\n")
        self.executable("uname", "#!/bin/sh\nprintf 'Linux\\n'\n")
        self.executable("flock", "#!/bin/sh\nexit 0\n")
        self.executable("timeout", '#!/bin/sh\nshift\nexec "$@"\n')
        self.executable("sleep", "#!/bin/sh\nexit 0\n")
        self.executable("curl", f"""#!/bin/sh
for ref do :; done
case "$ref" in
    */main) printf '%s\\n' '{HEAD}' ;;
    */{HEAD}~1) printf '%s\\n' '{ANCESTOR}' ;;
    *) exit 99 ;;
esac
""")
        self.executable("docker", f"#!{sys.executable}\n" + DOCKER)

    def executable(self, name, content):
        path = self.bin / name
        path.write_text(content)
        path.chmod(0o700)

    def script(self):
        return (ROOT / "prod/install.sh").read_text().replace(
            "config_dir=/etc/paas", "config_dir=" + str(self.etc)
        ).replace(
            "state_dir=/var/lib/paas", "state_dir=" + str(self.var)
        ).replace(
            "runtime_dir=/run/paas", "runtime_dir=" + str(self.runtime)
        ).replace("SECONDS + 300", "SECONDS + 3")

    def run_installer(self, scenario="clean", prompts=(), trace=False):
        env = {**self.env, "TEST_SCENARIO": scenario}
        script = self.script().encode()
        pid, terminal = pty.fork()
        if pid == 0:
            try:
                arguments = [str(self.bin / "bash"), *(["-x"] if trace else [])]
                result = subprocess.run(arguments, input=script, env=env)
                os._exit(result.returncode)
            except BaseException:
                os._exit(99)
        output = b""
        sent = 0
        deadline = time.monotonic() + 12
        try:
            while time.monotonic() < deadline:
                if not select.select([terminal], [], [], 0.1)[0]:
                    continue
                try:
                    data = os.read(terminal, 65536)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    break
                if not data:
                    break
                output += data
                if sent < len(prompts):
                    prompt, answer = prompts[sent]
                    if prompt.encode() in output:
                        os.write(terminal, answer.encode() + b"\n")
                        sent += 1
            else:
                os.kill(pid, 9)
                self.fail(output.decode())
        finally:
            os.close(terminal)
            _, status = os.waitpid(pid, 0)
        self.assertEqual(sent, len(prompts), output.decode())
        return os.waitstatus_to_exitcode(status), output.decode()

    def test_install_falls_back_only_from_unpublished_main_and_keeps_input_private(self):
        status, output = self.run_installer(prompts=FRESH_INPUT, trace=True)
        self.assertEqual(status, 0, output)
        self.assertIn("https://paas.internal.example.test", output)
        self.assertIn(CODE, output)
        for secret in (TOKEN, KEY):
            self.assertNotIn(secret, output)
            self.assertNotIn(secret, (self.root / "docker.log").read_text())
        self.assertIn(ANCESTOR, (self.root / "docker.log").read_text())
        self.assertIn(
            "--health-cmd wget -q -Y off -O /dev/null http://127.0.0.1:8080/health "
            "--health-interval 5s --health-timeout 3s --health-retries 10",
            (self.root / "docker.log").read_text(),
        )
        self.assertEqual(
            (self.var / "platform/update/image").read_text(),
            "ghcr.io/maxine4j/homelab-paas@" + DIGEST + "\n",
        )
        self.assertEqual(self.runtime.stat().st_mode & 0o777, 0o700)
        self.assertFalse((self.runtime / "enrollment.key").exists())

    def test_resume_after_key_consumption_waits_for_approval_without_new_input(self):
        status, output = self.run_installer("pending", FRESH_INPUT)
        self.assertNotEqual(status, 0, output)
        self.assertIn("Approve the gateway", output)
        self.assertNotIn(CODE, output)
        status, output = self.run_installer("resume")
        self.assertEqual(status, 0, output)
        self.assertIn(CODE, output)
        self.assertNotIn("Tailscale enrollment key:", output)
        self.assertNotIn("DigitalOcean API token:", output)

    def test_resume_saved_initialization_without_reentering_credentials(self):
        status, output = self.run_installer("interrupted", FRESH_INPUT[:2])
        self.assertNotEqual(status, 0, output)
        self.assertTrue((self.etc / ".bootstrap.yaml").exists())
        status, output = self.run_installer("resume", FRESH_INPUT[2:])
        self.assertEqual(status, 0, output)
        self.assertIn(CODE, output)

    def test_completed_install_does_not_issue_another_code(self):
        status, output = self.run_installer(prompts=FRESH_INPUT)
        self.assertEqual(status, 0, output)
        status, output = self.run_installer("complete")
        self.assertEqual(status, 0, output)
        self.assertIn("Sign in with your passkey", output)
        self.assertNotIn(CODE, output)
        self.assertEqual((self.root / "docker.log").read_text().count("setup-code"), 1)

    def test_registry_errors_abort_without_selecting_an_older_commit(self):
        status, output = self.run_installer("registry-error")
        self.assertNotEqual(status, 0, output)
        self.assertIn("GHCR could not check", output)
        self.assertNotIn(ANCESTOR, (self.root / "docker.log").read_text())


FRESH_INPUT = (
    ("Base domain:", "example.test"),
    ("DigitalOcean API token:", TOKEN),
    ("One-time, non-ephemeral Tailscale enrollment key:", KEY),
)

DOCKER = f"""
import os
from pathlib import Path
import sys

root = Path(os.environ["TEST_ROOT"])
scenario = os.environ["TEST_SCENARIO"]
args = sys.argv[3:]
with (root / "docker.log").open("a") as out:
    print(*args, file=out)
command = args[0]
if command == "version":
    print("28.0.1")
elif command == "manifest":
    if scenario == "registry-error":
        sys.exit("connection timed out")
    if args[-1].endswith(":{HEAD}"):
        sys.exit("manifest unknown")
    assert args[-1].endswith(":{ANCESTOR}")
    print("published")
elif command == "pull":
    print("Digest: {DIGEST}")
elif command == "image":
    if "--format" in args:
        print("image-id")
elif command == "run":
    assert "--network" in args and "none" in args
    assert "/var/run/docker.sock:/var/run/docker.sock" not in args
    assert "--log-driver" in args
    mode = args[-1]
    if mode == "protocol":
        print("1")
    elif mode in ("initialize", "identity"):
        pending = root / "etc/.bootstrap.yaml"
        if mode == "initialize":
            if not pending.exists():
                assert sys.stdin.read() == {INPUT!r}
                pending.write_text("staged")
            if scenario == "interrupted":
                sys.exit(1)
            pending.unlink()
            (root / "etc/config.yaml").write_text("configured")
        state = "complete" if scenario == "complete" else "incomplete"
        print("paas-0123456789abcdef\\tpaas.internal.example.test\\t" + state)
    elif mode == "setup-code":
        print("{CODE}\\t999999")
    else:
        sys.exit(98)
elif command == "container":
    if args[-1].endswith("-updater") or not (root / "running").exists():
        sys.exit(1)
    print("container image-id true paas-0123456789abcdef control-plane")
elif command == "create":
    print("container")
elif command == "start":
    (root / "running").touch()
elif command == "exec":
    key = root / "run/enrollment.key"
    consumed = root / "consumed"
    if key.exists():
        assert key.read_text() == "{KEY}\\n"
        assert key.stat().st_mode & 0o777 == 0o600
        key.unlink()
        consumed.touch()
    if not consumed.exists():
        print("waiting-for-key\\tbootstrap-key-required\\ttrue\\tfalse\\twaiting-for-route\\tfalse")
    elif scenario == "pending":
        print("pending-approval\\tdevice-approval\\ttrue\\ttrue\\twaiting-for-route\\tfalse")
    else:
        print("enrolled\\tready\\ttrue\\ttrue\\tverified\\ttrue")
else:
    sys.exit(99)
"""
