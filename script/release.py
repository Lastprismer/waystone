#!/usr/bin/env python3
"""Run Waystone against a pinned Git snapshot, on this host or over SSH."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile


ENTRYPOINTS = ("script/waystone.py", "waystone.py")
SOURCE_DIRS = ("items", "targets")
ACTIONS = {"plan", "check", "apply", "status", "verify", "doctor",
           "retire", "mark-local", "mark-package", "prune-artifacts"}
DEFAULT_RELEASE_ROOT = "~/.local/state/waystone/releases"


class ReleaseError(Exception):
    pass


def full_revision(value):
    if not re.fullmatch(r"(?:[a-f0-9]{40}|[a-f0-9]{64})", value):
        raise argparse.ArgumentTypeError("expected a full Git commit SHA")
    return value


def archive_digest(value):
    if not re.fullmatch(r"[a-f0-9]{64}", value):
        raise argparse.ArgumentTypeError("expected an archive SHA-256 digest")
    return value


def target_name_or_path(value):
    if not Path(value).is_absolute() and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", value):
        raise argparse.ArgumentTypeError("expected a target name or an absolute JSON path")
    return value


def remote_python(value):
    if not value.strip():
        raise argparse.ArgumentTypeError("expected a nonempty Python path or command name")
    return value


def digest_stream(stream, output=None):
    digest = hashlib.sha256()
    for data in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(data)
        if output is not None:
            output.write(data)
    return digest.hexdigest()


def pack(args):
    output = Path(args.output).absolute()
    repo = Path(args.repo)
    revision = subprocess.check_output(
        ["git", "rev-parse", "--verify", "--end-of-options", args.revision + "^{commit}"],
        cwd=repo, text=True,
    ).strip()
    entries = subprocess.check_output(
        ["git", "ls-tree", "--full-tree", "--name-only", revision, "--", *ENTRYPOINTS],
        cwd=repo, text=True,
    ).splitlines()
    entrypoint = next((entry for entry in ENTRYPOINTS if entry in entries), None)
    if entrypoint is None:
        raise ReleaseError("Git commit is missing a Waystone entrypoint")
    with tempfile.TemporaryDirectory(dir=output.parent, prefix=".waystone-pack-") as temp:
        archive = Path(temp) / "release.tar.gz"
        subprocess.run(
            ["git", "-c", "tar.umask=022", "archive", "--format=tar.gz",
             "-o", str(archive), revision, "--", entrypoint, *SOURCE_DIRS],
            cwd=repo, check=True,
        )
        with archive.open("rb") as source:
            digest = digest_stream(source)
        archive.replace(output)
    print(json.dumps({"revision": revision, "sha256": digest, "path": str(output)}))
    return 0


def unpack(archive, stage, revision):
    with tarfile.open(fileobj=archive, mode="r:*") as package:
        members = package.getmembers()
        if package.pax_headers.get("comment") != revision:
            raise ReleaseError("archive Git commit does not match the requested revision")
        paths = set()
        links = []
        directories = []
        for member in members:
            relative = PurePosixPath(member.name)
            if (not relative.parts or relative.is_absolute() or ".." in relative.parts
                    or relative in paths):
                raise ReleaseError("unexpected archive path: " + member.name)
            if relative.parts[0] not in SOURCE_DIRS and not (
                (relative.as_posix() in ENTRYPOINTS and member.isfile())
                or (relative == PurePosixPath("script") and member.isdir())
            ):
                raise ReleaseError("unexpected archive path: " + member.name)
            paths.add(relative)
            target = stage.joinpath(*relative.parts)
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                directories.append((target, member.mode & 0o777))
            elif member.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                with package.extractfile(member) as source, target.open("xb") as output:
                    shutil.copyfileobj(source, output)
                target.chmod(member.mode & 0o777)
            elif member.issym():
                if PurePosixPath(member.linkname).is_absolute():
                    raise ReleaseError("absolute symlink in archive: " + member.name)
                target.parent.mkdir(parents=True, exist_ok=True)
                links.append((target, member.linkname))
            else:
                raise ReleaseError("unsupported archive entry: " + member.name)
        for target, destination in links:
            target.symlink_to(destination)
        for target, _ in links:
            if not target.resolve().is_relative_to(stage):
                raise ReleaseError("symlink leaves the archive: " + str(target.relative_to(stage)))
        for target, mode in reversed(directories):
            target.chmod(mode)
    entrypoints = [stage / entry for entry in ENTRYPOINTS if PurePosixPath(entry) in paths]
    if len(entrypoints) != 1:
        raise ReleaseError("archive must contain exactly one Waystone entrypoint")
    for directory in SOURCE_DIRS:
        if not (stage / directory).is_dir() or (stage / directory).is_symlink():
            raise ReleaseError("archive is missing source directory: " + directory)
    return entrypoints[0]


def receive(args, stream, checkout_artifacts=None):
    root = Path(args.release_root).expanduser().resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryFile(dir=root) as archive:
        if digest_stream(stream, archive) != args.sha256:
            raise ReleaseError("archive SHA-256 does not match")
        archive.seek(0)
        with tempfile.TemporaryDirectory(dir=root, prefix="incoming-") as temp:
            stage = Path(temp)
            entrypoint = unpack(archive, stage, args.revision)
            (stage / ".waystone-revision").write_text(args.revision + "\n", encoding="ascii")
            target = Path(args.target)
            if not target.is_absolute():
                target = stage / "targets" / (args.target + ".json")
            if not target.is_file():
                raise ReleaseError("target JSON is missing: " + args.target)
            env = os.environ.copy()
            if checkout_artifacts is not None:
                # The pinned snapshot builds in staging and can prune the original checkout's cache.
                env["WAYSTONE_CHECKOUT_ARTIFACTS"] = str(checkout_artifacts)
            with (root / ".lock").open("ab") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                return subprocess.run(
                    [sys.executable, "-I", str(entrypoint), *args.waystone,
                     "--target", str(target)],
                    cwd=stage, env=env,
                ).returncode


def remote_command(args):
    code = Path(__file__).read_text(encoding="utf-8")
    return shlex.join([
        args.remote_python, "-I", "-c", code, "receive", "--revision", args.revision,
        "--sha256", args.sha256, "--target", args.target,
        "--release-root", args.release_root, "--", *args.waystone,
    ])


def add_run_args(sub, action):
    parser = sub.add_parser(action)
    parser.add_argument("--revision", required=True, type=full_revision)
    parser.add_argument("--sha256", required=True, type=archive_digest)
    parser.add_argument("--target", required=True, type=target_name_or_path,
                        help="target name or absolute target-local JSON path")
    parser.add_argument("--release-root", default=DEFAULT_RELEASE_ROOT, help="target-local staging directory")
    if action != "receive":
        parser.add_argument("--archive", required=True, type=Path)
        parser.add_argument("--remote-python", default="python3", type=remote_python,
                            help="Python 3.9+ executable on the remote host (default: python3)")
    if action == "run":
        parser.add_argument("--ssh", help="SSH destination, e.g. gpu-host")
    parser.add_argument("waystone", nargs=argparse.REMAINDER, help="-- ACTION [Waystone flags]")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    package = sub.add_parser("pack", help="write an archive and print the commit and archive digest")
    package.add_argument("--revision", required=True, help="local Git revision")
    package.add_argument("--output", required=True, help="local archive path")
    package.add_argument("--repo", default=None, help="Waystone Git repository (defaults to this script's repo)")
    for action in ("run", "command", "receive"):
        add_run_args(sub, action)
    args = parser.parse_args()
    if args.action == "pack":
        args.repo = args.repo or Path(__file__).resolve().parents[1]
        return pack(args)
    if args.waystone[:1] == ["--"]:
        args.waystone = args.waystone[1:]
    if not args.waystone or args.waystone[0] not in ACTIONS:
        parser.error("expected -- ACTION [Waystone flags], where ACTION is " + ", ".join(sorted(ACTIONS)))
    if args.action == "command":
        if not args.archive.is_absolute():
            parser.error("--archive must be an absolute target-local path for command")
        print(remote_command(args) + " < " + shlex.quote(str(args.archive)))
        return 0
    if args.action == "receive":
        return receive(args, sys.stdin.buffer)
    with args.archive.open("rb") as source:
        if args.ssh:
            return subprocess.run(
                ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15",
                 "--", args.ssh, remote_command(args)],
                stdin=source,
            ).returncode
        return receive(args, source, checkout_artifacts=Path(__file__).resolve().parents[1] / "artifacts")


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ReleaseError, OSError, RuntimeError, subprocess.CalledProcessError, tarfile.TarError) as exc:
        print("waystone-release: " + str(exc), file=sys.stderr)
        sys.exit(1)
