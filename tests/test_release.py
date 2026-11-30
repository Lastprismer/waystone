import hashlib
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest


RELEASE = Path(__file__).resolve().parents[1] / "script/release.py"
SHA = "a" * 40


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="waystone-release-test-")
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name).resolve()
        self.repo = self.work / "source"
        self.repo.mkdir()
        self.archive = self.work / "release's archive.tar.gz"
        self.stage = self.work / "release stage"

    def invoke(self, *args, check=True, script=RELEASE):
        return subprocess.run([sys.executable, "-I", str(script), *args], cwd=self.work,
                              check=check, text=True, capture_output=True)

    def test_git_snapshot_and_connector_command(self):
        source_file = self.repo / "items/payload"
        source_file.parent.mkdir()
        source_file.write_text("committed payload", encoding="utf-8")
        source_file.chmod(0o755)
        (self.repo / "items/reference").symlink_to("payload")
        (self.repo / "targets").mkdir()
        (self.repo / "targets/example.json").write_text("{}", encoding="utf-8")
        old_entrypoint = self.repo / "waystone.py"
        old_entrypoint.write_text(
            """import json, os, pathlib, sys
root = pathlib.Path.cwd()
print(json.dumps({
    "revision": (root / ".waystone-revision").read_text().strip(),
    "content": (root / "items/reference").read_text(),
    "executable": os.access(root / "items/payload", os.X_OK),
    "entrypoint": str(pathlib.Path(__file__).relative_to(root)),
    "checkout_artifacts": os.environ.get("WAYSTONE_CHECKOUT_ARTIFACTS"),
    "target": pathlib.Path(sys.argv[-1]).name,
    "args": sys.argv[1:-2],
}))
""", encoding="utf-8",
        )
        self.git("init", "-q")
        old_revision = self.commit_fixture("root entrypoint")
        previous_archive = self.work / "previous-release.tar.gz"
        self.git("-c", "tar.umask=022", "archive", "--format=tar.gz", "-o",
                 str(previous_archive), old_revision, "--", "waystone.py", "items", "targets")

        (self.repo / "script").mkdir()
        new_entrypoint = self.repo / "script/waystone.py"
        old_entrypoint.rename(new_entrypoint)
        release = self.repo / "script/release.py"
        shutil.copyfile(RELEASE, release)
        new_revision = self.commit_fixture("entrypoint under script")
        source_file.write_text("working copy change", encoding="utf-8")

        for revision, entrypoint, pack_args in (
            (old_revision, "waystone.py", ("--repo", str(self.repo))),
            (new_revision, "script/waystone.py", ()),
        ):
            with self.subTest(revision=revision, entrypoint=entrypoint):
                identity = json.loads(self.invoke(
                    "pack", "--revision", revision, "--output", str(self.archive),
                    *pack_args, script=release,
                ).stdout)
                self.assertEqual(identity["revision"], revision)
                with tarfile.open(self.archive) as package:
                    self.assertIn(entrypoint, package.getnames())
                    self.assertNotIn("script/release.py", package.getnames())
                self.assert_runs_archive(self.archive, revision, identity["sha256"], entrypoint, release)

        digest = hashlib.sha256(previous_archive.read_bytes()).hexdigest()
        self.assert_runs_archive(previous_archive, old_revision, digest, "waystone.py", release)

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.repo, check=True,
                              text=True, capture_output=True).stdout.strip()

    def commit_fixture(self, message):
        self.git("add", "-A")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null",
                 "commit", "-qm", message)
        return self.git("rev-parse", "HEAD")

    def assert_runs_archive(self, archive, revision, digest, entrypoint, release):
        args = ["--revision", revision, "--sha256", digest,
                "--archive", str(archive), "--target", "example",
                "--release-root", str(self.stage), "--", "check", "--takeover"]
        expected = {
            "revision": revision,
            "content": "committed payload",
            "executable": True,
            "entrypoint": entrypoint,
            "target": "example.json",
            "args": ["check", "--takeover"],
        }
        self.assertEqual(json.loads(self.invoke("run", *args, script=release).stdout),
                         {**expected, "checkout_artifacts": str(self.repo / "artifacts")})
        connector = self.invoke("command", *args, script=release).stdout
        env = os.environ.copy()
        env.pop("WAYSTONE_CHECKOUT_ARTIFACTS", None)
        rerun = subprocess.run(["/bin/sh", "-c", connector], check=True, env=env,
                               text=True, capture_output=True)
        self.assertEqual(json.loads(rerun.stdout), {**expected, "checkout_artifacts": None})
        self.assertEqual([path.name for path in self.stage.iterdir()], [".lock"])

    def test_remote_python_command(self):
        args = ["--revision", SHA, "--sha256", "0" * 64,
                "--archive", str(self.archive), "--target", "example", "--", "check"]
        for options, expected in (
            ([], "python3"),
            (["--remote-python", "/home/user/uv python/bin/python3.12"],
             "/home/user/uv python/bin/python3.12"),
        ):
            with self.subTest(expected=expected):
                result = self.invoke("command", *options, *args)
                words = shlex.split(result.stdout)
                self.assertEqual(words[:3], [expected, "-I", "-c"])
                self.assertEqual(words[4], "receive")
                self.assertEqual(words[-2:], ["<", str(self.archive)])

    def test_remote_python_rejects_blank_values(self):
        for action in ("command", "run"):
            for value in ("", "   "):
                with self.subTest(action=action, value=value):
                    result = self.invoke(action, "--revision", SHA, "--sha256", "0" * 64,
                                         "--archive", str(self.archive), "--target", "example",
                                         "--remote-python", value, "--", "check", check=False)
                    self.assertEqual(result.returncode, 2)
                    self.assertIn("expected a nonempty Python path or command name", result.stderr)

    def test_rejects_mismatched_archive_revision_before_running_it(self):
        with tarfile.open(self.archive, "w", pax_headers={"comment": "b" * 40}) as package:
            self.add_file(package, "waystone.py", b"print('must not run')\n")
        result = self.receive_fixture()
        self.assertEqual(result.returncode, 1)
        self.assertIn("Git commit does not match", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_rejects_archive_paths_outside_staging(self):
        with tarfile.open(self.archive, "w", pax_headers={"comment": SHA}) as package:
            self.add_file(package, "items/../../outside", b"unexpected write")
        result = self.receive_fixture()
        self.assertEqual(result.returncode, 1)
        self.assertIn("unexpected archive path", result.stderr)
        self.assertFalse((self.stage / "outside").exists())

    def test_rejects_archive_paths_next_to_script_entrypoint(self):
        for path in ("script/release.py", "script/waystone.py/extra"):
            with self.subTest(path=path):
                with tarfile.open(self.archive, "w", pax_headers={"comment": SHA}) as package:
                    self.add_file(package, path, b"unexpected write")
                result = self.receive_fixture()
                self.assertEqual(result.returncode, 1)
                self.assertIn("unexpected archive path: " + path, result.stderr)

    def test_rejects_wrong_archive_digest_before_extraction(self):
        self.archive.write_bytes(b"unverified content")
        result = self.receive_fixture(digest="0" * 64)
        self.assertEqual(result.returncode, 1)
        self.assertIn("SHA-256 does not match", result.stderr)

    def receive_fixture(self, digest=None):
        digest = digest or hashlib.sha256(self.archive.read_bytes()).hexdigest()
        return self.invoke("run", "--revision", SHA, "--sha256", digest,
                           "--archive", str(self.archive), "--target", "example",
                           "--release-root", str(self.stage), "--", "check", check=False)

    def add_file(self, archive, name, contents):
        member = tarfile.TarInfo(name)
        member.size = len(contents)
        archive.addfile(member, io.BytesIO(contents))


if __name__ == "__main__":
    unittest.main()
