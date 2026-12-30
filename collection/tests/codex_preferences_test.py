"""Exercise the actual target script in disposable homes without privilege changes."""
import os
from pathlib import Path
import runpy
import tempfile
import tomllib
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "roles/agent_workstation/files/codex_preferences.py"
helper = runpy.run_path(str(SCRIPT))


class Preferences(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask, os.umask(0o077))
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.directory = self.home / ".codex"
        self.config = self.directory / "config.toml"

    def run_helper(self, apply=True):
        return helper["reconcile"](str(self.home), apply)

    def test_clean(self):
        self.assertEqual(len(self.run_helper(False)), 3)
        self.assertFalse(self.directory.exists())
        self.run_helper()
        self.assertEqual(self.directory.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.assertEqual(tomllib.loads(self.config.read_text()), {
            "approval_policy": "on-request", "approvals_reviewer": "auto_review",
            "project_doc_max_bytes": 262144,
        })
        before = self.config.stat()
        self.assertEqual(self.run_helper(), [])
        self.assertEqual(self.config.stat(), before)

    def test_partial(self):
        self.directory.mkdir()
        self.config.write_text("project_doc_max_bytes = 12\n")
        self.assertEqual(len(self.run_helper()), 3)
        self.assertEqual(tomllib.loads(self.config.read_text())["project_doc_max_bytes"], 262144)

    def test_existing(self):
        self.directory.mkdir()
        source = b'''# private
notes = """
approval_policy = "private"
"""
"approval_policy" = 'private' # keep
approvals_reviewer="user"
project_doc_max_bytes = 1_000_000
[profiles.local]
approval_policy = "private"
[projects."/work"]
trust_level = "trusted"
[permissions]
project_doc_max_bytes = 1
'''.replace(b"\n", b"\r\n")
        self.config.write_bytes(source)
        self.assertEqual(self.run_helper(False), [
            'approval_policy = "on-request"', 'approvals_reviewer = "auto_review"'])
        self.assertEqual(self.config.read_bytes(), source)
        self.run_helper()
        self.assertEqual(self.config.read_bytes(), source.replace(
            b"'private'", b'"on-request"').replace(b'"user"', b'"auto_review"'))
        self.assertEqual(self.run_helper(), [])

    def test_protected(self):
        other = self.home / "other"
        other.write_text("# private")
        self.directory.symlink_to(self.home)
        with self.assertRaises(OSError):
            self.run_helper()
        self.directory.unlink()
        self.directory.mkdir()
        for create in (self.config.symlink_to, self.config.hardlink_to):
            create(other)
            with self.assertRaises(ValueError):
                self.run_helper()
            self.config.unlink()
        self.assertEqual(other.read_text(), "# private")
        for bad in ("[private", "approval_policy.x = 1", "project_doc_max_bytes = true"):
            self.config.write_text(bad)
            with self.assertRaises(ValueError):
                self.run_helper()
            self.assertEqual(self.config.read_text(), bad)

    def test_concurrent(self):
        self.directory.mkdir()
        for initial in (None, "# old"):
            if initial:
                self.config.write_text(initial)
            with patch.object(os, "fsync", side_effect=lambda fd: self.config.write_text("# concurrent")):
                with self.assertRaises((ValueError, FileExistsError)):
                    self.run_helper()
            self.assertEqual(self.config.read_text(), "# concurrent")
            self.assertEqual(list(self.directory.iterdir()), [self.config])


if __name__ == "__main__":
    unittest.main()
