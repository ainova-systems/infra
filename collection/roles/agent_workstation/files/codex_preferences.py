"""Run from stdin as the coding account. Output contains only fixed vocabulary."""

import fcntl
import os
import pwd
import re
import secrets
import stat
import sys
import tomllib
from contextlib import ExitStack

VALUES = {
    "approval_policy": '"on-request"',
    "approvals_reviewer": '"auto_review"',
    "project_doc_max_bytes": "262144",
}
CONFIG = "config.toml"
DIRECTORY = os.O_DIRECTORY | os.O_NOFOLLOW
# Only rewrite complete single-line scalar assignments. tomllib checks the
# document and decodes each key, including quoted names and escape sequences.
ASSIGNMENT = re.compile(
    r"""(?m)^[ \t]*(?P<key>[\w-]+|'[^'\n]*'|"(?:[^"\\\n]|\\.)*")[ \t]*=[ \t]*"""
    r"""(?P<value>'[^'\n]*'|"(?:[^"\\\n]|\\.)*"|[+\-\w]+)[ \t]*(?:\#[^\n]*)?\r?$"""
)


def require(condition):
    if not condition:
        raise ValueError()


def edit(source):
    current = tomllib.loads(source)
    changes = []
    additions = []
    newline = "\r\n" if "\r\n" in source else "\n"
    for key, literal in VALUES.items():
        wanted = tomllib.loads("v=" + literal)["v"]
        if key not in current:
            additions.append(f"{key} = {literal}{newline}")
        else:
            value = current[key]
            require(type(value) is type(wanted))
            if value == wanted or (type(value) is int and value > wanted):
                continue
            for match in ASSIGNMENT.finditer(source):
                # A lookalike in a multiline string, array or table cannot
                # complete a valid document introducing this root key.
                try:
                    if key not in tomllib.loads(match["key"] + "=0"):
                        continue
                    if key in tomllib.loads(source[:match.start()]):
                        continue
                    prefix = tomllib.loads(source[:match.end()].rstrip("\r"))
                except tomllib.TOMLDecodeError:
                    continue
                if key in prefix:
                    require(prefix[key] == value)
                    source = source[:match.start("value")] + literal + source[match.end("value"):]
                    break
            else:
                raise ValueError()
        changes.append(f"{key} = {literal}")
        current[key] = wanted
    result = "".join(additions) + source
    require(tomllib.loads(result) == current)
    return result, changes


def fingerprint(info):
    return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size


def check_owner(info):
    require(info.st_uid == os.geteuid() and not info.st_mode & 0o022)


def directory(stack, path):
    require(path.startswith("/") and ".." not in path.split("/"))
    fd = os.open("/", DIRECTORY)
    stack.callback(os.close, fd)
    for part in filter(None, path.split("/")):
        fd = os.open(part, DIRECTORY, dir_fd=fd)
        stack.callback(os.close, fd)
    check_owner(os.fstat(fd))
    return fd


def publish(folder, data, original, path):
    temp = ".preferences-" + secrets.token_hex(16)
    fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=folder)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(fd)
            staged = fingerprint(os.fstat(fd))
        with ExitStack() as stack:
            require(os.path.samestat(os.fstat(directory(stack, path)), os.fstat(folder)))
        require(fingerprint(os.stat(temp, dir_fd=folder, follow_symlinks=False)) == staged)
        if original is None:
            # Atomic create without clobbering a file created since the read.
            os.link(temp, CONFIG, src_dir_fd=folder, dst_dir_fd=folder, follow_symlinks=False)
        else:
            require(fingerprint(os.stat(CONFIG, dir_fd=folder, follow_symlinks=False)) == original)
            os.replace(temp, CONFIG, src_dir_fd=folder, dst_dir_fd=folder)
            temp = None
    finally:
        if temp:
            os.unlink(temp, dir_fd=folder)


def reconcile(home, apply):
    path = home + "/.codex"
    with ExitStack() as stack:
        parent = directory(stack, home)
        if apply:
            fcntl.flock(parent, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            folder = os.open(".codex", DIRECTORY, dir_fd=parent)
        except FileNotFoundError:
            if not apply:
                return edit("")[1]
            os.mkdir(".codex", 0o700, dir_fd=parent)
            folder = os.open(".codex", DIRECTORY, dir_fd=parent)
        stack.callback(os.close, folder)
        check_owner(os.fstat(folder))
        try:
            info = os.stat(CONFIG, dir_fd=folder, follow_symlinks=False)
        except FileNotFoundError:
            original, source = None, ""
        else:
            check_owner(info)
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
            original = fingerprint(info)
            fd = os.open(CONFIG, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
            stream = stack.enter_context(os.fdopen(fd, "rb"))
            if apply:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require(fingerprint(os.fstat(fd)) == original)
            source = stream.read().decode("utf-8")
        result, changes = edit(source)
        if changes and apply:
            publish(folder, result.encode(), original, path)
        return changes


if __name__ == "__main__":
    try:
        account = pwd.getpwnam(sys.argv[1])
        require(account.pw_uid == os.geteuid() != 0)
        changes = reconcile(account.pw_dir, sys.argv[2] == "apply")
    except Exception:
        sys.exit("Unsafe, invalid, unsupported or concurrently modified Codex configuration")
    if changes:
        print(", ".join(changes))
