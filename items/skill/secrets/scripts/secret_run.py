import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


CONFIG = Path(__file__).resolve().parents[1] / "config/paths.json"
STORE_FILE = "common.enc.json"
MAX_STORE_BYTES = 1024 * 1024
MAX_VALUE_BYTES = 32 * 1024
NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]*")
ENV_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
AGE_RECIPIENT = re.compile(r"age1[023456789acdefghjklmnpqrstuvwxyz]{58}")
AGE_IDENTITY = re.compile(rb"AGE-SECRET-KEY-1[023456789ACDEFGHJKLMNPQRSTUVWXYZ]{58}")
ENC_STRING = re.compile(r"ENC\[AES256_GCM,data:[^\]]+,iv:[^\]]+,tag:[^\]]+,type:str\]")
LAST_MODIFIED = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z", re.ASCII)
USAGE = """Usage: secret-run NAME -- CMD [ARG...]
       secret-run --list
       secret-run --check [NAME | --stdin]
       secret-run --file NAME
"""


class Failure(Exception):
    def __init__(self, message, code=1):
        super().__init__(message)
        self.code = code


def unique_object(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError("duplicate JSON key")
        obj[key] = value
    return obj


def read_json(data, error):
    try:
        return json.loads(data, object_pairs_hook=unique_object)
    except (ValueError, RecursionError):
        raise Failure(error) from None


def load_paths():
    error = "missing or invalid generated paths configuration"
    try:
        config = read_json(CONFIG.read_bytes(), error)
    except OSError:
        raise Failure(error) from None
    if not isinstance(config, dict):
        raise Failure(error)
    for field in ("sops", "age_key_file", "store"):
        value = config.get(field)
        if not isinstance(value, str) or "\0" in value or not Path(value).is_absolute():
            raise Failure(error)
    return config


def read_ciphertext(paths, use_stdin):
    try:
        if use_stdin:
            return sys.stdin.buffer.read(MAX_STORE_BYTES + 1)
        with (Path(paths["store"]) / STORE_FILE).open("rb") as source:
            return source.read(MAX_STORE_BYTES + 1)
    except OSError:
        raise Failure("cannot read ciphertext") from None


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def encrypted_store(data):
    error = "invalid encrypted store (expected SOPS JSON with native age recipients)"
    if len(data) > MAX_STORE_BYTES:
        raise Failure("ciphertext exceeds the store size limit")
    document = read_json(data, error)
    if not isinstance(document, dict):
        raise Failure(error)
    metadata = document.pop("sops", None)
    if not isinstance(metadata, dict):
        raise Failure(error)
    # Limit SOPS to native age, including on --check --stdin. No cloud or
    # plugin recipient can trigger a lookup using the local identity.
    allowed = {"age", "lastmodified", "mac", "unencrypted_suffix", "version"}
    recipients = metadata.get("age")
    if (metadata.keys() - allowed or not isinstance(recipients, list) or not recipients
            or not matches(LAST_MODIFIED, metadata.get("lastmodified"))
            or not matches(ENC_STRING, metadata.get("mac"))):
        raise Failure(error)
    for recipient in recipients:
        if (not isinstance(recipient, dict) or recipient.keys() != {"recipient", "enc"}
                or not matches(AGE_RECIPIENT, recipient["recipient"])
                or not isinstance(recipient["enc"], str)):
            raise Failure(error)
    for name, entry in document.items():
        if (not matches(NAME, name) or not isinstance(entry, dict)
                or entry.keys() != {"env", "value"}
                or not all(matches(ENC_STRING, field) for field in entry.values())):
            raise Failure(error)
    return document.keys(), metadata["lastmodified"]


def verify_identity(path):
    error = "age identity must be an owned 0600 regular file with one native age key"
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as identity:
            info = os.fstat(identity.fileno())
            if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600
                    or info.st_uid != os.geteuid()):
                raise Failure(error)
            data = identity.read(4097)
    except OSError:
        raise Failure(error) from None
    keys = [line for line in data.splitlines() if line and not line.startswith(b"#")]
    if len(data) > 4096 or len(keys) != 1 or not AGE_IDENTITY.fullmatch(keys[0]):
        raise Failure(error)


def decrypt(paths, data):
    verify_identity(paths["age_key_file"])
    # A minimal environment excludes inherited SOPS settings, cloud config,
    # and both default age identity lookup paths.
    environment = {
        "PATH": "/usr/bin:/bin",
        "HOME": os.devnull,
        "XDG_CONFIG_HOME": os.devnull,
        "SOPS_AGE_KEY_FILE": paths["age_key_file"],
    }
    error = "cannot decrypt store using the configured SOPS executable and age identity"
    try:
        result = subprocess.run(
            [paths["sops"], "--config", os.devnull, "decrypt",
             "--input-type", "json", "--output-type", "json"],
            input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=environment, check=True,
        )
    except (OSError, subprocess.CalledProcessError):
        raise Failure(error) from None
    return read_json(result.stdout, "invalid decrypted store")


def validate_entries(document, names):
    error = "invalid decrypted entry (expected a unique environment name and a nonempty string)"
    if not isinstance(document, dict) or document.keys() != names:
        raise Failure(error)
    variables = set()
    for entry in document.values():
        if not isinstance(entry, dict) or entry.keys() != {"env", "value"}:
            raise Failure(error)
        variable, value = entry["env"], entry["value"]
        if (not matches(ENV_NAME, variable) or variable in variables
                or not isinstance(value, str) or not value or "\0" in value):
            raise Failure(error)
        try:
            if len(os.fsencode(value)) > MAX_VALUE_BYTES:
                raise Failure(error)
        except UnicodeError:
            raise Failure(error) from None
        variables.add(variable)
    return variables


def run(args):
    if args == ["--help"] or args == ["-h"]:
        print(USAGE, end="")
        return
    if len(args) == 2 and args[0] == "--file" and matches(NAME, args[1]):
        raise Failure("file credentials are not implemented; report the required file type", 3)

    listing = args == ["--list"]
    staged = args == ["--check", "--stdin"]
    checking = args == ["--check"] or staged or (
        len(args) == 2 and args[0] == "--check" and matches(NAME, args[1])
    )
    launching = len(args) >= 3 and matches(NAME, args[0]) and args[1] == "--" and args[2]
    if not (listing or checking or launching):
        print(USAGE, end="", file=sys.stderr)
        raise Failure("invalid arguments", 2)

    paths = load_paths()
    data = read_ciphertext(paths, staged)
    names, modified = encrypted_store(data)
    if listing:
        print("".join(name + "\n" for name in sorted(names)), end="")
        return

    name = args[0] if launching else args[1] if len(args) == 2 and not staged else None
    if name is not None and name not in names:
        raise Failure("unknown credential; see --list", 2)
    document = decrypt(paths, data)
    variables = validate_entries(document, names)
    if checking:
        print("ok sha256={} lastmodified={}".format(hashlib.sha256(data).hexdigest(), modified))
        return

    variable = document[name]["env"]
    if variable in os.environ:
        raise Failure("target environment variable already exists", 2)
    child_env = {key: value for key, value in os.environ.items() if key not in variables}
    child_env[variable] = document[name]["value"]
    try:
        os.execvpe(args[2], args[2:], child_env)
    except FileNotFoundError:
        raise Failure("command not found", 127) from None
    except OSError:
        raise Failure("cannot execute command", 126) from None


if __name__ == "__main__":
    try:
        run(sys.argv[1:])
    except Failure as error:
        print("secret-run: " + str(error), file=sys.stderr)
        sys.exit(error.code)
