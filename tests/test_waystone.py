import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


REPO = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("waystone", REPO / "script/waystone.py")
waystone = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(waystone)


class WaystoneTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="waystone-test-")
        self.base = Path(self.temp.name).resolve()
        self.repo = self.base / "repo"
        self.repo.mkdir()
        self.old_root = waystone.ROOT
        waystone.ROOT = self.repo
        self.put("policy:global", {
            "generated": {"AGENTS.md": {"concat": [{"file": "shared.md"}]}},
            "install": [{"as": "policy", "from": "AGENTS.md"}],
        }, {"shared.md": "policy v1\n"})
        self.put("tool:demo", {
            "checks": [{"as": "executable", "from_target": "node"}],
            "generated": {"config/node": {"from_target": "node", "format": "line"},
                          "config/homes.json": {"from_target": "homes", "format": "json"}},
            "install": [{"as": "bin", "from": "bin/demo"}],
        }, {"bin/demo": "#!/bin/sh\nprintf 'demo\\n'\n"})
        (self.source("tool:demo") / "bin/demo").chmod(0o755)
        self.put("skill:demo", {
            "requires": ["tool:demo"],
            "item_links": [{"path": "bin/demo", "item": "tool:demo", "from": "bin/demo"}],
            "install": [{"as": "skill"}],
        }, {"SKILL.md": "demo v1\n"})
        self.put("skill:other", {"install": [{"as": "skill"}]}, {"SKILL.md": "other v1\n"})

    def tearDown(self):
        waystone.ROOT = self.old_root
        self.temp.cleanup()

    def source(self, item_id):
        return waystone.item_path(self.repo / "items", item_id)

    def put(self, item_id, metadata, files=None):
        directory = self.source(item_id)
        directory.mkdir(parents=True, exist_ok=True)
        value = {"id": item_id, "scope": "all", **metadata}
        (directory / "ITEM.json").write_text(json.dumps(value), encoding="utf-8")
        for name, content in (files or {}).items():
            path = directory / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
        return value

    def metadata(self, item_id, **changes):
        path = self.source(item_id) / "ITEM.json"
        value = json.loads(path.read_text(encoding="utf-8"))
        value.update(changes)
        path.write_text(json.dumps(value), encoding="utf-8")

    def target(self, name):
        home = self.base / name / "home"
        home.mkdir(parents=True, exist_ok=True)
        return {"name": name, "platform": sys.platform,
                "root": str(self.base / name / "waystone"),
                "state": str(self.base / name / "state"),
                "destinations": {
                    "policy": [{"harness": "codex", "path": str(home / "AGENTS.md")},
                               {"harness": "dsh", "path": str(home / "dsh/AGENTS.md")}],
                    "skill": [{"harness": "codex", "path": str(home / "skills")},
                              {"harness": "dsh", "path": str(home / "dsh/skills")}],
                    "bin": str(home / "bin")},
                "items": {"tool:demo": {"node": "/bin/sh", "homes": {"example": str(home)}}}}

    def render(self, target):
        with tempfile.TemporaryDirectory(dir=str(self.base)) as temp:
            stage = Path(temp) / "artifact"
            stage.mkdir()
            return waystone.render(target, stage)

    def active(self, target, item_id):
        return waystone.item_path(Path(target["root"]) / "items", item_id)

    def test_secret_runner_uses_the_target_python_and_checks_its_executable(self):
        item_id = "skill:secrets"
        shutil.copytree(REPO / "items/skill/secrets", self.source(item_id))
        target = self.target("one")
        values = {"sops": "/bin/sh", "paths": {}}
        target["items"][item_id] = values
        with tempfile.TemporaryDirectory(dir=self.base) as temp:
            stage = Path(temp)
            default = waystone.render(target, stage)["items"][item_id]["checks"]
            self.assertIn({"as": "executable", "path": "/usr/bin/python3"}, default)
            self.assertEqual((stage / "items/skill/secrets/config/python").read_text(), "/usr/bin/python3\n")

        runtime = self.base / "runtime with spaces"
        values["python"] = str(runtime)
        manifest = self.render(target)
        self.assertFalse(waystone.plan_report(target, manifest, item_id, check=True)["ok"])
        runtime.mkdir()
        report = waystone.plan_report(target, manifest, item_id, check=True)
        self.assertFalse(report["ok"])
        self.assertEqual(report["items"][0]["check_problems"], [str(runtime)])
        runtime.rmdir()
        runtime.write_text(
            '#!/bin/sh\nprintf "%s\\n" "$1" > "$RUNTIME_PROBE"\n'
            f'exec {shlex.quote(sys.executable)} "$@"\n', encoding="utf-8",
        )
        runtime.chmod(0o600)
        self.assertFalse(waystone.plan_report(target, manifest, item_id, check=True)["ok"])
        runtime.chmod(0o700)
        self.assertTrue(waystone.plan_report(target, manifest, item_id, check=True)["ok"])
        waystone.apply(target, item_id)

        item_dir = self.active(target, item_id)
        self.assertEqual((item_dir / "config/python").read_text(), str(runtime) + "\n")
        fake_path = self.base / "fake path"
        fake_path.mkdir()
        for filename in ("python3", "readlink"):
            trap = fake_path / filename
            trap.write_text("#!/bin/sh\nexit 123\n", encoding="utf-8")
            trap.chmod(0o700)
        (fake_path / "json.py").write_text("raise SystemExit(123)\n", encoding="utf-8")
        probe = self.base / "runtime-probe"
        env = dict(os.environ, PATH=str(fake_path), PYTHONPATH=str(fake_path), RUNTIME_PROBE=str(probe))
        installed_command = Path(target["destinations"]["bin"]) / "secret-run"
        relative_link = installed_command.with_name("relative-secret-run")
        relative_link.symlink_to(installed_command.name)
        commands = (item_dir / "scripts/secret-run", installed_command, relative_link)
        for command in commands:
            with self.subTest(command=command):
                result = subprocess.run([str(command), "--help"], capture_output=True, text=True, env=env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("secret-run --list", result.stdout)
                self.assertEqual(probe.read_text(), "-I\n")
                probe.unlink()

        runtime.chmod(0o600)
        doctor = waystone.doctor(target, manifest)
        self.assertIn(f"{item_id}: required path unavailable: {runtime}", doctor["problems"])
        result = subprocess.run([str(installed_command), "--help"], capture_output=True, text=True, env=env)
        self.assertEqual(result.returncode, 127)
        self.assertIn("configured Python runtime is unavailable", result.stderr)
        self.assertFalse(probe.exists())

        for invalid in ("bin/python3", None, "/bin/sh\n/bin/false", "/bin/sh\0"):
            with self.subTest(invalid=invalid):
                values["python"] = invalid
                with self.assertRaisesRegex(waystone.WaystoneError, "expected absolute target path for skill:secrets/python"):
                    self.render(target)

        target["items"][item_id] = None
        with self.assertRaisesRegex(waystone.WaystoneError, "target item configuration must be an object"):
            self.render(target)

    def test_item_defaults_cannot_register_local_source(self):
        self.metadata("tool:demo", target_defaults={"local_source": str(self.base)})
        with self.assertRaisesRegex(waystone.WaystoneError, "local_source must be registered in the target configuration"):
            self.render(self.target("one"))

    def add_knowledge(self):
        for name, scope in (("shared", "all"), ("one", ["one"])):
            self.put("knowledge:" + name, {
                "scope": scope,
                "knowledge": {"title": name, "topic": name, "description": name + " details"},
            }, {name + ".md": name + " v1\n"} if name == "shared" else None)
        source = self.base / "private-one.md"
        source.write_text("one v1\n", encoding="utf-8")
        return source

    def test_policy_fragments_assemble_per_target_and_harness(self):
        self.put("policy:global", {
            "policy": {
                "slots": ["intro", "rules"],
                "fragments": {
                    "fragments/intro.md": {"slot": "intro"},
                    "fragments/rules.md": {"slot": "rules"},
                    "fragments/rules.one.md": {"slot": "rules", "scope": ["one"], "order": 10},
                    "fragments/rules.codex.md": {"slot": "rules", "harness": ["codex"], "order": 20},
                },
            },
            "install": [{"as": "policy", "from": "rendered/{harness}.md"}],
        }, {
            "fragments/intro.md": "intro\n",
            "fragments/rules.md": "shared rules\n",
            "fragments/rules.one.md": "one rules\n",
            "fragments/rules.codex.md": "codex rules\n",
        })
        one, two = self.target("one"), self.target("two")
        with tempfile.TemporaryDirectory(dir=str(self.base)) as temp:
            stage = Path(temp) / "artifact"
            stage.mkdir()
            manifest = waystone.render(one, stage)
            item = waystone.item_path(stage / "items", "policy:global")
            self.assertEqual((item / "rendered/codex.md").read_text(),
                             "intro\n\nshared rules\n\none rules\n\ncodex rules\n")
            self.assertEqual((item / "rendered/dsh.md").read_text(),
                             "intro\n\nshared rules\n\none rules\n")
        links = {link["path"]: link["to"] for link in manifest["items"]["policy:global"]["links"]}
        self.assertEqual(links[one["destinations"]["policy"][0]["path"]],
                         str(waystone.item_path(Path(one["root"]) / "items", "policy:global")
                             / "rendered/codex.md"))
        self.assertEqual(links[one["destinations"]["policy"][1]["path"]],
                         str(waystone.item_path(Path(one["root"]) / "items", "policy:global")
                             / "rendered/dsh.md"))
        with tempfile.TemporaryDirectory(dir=str(self.base)) as temp:
            stage = Path(temp) / "artifact"
            stage.mkdir()
            waystone.render(two, stage)
            item = waystone.item_path(stage / "items", "policy:global")
            self.assertEqual((item / "rendered/codex.md").read_text(),
                             "intro\n\nshared rules\n\ncodex rules\n")
        waystone.apply(one)
        self.assertEqual((self.base / "one/home/AGENTS.md").read_text(),
                         "intro\n\nshared rules\n\none rules\n\ncodex rules\n")
        self.assertEqual((self.base / "one/home/AGENTS.md").stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.base / "one/home/dsh/AGENTS.md").read_text(),
                         "intro\n\nshared rules\n\none rules\n")

    def test_policy_overlays_are_rejected(self):
        target = self.target("one")
        target["policy_overlays"] = {target["destinations"]["policy"][0]["path"]:
                                     str(self.base / "local-policy.md")}
        config = self.base / "overlay-target.json"
        config.write_text(json.dumps(target), encoding="utf-8")
        with self.assertRaisesRegex(waystone.WaystoneError, "policy_overlays is no longer supported"):
            waystone.target_config(str(config))

    def test_item_harness_limits_installation(self):
        self.put("skill:codex-only", {"harness": ["codex"], "install": [{"as": "skill"}]},
                 {"SKILL.md": "codex only\n"})
        target = self.target("one")
        manifest = self.render(target)
        links = manifest["items"]["skill:codex-only"]["links"]
        self.assertEqual([link["path"] for link in links],
                         [target["destinations"]["skill"][0]["path"] + "/codex-only"])
        waystone.apply(target)
        self.assertTrue((self.base / "one/home/skills/codex-only").is_symlink())
        self.assertFalse((self.base / "one/home/dsh/skills/codex-only").exists())

    def test_skills_can_share_an_entry_name_only_at_different_destinations(self):
        target = self.target("one")
        self.metadata("skill:demo", harness=["codex"])
        self.metadata("skill:other", harness=["dsh"], install=[{"as": "skill", "name": "demo"}])
        items = self.render(target)["items"]
        destinations = target["destinations"]["skill"]
        self.assertEqual(items["skill:demo"]["links"][0]["path"], destinations[0]["path"] + "/demo")
        self.assertEqual(items["skill:other"]["links"][0]["path"], destinations[1]["path"] + "/demo")

        self.metadata("skill:other", harness=["codex", "dsh"])
        with self.assertRaises(waystone.WaystoneError) as caught:
            self.render(target)
        self.assertEqual(str(caught.exception), "two items claim the same entry: " + destinations[0]["path"] + "/demo")

    def test_unknown_harness_is_rejected(self):
        self.put("skill:typo", {"harness": ["cdoex"], "install": [{"as": "skill"}]}, {"SKILL.md": "x\n"})
        with self.assertRaisesRegex(waystone.WaystoneError, "unavailable harnesses"):
            self.render(self.target("one"))

    def test_shared_item_uses_each_targets_configured_harnesses(self):
        one, two = self.target("one"), self.target("two")
        agy = {"harness": "agy", "path": str(self.base / "two/home/agy/skills")}
        two["destinations"]["skill"].append(agy)
        waystone.save_json(self.repo / "targets/one.json", one)
        waystone.save_json(self.repo / "targets/two.json", two)
        self.put("skill:shared", {"harness": ["dsh", "agy"], "install": [{"as": "skill"}]},
                 {"SKILL.md": "shared\n"})

        for target, roots in ((one, one["destinations"]["skill"][1:]),
                              (two, two["destinations"]["skill"][1:])):
            with self.subTest(target=target["name"]):
                links = self.render(target)["items"]["skill:shared"]["links"]
                self.assertEqual({link["path"] for link in links},
                                 {root["path"] + "/shared" for root in roots})

        self.metadata("skill:shared", harness=["dsh", "agy", "agyy"])
        with self.assertRaisesRegex(waystone.WaystoneError, "unavailable harnesses: agyy$"):
            self.render(one)

        self.metadata("skill:shared", harness=["dsh", "agy"], scope=["one"])
        with self.assertRaisesRegex(waystone.WaystoneError, "unavailable harnesses: agy$"):
            self.render(one)

    def test_harness_known_on_another_target_requires_a_matching_local_entry(self):
        one, two = self.target("one"), self.target("two")
        two["destinations"]["skill"].append({"harness": "agy", "path": str(self.base / "two/agy")})
        waystone.save_json(self.repo / "targets/two.json", two)
        self.put("skill:shared", {"harness": ["agy"], "install": [{"as": "skill"}]},
                 {"SKILL.md": "shared\n"})

        with self.assertRaisesRegex(waystone.WaystoneError, "unavailable harnesses: agy$"):
            self.render(one)

        self.metadata("skill:shared", harness=["dsh", "agy"])
        one["destinations"]["skill"] = one["destinations"]["skill"][:1]
        with self.assertRaisesRegex(waystone.WaystoneError, "has no skill destination"):
            self.render(one)

    def test_unknown_scope_target_is_rejected(self):
        (self.repo / "targets").mkdir()
        (self.repo / "targets" / "one.json").write_text("{}", encoding="utf-8")
        self.put("skill:typo", {"scope": ["vool"], "install": [{"as": "skill"}]}, {"SKILL.md": "x\n"})
        with self.assertRaisesRegex(waystone.WaystoneError, "unknown targets"):
            self.render(self.target("one"))

    def test_doctor_reports_per_harness_matrix(self):
        target = self.target("one")
        waystone.apply(target)
        manifest = self.render(target)
        with patch.dict(os.environ, {"PATH": target["destinations"]["bin"]}):
            result = waystone.doctor(target, manifest)
        self.assertEqual(set(result["matrix"]), {"codex", "dsh"})
        self.assertTrue(result["matrix"]["codex"]["ok"])
        row = next(item for item in result["items"] if item["item"] == "skill:demo")
        self.assertEqual({entry["harness"] for entry in row["entries"]}, {"codex", "dsh"})
        self.assertTrue(all(entry["digest"] for entry in row["entries"]))
        policy = next(item for item in result["items"] if item["item"] == "policy:global")
        self.assertEqual({entry["harness"] for entry in policy["entries"]}, {"codex", "dsh"})

    def test_guide_uses_the_active_path_in_manifest_and_doctor(self):
        target = self.target("one")
        item_id = "tool:demo"
        relative_guide = "docs/INSTALL.md"
        self.metadata(item_id, guide=relative_guide)
        source = self.source(item_id) / relative_guide
        source.parent.mkdir()
        source.write_text("Installation instructions\n", encoding="utf-8")
        guide = self.active(target, item_id) / relative_guide
        manifest = self.render(target)
        self.assertEqual(manifest["items"][item_id]["guide"], str(guide))
        self.assertNotIn("guide", manifest["items"]["skill:other"])
        with patch.dict(os.environ, {"PATH": target["destinations"]["bin"]}):
            pending = waystone.doctor(target, manifest)
            self.assertFalse(pending["ok"])
            waystone.apply(target)
            installed = waystone.doctor(target, manifest)
            self.assertTrue(installed["ok"], installed["problems"])
        for result in (pending, installed):
            rows = {row["item"]: row for row in result["items"]}
            self.assertEqual(rows[item_id]["guide"], str(guide))
            self.assertNotIn("guide", rows["skill:other"])
        self.assertEqual(guide.read_bytes(), source.read_bytes())

    def test_guide_requires_an_item_relative_regular_file(self):
        target = self.target("one")
        item_id = "tool:demo"
        source = self.source(item_id)
        (source / "INSTALL.md").write_text("Guide\n", encoding="utf-8")
        (source / "linked.md").symlink_to("INSTALL.md")
        outside = self.base / "outside"
        outside.mkdir()
        (outside / "INSTALL.md").write_text("Outside guide\n", encoding="utf-8")
        (source / "outside").symlink_to(outside, target_is_directory=True)
        for guide in (None, 3, "", "../INSTALL.md", str(outside / "INSTALL.md"),
                      "missing.md", "bin", "linked.md", "outside/INSTALL.md"):
            with self.subTest(guide=guide):
                self.metadata(item_id, guide=guide)
                with self.assertRaises(waystone.WaystoneError):
                    self.render(target)

    def test_doctor_distinguishes_release_and_shell_resolution(self):
        target = self.target("one")
        source_revision = self.repo / ".waystone-revision"
        source_revision.write_text("a" * 40 + "\n")
        waystone.apply(target)
        manifest = self.render(target)
        with patch.dict(os.environ, {"PATH": target["destinations"]["bin"]}):
            self.assertTrue(waystone.doctor(target, manifest)["ok"])
            source_revision.write_text("b" * 40 + "\n")
            still_old = waystone.doctor(target, manifest)
            self.assertFalse(still_old["ok"])
            self.assertIn("tool:demo: installed revision differs from requested revision", still_old["problems"])
            self.assertTrue(waystone.verify(target, manifest)["ok"])
            tool = next(row for row in still_old["items"] if row["item"] == "tool:demo")
            self.assertEqual(tool["installed_revision"], "a" * 40)
            self.assertFalse(tool["at_requested_revision"])
            waystone.apply(target)
        with patch.dict(os.environ, {"PATH": str(self.base)}):
            no_command = waystone.doctor(target, manifest)
            tool = next(row for row in no_command["items"] if row["item"] == "tool:demo")
            self.assertFalse(no_command["ok"])
            self.assertTrue(tool["at_requested_revision"])
            self.assertFalse(tool["entries"][0]["path_matches"])
            self.assertIn("tool:demo: command on PATH differs from installed entry: " + tool["entries"][0]["path"],
                          no_command["problems"])

    def test_retire_preserves_obsolete_content_and_archives_receipt(self):
        target = self.target("one")
        old_path = Path(target["destinations"]["bin"]) / "old"
        old_path.parent.mkdir()
        old_file = self.base / "old-item"
        old_file.write_text("keep existing content")
        old_path.symlink_to(old_file)
        before = {"schema": 1, "target": target["name"], "items": {
            "old": {"owner": "package", "links": [{"path": str(old_path), "to": str(old_file)}]}}}
        waystone.save_json(waystone.receipt_path(target), before)
        with self.assertRaisesRegex(waystone.WaystoneError, "still owns"):
            waystone.retire(target, "old")
        old_path.unlink()
        result = waystone.retire(target, "old")
        self.assertEqual(waystone.load_json(result["receipt_backup"]), before)
        self.assertEqual(waystone.read_receipt(target)["items"], {})
        self.assertEqual(old_file.read_text(), "keep existing content")

    def test_retire_after_moving_bin_to_tool_preserves_new_bin_and_unmanaged_skill(self):
        target = self.target("one")
        old_id = "skill:other"
        new_id = "tool:other"
        launcher = "#!/bin/sh\nprintf 'other\\n'\n"
        self.put(old_id, {"install": [{"as": "skill"}, {"as": "bin", "from": "bin/other"}]},
                 {"bin/other": launcher})
        (self.source(old_id) / "bin/other").chmod(0o755)
        waystone.apply(target, chosen=old_id)

        old_item = self.active(target, old_id)
        old_skill, unmanaged_skill = (Path(entry["path"]) / "other" for entry in target["destinations"]["skill"])
        bin_path = Path(target["destinations"]["bin"]) / "other"
        (self.source(old_id) / "ITEM.json").unlink()
        self.put(new_id, {"install": [{"as": "bin", "from": "bin/other"}]}, {"bin/other": launcher})
        (self.source(new_id) / "bin/other").chmod(0o755)
        manifest = self.render(target)
        self.assertFalse(waystone.plan_report(target, manifest, new_id, check=True)["ok"])
        self.assertTrue(waystone.plan_report(target, manifest, new_id, check=True, takeover=True)["ok"])
        waystone.apply(target, chosen=new_id, takeover=True)

        self.assertEqual(old_skill.resolve(), old_item)
        self.assertEqual(bin_path.resolve(), self.active(target, new_id) / "bin/other")
        unmanaged_skill.unlink()
        unmanaged_skill.mkdir()
        (unmanaged_skill / "SKILL.md").write_text("locally maintained\n")
        result = waystone.retire(target, old_id, archive_managed=True)

        self.assertEqual(result["unlinked_entries"], [str(old_skill)])
        self.assertFalse(waystone.exists(old_skill))
        self.assertFalse(old_item.exists())
        self.assertEqual((Path(result["archived_item"]) / "SKILL.md").read_text(), "other v1\n")
        self.assertEqual(bin_path.resolve(), self.active(target, new_id) / "bin/other")
        self.assertEqual((unmanaged_skill / "SKILL.md").read_text(), "locally maintained\n")
        self.assertEqual(set(waystone.read_receipt(target)["items"]), {new_id})

    def test_reproducible_outputs_and_metadata_stays_in_source(self):
        target = self.target("one")
        old_umask = os.umask(0o022)
        try:
            _, first = waystone.cache_build(target)
            os.umask(0o077)
            _, second = waystone.cache_build(target)
        finally:
            os.umask(old_umask)
        self.assertEqual(first, second)
        self.metadata("tool:demo", note="a maintainer note")
        artifact, third = waystone.cache_build(target)
        self.assertEqual(first["artifact_id"], third["artifact_id"])
        self.assertNotEqual(first["content_id"], third["content_id"])
        self.assertFalse((waystone.item_path(artifact / "items", "tool:demo") / "ITEM.json").exists())
        (self.source("tool:demo") / "bin/demo").chmod(0o750)
        _, fourth = waystone.cache_build(target)
        self.assertNotEqual(third["artifact_id"], fourth["artifact_id"])

    def test_apply_prunes_both_caches_and_keeps_the_installed_items(self):
        target = self.target("one")
        source = self.source("skill:other") / "SKILL.md"
        first = waystone.apply(target)["artifact_id"]
        revisions = [first]
        for version in range(11):
            source.write_text(f"other revision {version}\n", encoding="utf-8")
            revisions.append(waystone.apply(target, chosen="skill:other")["artifact_id"])
        for cache in (waystone.build_cache(target), waystone.installed_cache(target)):
            self.assertEqual({path.name for path in cache.iterdir()}, set(revisions[-10:]))
        receipt = waystone.read_receipt(target)
        self.assertEqual(receipt["items"]["policy:global"]["artifact_id"], first)
        self.assertEqual((self.base / "one/home/AGENTS.md").read_text(), "policy v1\n")
        self.assertEqual((self.base / "one/home/skills/other/SKILL.md").read_text(), "other revision 10\n")

        source.write_text("other revision 1\n", encoding="utf-8")
        self.assertEqual(waystone.apply(target, chosen="skill:other")["artifact_id"], revisions[2])
        cache = waystone.installed_cache(target)
        self.assertTrue((cache / revisions[2]).is_dir())
        source.write_text("one more revision\n", encoding="utf-8")
        waystone.apply(target, chosen="skill:other")
        self.assertTrue((cache / revisions[2]).is_dir())
        self.assertFalse((cache / revisions[3]).exists())

    def test_prune_preview_and_cleanup_ignore_unrecognized_entries(self):
        target = self.target("one")
        source = self.source("skill:other") / "SKILL.md"
        paths = []
        with patch.object(waystone, "ARTIFACT_CACHE_LIMIT", 12):
            for version in range(12):
                source.write_text(f"other revision {version}\n", encoding="utf-8")
                path, _ = waystone.cache_build(target)
                paths.append(path)
        cache = paths[0].parent
        (cache / "notes").mkdir()
        (cache / ("a" * 24)).symlink_to(paths[-1], target_is_directory=True)
        incomplete = cache / ("b" * 24)
        incomplete.mkdir()
        (incomplete / "manifest.json").write_text("{broken JSON", encoding="utf-8")
        preview = waystone.prune_artifacts(target, dry_run=True)["caches"]["build"]
        self.assertEqual(preview["would_remove"], [path.name for path in paths[1::-1]])
        self.assertTrue(all(path.is_dir() for path in paths))
        result = waystone.prune_artifacts(target)["caches"]["build"]
        self.assertEqual(result["removed"], preview["would_remove"])
        self.assertEqual({path.name for path in cache.iterdir()}, set(result["kept"]) | {
            "notes", "a" * 24, "b" * 24,
        })

    def test_new_item_is_discovered_and_scope_selects_targets(self):
        self.put("skill:new", {"scope": ["one"], "install": [{"as": "skill"}]}, {"SKILL.md": "new\n"})
        one, two = self.target("one"), self.target("two")
        self.assertIn("skill:new", self.render(one)["items"])
        self.assertNotIn("skill:new", self.render(two)["items"])
        waystone.apply(one)
        waystone.apply(two)
        self.assertEqual((self.base / "one/home/skills/new/SKILL.md").read_text(), "new\n")
        self.assertFalse((self.base / "two/home/skills/new").exists())

    def test_partial_skill_apply_installs_dependency_and_fallback(self):
        target = self.target("one")
        manifest = self.render(target)
        self.assertEqual([row["item"] for row in waystone.inspect(target, manifest, "skill:demo")],
                         ["tool:demo", "skill:demo"])
        result = waystone.apply(target, chosen="skill:demo")
        self.assertEqual([row["item"] for row in result["changes"]], ["tool:demo", "skill:demo"])
        skill = self.base / "one/home/skills/demo"
        self.assertTrue((skill / "bin/demo").is_symlink())
        self.assertEqual(subprocess.check_output([str(skill / "bin/demo")], text=True), "demo\n")
        self.assertEqual(set(waystone.read_receipt(target)["items"]), {"tool:demo", "skill:demo"})

    def test_private_item_modes_preserve_executables_and_link_targets(self):
        self.metadata("skill:demo", private="directories")
        self.metadata("tool:demo", private="all")
        (self.source("skill:demo") / "SKILL.md").chmod(0o644)
        external = self.base / "external"
        external.write_text("outside the item", encoding="utf-8")
        external.chmod(0o644)
        (self.source("tool:demo") / "external").symlink_to(external)
        target = self.target("one")
        waystone.apply(target, chosen="skill:demo")
        skill = self.active(target, "skill:demo")
        tool = self.active(target, "tool:demo")
        for path, expected in ((skill, 0o700), (skill / "bin", 0o700), (skill / "SKILL.md", 0o644),
                               (tool, 0o700), (tool / "config", 0o700), (tool / "config/node", 0o600),
                               (tool / "bin/demo", 0o700), (external, 0o644)):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), expected, str(path))
        self.assertTrue((skill / "bin/demo").is_symlink())
        self.assertTrue((tool / "external").is_symlink())

    def test_dependency_and_target_values_checked_before_apply(self):
        target = self.target("one")
        self.metadata("tool:demo", scope=["two"])
        with self.assertRaisesRegex(waystone.WaystoneError, "requires items unavailable"):
            self.render(target)
        self.metadata("tool:demo", scope="all", requires=["skill:demo"])
        with self.assertRaisesRegex(waystone.WaystoneError, "cyclic item dependency"):
            self.render(target)
        self.metadata("tool:demo", requires=[])
        del target["items"]["tool:demo"]["node"]
        with self.assertRaisesRegex(waystone.WaystoneError, "target value missing"):
            self.render(target)
        target["items"]["tool:demo"]["node"] = str(self.base / "missing-node")
        self.assertTrue(waystone.inspect(target, self.render(target), "skill:demo")[0]["check_problems"])
        with self.assertRaisesRegex(waystone.WaystoneError, "executable unavailable"):
            waystone.apply(target, chosen="skill:demo")
        (self.source("tool:demo") / "bin/demo").chmod(0o644)
        with self.assertRaisesRegex(waystone.WaystoneError, "bin entry is not executable"):
            self.render(target)
        (self.source("tool:demo") / "bin/demo").chmod(0o755)
        self.metadata("skill:other", id="skill:wrong")
        with self.assertRaisesRegex(waystone.WaystoneError, "does not match its directory"):
            self.render(target)
        self.metadata("skill:other", id="skill:other")
        target["destinations"]["skill"] = []
        with self.assertRaisesRegex(waystone.WaystoneError, "no valid destinations"):
            self.render(target)
        self.assertFalse(Path(target["root"]).exists())

    def test_local_tool_is_preserved_while_skill_updates(self):
        target = self.target("one")
        waystone.apply(target)
        tool = self.active(target, "tool:demo") / "bin/demo"
        baseline = waystone.read_receipt(target)["items"]["tool:demo"]["baseline"]
        tool.write_text("#!/bin/sh\nprintf 'local\\n'\n", encoding="utf-8")
        with self.assertRaises(waystone.WaystoneError):
            waystone.apply(target, chosen="tool:demo")
        marked = waystone.mark_local(target, "tool:demo", "local tool")
        self.assertEqual(marked["baseline"], baseline)
        self.assertNotEqual(marked["local_digest"], baseline)
        (self.source("tool:demo") / "bin/demo").write_text("#!/bin/sh\nprintf 'shared\\n'\n", encoding="utf-8")
        (self.source("skill:demo") / "SKILL.md").write_text("demo v2\n", encoding="utf-8")
        waystone.apply(target, chosen="skill:demo")
        skill = self.base / "one/home/skills/demo"
        self.assertEqual((skill / "SKILL.md").read_text(), "demo v2\n")
        self.assertEqual(subprocess.check_output([str(skill / "bin/demo")], text=True), "local\n")
        self.assertEqual(waystone.read_receipt(target)["items"]["tool:demo"]["owner"], "local")
        with self.assertRaises(waystone.WaystoneError):
            waystone.mark_package(target, "tool:demo")
        (self.source("tool:demo") / "bin/demo").write_text(tool.read_text(), encoding="utf-8")
        waystone.mark_package(target, "tool:demo")
        self.assertEqual(waystone.read_receipt(target)["items"]["tool:demo"]["owner"], "package")

    def test_takeover_backs_up_directory_file_and_symlink(self):
        target = self.target("one")
        home = self.base / "one/home"
        (home / "skills/demo").mkdir(parents=True)
        (home / "skills/demo/SKILL.md").write_text("original skill", encoding="utf-8")
        (home / "bin").mkdir()
        (home / "bin/demo").write_text("original file", encoding="utf-8")
        (home / "old-policy.md").write_text("original policy", encoding="utf-8")
        (home / "AGENTS.md").symlink_to("old-policy.md")
        with self.assertRaises(waystone.WaystoneError):
            waystone.apply(target)
        result = waystone.apply(target, takeover=True)
        backup = Path(result["backup"])
        manifest = waystone.load_json(backup / "manifest.json")
        mapping = {entry["path"]: Path(entry["saved_as"]) for entry in manifest["entries"]}
        self.assertEqual((mapping[str(home / "skills/demo")] / "SKILL.md").read_text(), "original skill")
        self.assertEqual(mapping[str(home / "bin/demo")].read_text(), "original file")
        self.assertEqual(os.readlink(mapping[str(home / "AGENTS.md")]), "old-policy.md")
        self.assertTrue(any(entry["path"] == str(home / "skills/other") for entry in manifest["created_entries"]))

    def test_interrupted_takeover_keeps_backup_mapping(self):
        target = self.target("one")
        home = self.base / "one/home"
        (home / "skills/demo").mkdir(parents=True)
        (home / "bin").mkdir()
        (home / "bin/demo").write_text("original", encoding="utf-8")
        original_move = shutil.move
        calls = []

        def fail_second(src, dst):
            calls.append(src)
            if len(calls) == 2:
                raise OSError("simulated interruption")
            return original_move(src, dst)

        with patch.object(waystone.shutil, "move", side_effect=fail_second):
            with self.assertRaisesRegex(waystone.WaystoneError, "backup mapping"):
                waystone.apply(target, takeover=True)
        backup = next((Path(target["state"]) / "backups").iterdir())
        mapping = waystone.load_json(backup / "manifest.json")["entries"]
        self.assertEqual(len(mapping), 2)
        self.assertTrue(Path(mapping[0]["saved_as"]).exists())
        self.assertTrue(Path(mapping[1]["path"]).exists())

    def test_knowledge_cards_are_independent_and_scoped(self):
        source = self.add_knowledge()
        one, two = self.target("one"), self.target("two")
        one["items"]["knowledge:one"] = {"local_source": str(source)}
        one["knowledge_description"] = "Use for one-specific procedures."
        waystone.apply(one)
        waystone.apply(two)
        skill_one = self.base / "one/home/skills/knowledge"
        skill_two = self.base / "two/home/skills/knowledge"
        self.assertIn("[one](references/one.md)", (skill_one / "SKILL.md").read_text())
        self.assertNotIn("references/one.md", (skill_two / "SKILL.md").read_text())
        self.assertEqual((skill_two / "references/shared.md").read_text(), "shared v1\n")
        source.write_text("local card\n", encoding="utf-8")
        (self.source("knowledge:shared") / "shared.md").write_text("shared v2\n", encoding="utf-8")
        self.metadata("knowledge:one", knowledge={"title": "one", "topic": "updated topic",
                                                   "description": "Updated guidance.",
                                                   "symptom": "`ExampleError` on one"})
        waystone.apply(one, chosen="knowledge:one")
        index = (skill_one / "SKILL.md").read_text()
        self.assertEqual(index.splitlines()[2], 'description: "Use for one-specific procedures."')
        self.assertIn("### updated topic\n\n- [one](references/one.md) — Updated guidance.", index)
        self.assertIn("## 已知故障\n\n- `ExampleError` on one → [one](references/one.md)", index)
        self.assertNotIn("## 已知故障", (skill_two / "SKILL.md").read_text())
        self.assertEqual((skill_one / "references/one.md").read_text(), "local card\n")
        self.assertEqual((skill_one / "references/shared.md").read_text(), "shared v2\n")
        self.assertEqual(source.read_text(), "local card\n")
        with patch.dict(os.environ, {"PATH": one["destinations"]["bin"]}):
            manifest = self.render(one)
            self.assertTrue(waystone.doctor(one, manifest)["ok"])
            reference = skill_one / "references/one.md"
            reference.unlink()
            reference.symlink_to("shared.md")
            result = waystone.doctor(one, manifest)
        self.assertFalse(result["ok"])
        card = next(row for row in result["items"] if row["item"] == "knowledge:one")
        self.assertEqual(card["local_source"], str(source))
        self.assertFalse(card["index_reference"]["matches"])

    def test_empty_knowledge_does_not_create_skill(self):
        self.add_knowledge()
        self.metadata("knowledge:shared", scope=["one", "two"])
        target = self.target("three")
        self.assertNotIn("generated:knowledge", self.render(target)["items"])
        waystone.apply(target)
        self.assertFalse((self.base / "three/home/skills/knowledge").exists())

    def test_knowledge_symptoms_link_to_sections_of_one_card(self):
        self.put("knowledge:network", {
            "knowledge": {
                "title": "Network", "topic": "Network", "description": "Check proxies.",
                "symptoms": [
                    {"text": "Missing socksio。", "anchor": "httpx-missing-socksio"},
                    {"text": "Invalid port", "anchor": "httpx-invalid-no-proxy-port"},
                ],
            },
        }, {"network.md": "# Network\n\n## HTTPX missing socksio\n\n## HTTPX invalid no-proxy port\n"})
        artifact, _ = waystone.cache_build(self.target("one"))
        skill = artifact / "items/generated/knowledge"
        index = (skill / "SKILL.md").read_text()
        self.assertIn("Missing socksio → [Network](references/network.md#httpx-missing-socksio)", index)
        self.assertIn("Invalid port → [Network](references/network.md#httpx-invalid-no-proxy-port)", index)
        self.assertIn("[Network](references/network.md) — Check proxies.", index)
        self.assertNotIn("。 →", index)
        self.assertEqual([path.name for path in (skill / "references").iterdir()], ["network.md"])

    def test_retire_empty_knowledge_archives_only_unchanged_managed_install(self):
        self.add_knowledge()
        target = self.target("three")
        waystone.apply(target)
        item_id = "generated:knowledge"
        with self.assertRaisesRegex(waystone.WaystoneError, "item is still enabled"):
            waystone.retire(target, item_id, archive_managed=True)
        self.metadata("knowledge:shared", scope=["one", "two"])
        index = self.active(target, item_id) / "SKILL.md"
        original = index.read_text()
        index.write_text("local change\n")
        with self.assertRaisesRegex(waystone.WaystoneError, "unmarked local changes"):
            waystone.retire(target, item_id, archive_managed=True)
        index.write_text(original)
        codex_link = self.base / "three/home/skills/knowledge"
        dsh_link = self.base / "three/home/dsh/skills/knowledge"
        dsh_link.unlink()
        dsh_link.mkdir()
        result = waystone.retire(target, item_id, archive_managed=True)
        self.assertEqual(result["unlinked_entries"], [str(codex_link)])
        self.assertTrue(dsh_link.is_dir())
        self.assertFalse(waystone.exists(codex_link))
        self.assertEqual((Path(result["archived_item"]) / "SKILL.md").read_text(), original)
        mapping = waystone.load_json(Path(result["receipt_backup"]).with_name("manifest.json"))
        self.assertEqual(mapping["original_item"], str(index.parent))
        self.assertEqual([entry["path"] for entry in mapping["entries"]], [str(codex_link)])
        self.assertFalse(index.exists())
        self.assertIn(item_id, waystone.load_json(result["receipt_backup"])["items"])
        self.assertNotIn(item_id, waystone.read_receipt(target)["items"])
        dsh_link.rmdir()
        self.metadata("knowledge:shared", scope="all")
        waystone.apply(target)
        self.assertTrue(codex_link.is_symlink())
        self.assertTrue(dsh_link.is_symlink())

    def test_knowledge_rejects_missing_source_or_extra_payload(self):
        source = self.add_knowledge()
        target = self.target("one")
        target["items"]["knowledge:one"] = {"local_source": str(source)}
        (self.source("knowledge:one") / "extra.md").touch()
        with self.assertRaisesRegex(waystone.WaystoneError, "only ITEM.json"):
            self.render(target)
        (self.source("knowledge:one") / "extra.md").unlink()
        source.unlink()
        with self.assertRaisesRegex(waystone.WaystoneError, "missing Markdown source for knowledge:one"):
            self.render(target)

    def test_local_tool_can_install_state_links_and_check_registration(self):
        state_file = self.base / "readings"
        state_file.write_text("runtime data\n")
        registration = self.base / "service.json"
        registration.write_text('{"services":[{"command":"private old path"}]}')
        entry = self.base / "legacy/readings"
        source = self.base / "local-tool"
        source.mkdir()
        (source / "server.py").write_text("# local source\n")
        self.put("tool:local", {
            "install": [{"as": "link", "from_target": "state_file", "to_target": "entry"}],
            "checks": [{"as": "json-value", "from_target": "registration",
                        "keys": ["services", 0, "command"], "equals_target": "command"}],
        })
        target = self.target("one")
        target["items"]["tool:local"] = {
            "local_source": str(source), "state_file": str(state_file), "entry": str(entry),
            "registration": str(registration), "command": "new server path",
        }
        waystone.apply(target)
        self.assertEqual(entry.resolve(), state_file)
        self.assertEqual((self.active(target, "tool:local") / "server.py").read_bytes(),
                         (source / "server.py").read_bytes())
        with patch.dict(os.environ, {"PATH": target["destinations"]["bin"]}):
            manifest = self.render(target)
            broken = waystone.doctor(target, manifest)
            self.assertFalse(broken["ok"])
            row = next(row for row in broken["items"] if row["item"] == "tool:local")
            self.assertFalse(row["configuration_checks"][0]["matches"])
            self.assertNotIn("private old path", json.dumps(broken))
            registration.write_text('{"services":[{"command":"new server path"}]}')
            self.assertTrue(waystone.doctor(target, manifest)["ok"])

    def test_doctor_checks_json_literals_and_installed_paths(self):
        target = self.target("one")
        item_id = "tool:demo"
        settings = self.base / "settings.json"
        target["items"][item_id]["settings"] = str(settings)
        literal_values = {"enabled": True, "kind": "command", "count": 4,
                          "ratio": 0.25, "optional": None, "args": ["--verbose"],
                          "options": {"fallback": False}}
        installed_path = str(self.active(target, item_id) / "config/homes.json")
        expected = {**literal_values, "config": installed_path}
        checks = [{"as": "json-value", "from_target": "settings", "keys": [key], "equals": value}
                  for key, value in literal_values.items()]
        checks.append({"as": "json-value", "from_target": "settings", "keys": ["config"],
                       "equals_installed": "config/homes.json"})
        self.metadata(item_id, checks=checks)
        manifest = self.render(target)
        self.assertEqual(manifest["items"][item_id]["checks"], [
            {"as": "json-value", "path": str(settings), "keys": [key], "equals": value}
            for key, value in expected.items()
        ])
        self.assertTrue(waystone.plan_report(target, manifest, None, check=True)["ok"])
        waystone.apply(target)
        self.assertFalse(settings.exists())

        wrong = dict(expected, enabled=False, config="/old/config.json")
        waystone.save_json(settings, wrong)
        with patch.dict(os.environ, {"PATH": target["destinations"]["bin"]}):
            mismatch = waystone.doctor(target, manifest)
            self.assertFalse(mismatch["ok"])
            self.assertIn(f"{item_id}: configuration mismatch: {settings}", mismatch["problems"])
            row = next(row for row in mismatch["items"] if row["item"] == item_id)
            self.assertEqual({check["keys"][0] for check in row["configuration_checks"] if not check["matches"]},
                             {"enabled", "config"})
            waystone.save_json(settings, expected)
            matching = waystone.doctor(target, manifest)
        self.assertTrue(matching["ok"], matching["problems"])

    def test_json_checks_require_exactly_one_expected_value(self):
        target = self.target("one")
        item_id = "tool:demo"
        target["items"][item_id]["settings"] = str(self.base / "settings.json")
        check = {"as": "json-value", "from_target": "settings", "keys": ["setting"]}
        for sources in ({}, {"equals_target": "node", "equals": None},
                        {"equals_target": "node", "equals_installed": "bin/demo"},
                        {"equals": False, "equals_installed": "bin/demo"}):
            with self.subTest(sources=sources):
                self.metadata(item_id, checks=[{**check, **sources}])
                with self.assertRaises(waystone.WaystoneError):
                    self.render(target)

    def test_json_check_rejects_a_missing_installed_path(self):
        target = self.target("one")
        item_id = "tool:demo"
        target["items"][item_id]["settings"] = str(self.base / "settings.json")
        self.metadata(item_id, checks=[{
            "as": "json-value", "from_target": "settings", "keys": ["command"],
            "equals_installed": "bin/missing",
        }])
        with self.assertRaises(waystone.WaystoneError):
            self.render(target)

    def test_detects_mode_and_symlink_changes(self):
        target = self.target("one")
        waystone.apply(target)
        tool = self.active(target, "tool:demo") / "bin/demo"
        tool.chmod(0o644)
        with self.assertRaises(waystone.WaystoneError):
            waystone.apply(target, chosen="tool:demo")
        tool.chmod(0o755)
        fallback = self.active(target, "skill:demo") / "bin/demo"
        fallback.unlink()
        fallback.symlink_to("../SKILL.md")
        with self.assertRaises(waystone.WaystoneError):
            waystone.apply(target, chosen="skill:demo")

    def test_generated_files_do_not_follow_source_symlinks(self):
        target = self.target("one")
        external = self.base / "external"
        external.mkdir()
        (external / "node").write_text("unchanged", encoding="utf-8")
        (self.source("tool:demo") / "config").symlink_to(external, target_is_directory=True)
        with self.assertRaises(waystone.WaystoneError):
            self.render(target)
        self.assertEqual((external / "node").read_text(), "unchanged")

    def test_check_reports_occupied_entries_and_does_not_install(self):
        target = self.target("one")
        (self.repo / "script").mkdir()
        shutil.copy2(str(REPO / "script/waystone.py"), str(self.repo / "script/waystone.py"))
        config = self.repo / "target.json"
        config.write_text(json.dumps(target), encoding="utf-8")
        cmd = [sys.executable, "-B", str(self.repo / "script/waystone.py"), "check", "--target", str(config)]
        clean = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(clean.returncode, 0, clean.stderr)
        self.assertTrue(json.loads(clean.stdout)["ok"])
        self.assertFalse(Path(target["root"]).exists())
        target["items"]["tool:demo"]["node"] = str(self.base / "missing-node")
        config.write_text(json.dumps(target), encoding="utf-8")
        missing = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(missing.returncode, 1, missing.stderr)
        self.assertTrue(any(row["check_problems"] for row in json.loads(missing.stdout)["items"]))
        target["items"]["tool:demo"]["node"] = "/bin/sh"
        config.write_text(json.dumps(target), encoding="utf-8")
        bin_dir = self.base / "one/home/bin"
        bin_dir.mkdir()
        (bin_dir / "demo").write_text("existing", encoding="utf-8")
        occupied = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(occupied.returncode, 1, occupied.stderr)
        self.assertFalse(json.loads(occupied.stdout)["ok"])
        self.assertEqual((bin_dir / "demo").read_text(), "existing")
        takeover = subprocess.run(cmd + ["--takeover"], capture_output=True, text=True)
        self.assertEqual(takeover.returncode, 0, takeover.stderr)
        waystone.save_json(waystone.receipt_path(target), {
            "schema": 1, "target": "one", "items": {"session-view": {"owner": "package"}}})
        legacy = subprocess.run(cmd + ["--takeover"], capture_output=True, text=True)
        self.assertEqual(legacy.returncode, 1, legacy.stderr)
        self.assertIn("session-view", json.loads(legacy.stdout)["orphaned_items"])

    def test_verify_reports_missing_local_item(self):
        target = self.target("one")
        waystone.apply(target)
        waystone.mark_local(target, "tool:demo", "")
        shutil.rmtree(str(self.active(target, "tool:demo")))
        rows = {row["item"]: row for row in waystone.status(target, self.render(target))["items"]}
        self.assertTrue(rows["tool:demo"]["local_missing"])
        self.assertTrue(rows["tool:demo"]["action"].startswith("conflict"))
        (self.repo / "script").mkdir()
        shutil.copy2(str(REPO / "script/waystone.py"), str(self.repo / "script/waystone.py"))
        config = self.repo / "target.json"
        config.write_text(json.dumps(target), encoding="utf-8")
        result = subprocess.run([sys.executable, "-B", str(self.repo / "script/waystone.py"),
                                 "verify", "--target", str(config)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertFalse(json.loads(result.stdout)["ok"])

    def test_example_items_work_in_an_isolated_target(self):
        node = os.environ.get("WAYSTONE_TEST_NODE") or shutil.which("node")
        if node is None:
            self.skipTest("set WAYSTONE_TEST_NODE or put node on PATH to install the example target")
        repo = self.base / "example-repo"
        repo.mkdir()
        shutil.copytree(str(REPO / "items"), str(repo / "items"), symlinks=True)
        waystone.ROOT = repo
        target = waystone.target_config(str(REPO / "targets/example.json"))
        home = self.base / "actual/home"
        destinations = target["destinations"]
        example_home = Path(destinations["bin"]).parent
        for kind in ("policy", "skill"):
            for entry in destinations[kind]:
                entry["path"] = str(home / Path(entry["path"]).relative_to(example_home))
        destinations["bin"] = str(home / "bin")
        target.update({"platform": sys.platform, "root": str(self.base / "actual/root"),
                       "state": str(self.base / "actual/state")})
        session_view = target["items"]["skill:session-view"]
        session_view["node"] = node
        homes = session_view["homes"]
        for name in homes:
            homes[name] = str(self.base / "actual/homes" / name)
        secrets = target["items"]["skill:secrets"]
        secrets.update({"sops": "/bin/sh", "python": sys.executable,
                        "paths": {"sops": "/bin/sh", "age_key_file": str(home / "absent.key"),
                                  "store": str(home / "absent-store")}})
        bg_bash = target["items"]["tool:bg-bash"]
        bg_bash["node"] = node
        bg_bash["paths"]["state"] = str(home / "bg-bash-state")
        real_agy = home / "software/real agy"
        real_agy.parent.mkdir(parents=True)
        real_agy.write_text('#!/bin/sh\nprintf \'%s\\n\' "$AGY_CLI_AUTO_COMPACT_OVERRIDE" "$@"\n',
                            encoding="utf-8")
        real_agy.chmod(0o755)
        agy_config = target["items"]["setup:agy"]
        settings = home / Path(agy_config["settings"]).relative_to(example_home)
        machine_settings = {"trustedWorkspaces": [str(home / "work")], "permissions": {"existing": True},
                            "otherSetting": "preserve"}
        waystone.save_json(settings, machine_settings)
        original_settings = settings.read_bytes()
        target["items"]["setup:agy"] = {"agy_bin": str(real_agy), "settings": str(settings)}
        manifest = self.render(target)
        plan = waystone.plan_report(target, manifest, None, check=True)
        self.assertTrue(plan["ok"], plan)
        waystone.apply(target)
        self.assertEqual(settings.read_bytes(), original_settings)
        for policy_path in (home / ".codex/AGENTS.md", home / ".dsh/AGENTS.md", home / ".gemini/AGENTS.md"):
            self.assertTrue(policy_path.is_symlink())
            policy_text = policy_path.read_text()
            self.assertTrue(policy_text.strip())
            for setup_detail in ("setup:agy", "statusline.py", "AGY_CLI_AUTO_COMPACT_OVERRIDE"):
                self.assertNotIn(setup_detail, policy_text)
        agy_policy = (home / ".gemini/AGENTS.md").read_text()
        self.assertIn("brain/<id>/scratch/", agy_policy)
        self.assertIn("默认用 `self`", agy_policy)
        for other_policy in (home / ".codex/AGENTS.md", home / ".dsh/AGENTS.md"):
            other_text = other_policy.read_text()
            self.assertNotIn("brain/<id>/scratch/", other_text)
            self.assertNotIn("默认用 `self`", other_text)
        skill_roots = (home / ".codex/skills", home / ".dsh/skills", home / ".gemini/antigravity-cli/skills")
        for skill_root in skill_roots:
            self.assertFalse(waystone.exists(skill_root / "agy"))
            skill = skill_root / "session-view"
            self.assertEqual((skill / "SKILL.md").read_text(),
                             (REPO / "items/skill/session-view/SKILL.md").read_text())
            self.assertTrue((skill / "bin/session-view").is_file())
            self.assertFalse((skill / "bin/session-view").is_symlink())
            self.assertFalse((skill / "ITEM.json").exists())
            self.assertEqual((home / "bin/session-view").resolve(), (skill / "bin/session-view").resolve())
            self.assertEqual(waystone.load_json(skill / "config/homes.json"), homes)

            skill = skill_root / "secrets"
            self.assertTrue(skill.is_symlink())
            self.assertEqual((home / "bin/secret-run").resolve(), (skill / "scripts/secret-run").resolve())
            self.assertEqual(waystone.load_json(skill / "config/paths.json"), secrets["paths"])

            index = skill_root / "knowledge"
            self.assertTrue(index.is_symlink())
            index_text = (index / "SKILL.md").read_text()
            for name in ("workspace-documents", "transfer-planning", "ssh-web-preview"):
                self.assertIn(f"(references/{name}.md)", index_text)
                source = REPO / "items/knowledge" / name / f"{name}.md"
                self.assertEqual((index / "references" / f"{name}.md").read_text(), source.read_text())
        version = subprocess.check_output([str(home / "bin/session-view"), "--version"], text=True)
        self.assertEqual(json.loads(version)["name"], "session-view")
        self.assertIn("secret-run --list",
                      subprocess.check_output([str(home / "bin/secret-run"), "--help"], text=True))
        tool = Path(target["root"]) / "items/tool/bg-bash"
        self.assertTrue((tool / "server.mjs").is_file())
        self.assertEqual(waystone.load_json(tool / "config/paths.json"), bg_bash["paths"])
        self.assertEqual(manifest["items"]["tool:bg-bash"]["guide"], str(tool / "INSTALL.md"))
        self.assertEqual(set(waystone.read_receipt(target)["items"]),
                         {"policy:global", "skill:session-view", "skill:secrets", "tool:bg-bash",
                          "knowledge:workspace-documents", "knowledge:transfer-planning",
                          "knowledge:ssh-web-preview", "generated:knowledge", "setup:agy"})

        agy_item = self.active(target, "setup:agy")
        agy_entry = home / "bin/agy"
        self.assertEqual(manifest["items"]["setup:agy"]["links"],
                         [{"path": str(agy_entry), "to": str(agy_item / "bin/agy")}])
        self.assertTrue(agy_entry.is_symlink())
        self.assertEqual(agy_entry.resolve(), agy_item / "bin/agy")
        self.assertEqual((agy_item / "config/agy-bin").read_text(), str(real_agy) + "\n")
        env = os.environ.copy()
        env["HOME"] = str(home)
        env["PATH"] = os.pathsep.join([str(agy_entry.parent), str(Path(sys.executable).parent), os.defpath])
        env["AGY_CLI_AUTO_COMPACT_OVERRIDE"] = "100K"
        wrapped = subprocess.check_output([str(agy_entry), "--version", "two words"], text=True, env=env)
        self.assertEqual(wrapped.splitlines(), ["500K", "--version", "two words"])

        statusline = agy_item / "bin/statusline.py"
        for script in (agy_entry, statusline):
            self.assertEqual(stat.S_IMODE(script.stat().st_mode), 0o755)
        for key in ("AGY_CLI_AUTO_COMPACT_OVERRIDE", "AGY_STATUSLINE_TARGET", "AGY_STATUSLINE_DUMP",
                    "AGY_STATUSLINE_CACHE_DIR", "ANTIGRAVITY_APP_DATA_DIR"):
            env.pop(key, None)
        env["AGY_STATUSLINE_CACHE_DIR"] = str(home / ".cache/agy-statusline")
        data = {"context_window": {"used_tokens": 125000, "total_input_tokens": 200000, "total_output_tokens": 4000},
                "quota": {"gemini-5h": {"remaining_fraction": 0.75}, "gemini-weekly": {"remaining_fraction": 0.5}},
                "conversation_id": "test-conversation"}
        line = subprocess.check_output([str(statusline)], input=json.dumps(data), text=True, env=env)
        for segment in ("ctx", "125k/500k (25.0%)", "Σ", "out 4k", "5h", "wk", "id", "test-conversation"):
            self.assertIn(segment, line)
        self.assertNotIn("in 200k", line)

        # Verify true cumulative input from transcript.jsonl (including antigravity -> antigravity-cli path fix
        # and incremental offset caching across appends).
        transcript = home / ".gemini/antigravity-cli/brain/test-conversation/.system_generated/logs/transcript.jsonl"
        transcript.parent.mkdir(parents=True)
        transcript.write_text(
            json.dumps({"type": "USER_INPUT", "content": "hi"}) + "\n"
            + json.dumps({"type": "PLANNER_RESPONSE", "input_tokens": 3000, "cache_read_tokens": 97000,
                          "output_tokens": 1200}) + "\n",
            encoding="utf-8",
        )
        data["transcript_path"] = str(
            home / ".gemini/antigravity/brain/test-conversation/.system_generated/logs/transcript.jsonl"
        )
        line1 = subprocess.check_output([str(statusline)], input=json.dumps(data), text=True, env=env)
        self.assertIn("in 100k", line1)
        self.assertIn("(3k new)", line1)
        self.assertIn("out 4k", line1)
        with transcript.open("a", encoding="utf-8") as f:
            f.write(json.dumps({"type": "PLANNER_RESPONSE", "input_tokens": 2000, "cache_read_tokens": 198000,
                                "output_tokens": 5000}) + "\n")
        line2 = subprocess.check_output([str(statusline)], input=json.dumps(data), text=True, env=env)
        self.assertIn("in 300k", line2)
        self.assertIn("(5k new)", line2)
        self.assertIn("out 6.2k", line2)

        guide = agy_item / "INSTALL.md"
        self.assertTrue(guide.is_file())
        with patch.dict(os.environ, {"PATH": env["PATH"]}):
            broken = waystone.doctor(target, manifest)
            self.assertFalse(broken["ok"])
            self.assertEqual(set(broken["problems"]), {f"setup:agy: configuration mismatch: {settings}"})
            row = next(row for row in broken["items"] if row["item"] == "setup:agy")
            self.assertEqual(row["guide"], str(guide))
            self.assertEqual(len(row["configuration_checks"]), 7)
            self.assertTrue(all(not check["matches"] for check in row["configuration_checks"]))
            for harness in broken["matrix"].values():
                self.assertNotIn("setup:agy", {entry["item"] for entry in harness["items"]})

            merged = {**machine_settings,
                      "statusLine": {"type": "command", "command": str(statusline), "enabled": True,
                                     "stack_with_default": True},
                      "toolPermission": "always-proceed", "allowNonWorkspaceAccess": True, "showThinking": True}
            waystone.save_json(settings, merged)
            healthy = waystone.doctor(target, manifest)
        self.assertTrue(healthy["ok"], healthy["problems"])


if __name__ == "__main__":
    unittest.main()
