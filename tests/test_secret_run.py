import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


SOURCE = Path(__file__).resolve().parents[1] / "items/skill/secrets/scripts"
SOPS = shutil.which("sops")
AGE_KEYGEN = shutil.which("age-keygen")


@unittest.skipUnless(SOPS and AGE_KEYGEN, "requires sops and age-keygen")
class SecretRunTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="secret-run-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = self.root / "store"
        self.store.mkdir()
        self.ciphertext = self.store / "common.enc.json"
        self.key = self.make_key("first.key")
        self.fallback = self.make_key("fallback/sops/age/keys.txt")
        self.skill = self.root / "skill"
        (self.skill / "config").mkdir(parents=True)
        shutil.copytree(SOURCE, self.skill / "scripts")
        (self.skill / "config/python").write_text(sys.executable + "\n", encoding="utf-8")
        self.runner = self.root / "secret-run"
        self.runner.symlink_to(self.skill / "scripts/secret-run")
        self.configure(self.key)
        self.entries = {"alpha": {"env": "ALPHA_KEY", "value": "fixture line 1\nfixture line 2"},
                        "beta": {"env": "BETA_KEY", "value": "fixture beta"}}
        self.encrypt(self.entries)
        self.env = dict(os.environ, ALPHA_UNRELATED="kept")
        self.env.pop("ALPHA_KEY", None)

    def make_key(self, name):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run([AGE_KEYGEN, "-o", str(path)], capture_output=True, check=True)
        return path

    def configure(self, path):
        (self.skill / "config/paths.json").write_text(json.dumps({
            "sops": SOPS, "age_key_file": str(path), "store": str(self.store),
        }), encoding="utf-8")

    def encrypt(self, entries):
        recipient = subprocess.check_output([AGE_KEYGEN, "-y", str(self.key)], text=True).strip()
        data = subprocess.run(
            [SOPS, "--config", os.devnull, "encrypt", "--age", recipient,
             "--filename-override", "common.enc.json"],
            input=json.dumps(entries).encode(), capture_output=True, check=True,
            env={"HOME": os.devnull, "XDG_CONFIG_HOME": os.devnull},
        ).stdout
        self.ciphertext.write_bytes(data)

    def invoke(self, *args, data=None, **env):
        return subprocess.run([str(self.runner), *args], input=data, capture_output=True,
                              env=dict(self.env, **env))

    def test_injection_and_exec_contract(self):
        child = (
            "import os; "
            "assert os.environ['ALPHA_KEY'] == 'fixture line 1\\nfixture line 2'; "
            "assert 'BETA_KEY' not in os.environ; "
            "assert os.environ['ALPHA_UNRELATED'] == 'kept'; "
            "raise SystemExit(23)"
        )
        result = self.invoke("alpha", "--", sys.executable, "-I", "-c", child, BETA_KEY="old")
        self.assertEqual((result.returncode, result.stdout, result.stderr), (23, b"", b""))
        collision = self.invoke("alpha", "--", "/bin/true", ALPHA_KEY="")
        self.assertEqual(collision.returncode, 2)
        self.assertEqual(self.invoke("unknown", "--", "/bin/true").returncode, 2)
        self.assertEqual(self.invoke("alpha", "--", str(self.root / "missing")).returncode, 127)
        self.assertEqual(self.invoke("alpha", "--", str(self.ciphertext)).returncode, 126)
        self.assertEqual(self.invoke("--file", "alpha").returncode, 3)

    def test_check_can_validate_a_snapshot_and_list_needs_no_key(self):
        data = self.ciphertext.read_bytes()
        result = self.invoke("--check", "--stdin", data=data)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(hashlib.sha256(data).hexdigest().encode(), result.stdout)
        self.assertNotIn(b"fixture", result.stdout + result.stderr)
        self.key.unlink()
        self.assertEqual(self.invoke("--list").stdout, b"alpha\nbeta\n")
        self.assertEqual(self.invoke("--check", "alpha").returncode, 1)

    def test_wrong_key_does_not_use_inherited_or_default_identity(self):
        self.configure(self.fallback)
        xdg = self.root / "correct-identity"
        default = xdg / "sops/age"
        default.mkdir(parents=True)
        shutil.copy2(self.key, default / "keys.txt")
        marker = self.root / "executed"
        result = self.invoke(
            "--check", "alpha", HOME=str(xdg), XDG_CONFIG_HOME=str(xdg),
            SOPS_AGE_KEY_FILE=str(self.key), SOPS_AGE_KEY_CMD="/usr/bin/touch " + str(marker),
            SOPS_AGE_SSH_PRIVATE_KEY_CMD="/usr/bin/touch " + str(marker),
        )
        self.assertEqual(result.returncode, 1)
        self.assertFalse(marker.exists())
        self.assertNotIn(b"fixture", result.stdout + result.stderr)

    def test_invalid_permissions_and_store_fail_closed(self):
        self.key.chmod(0o644)
        self.assertEqual(self.invoke("alpha", "--", "/bin/true").returncode, 1)
        self.key.chmod(0o600)
        self.entries["beta"]["env"] = "ALPHA_KEY"
        self.encrypt(self.entries)
        self.assertEqual(self.invoke("alpha", "--", "/bin/true").returncode, 1)
        self.ciphertext.write_text(json.dumps(self.entries), encoding="utf-8")
        result = self.invoke("--list")
        self.assertEqual((result.returncode, result.stdout), (1, b""))
        self.assertNotIn(b"fixture", result.stderr)


if __name__ == "__main__":
    unittest.main()
