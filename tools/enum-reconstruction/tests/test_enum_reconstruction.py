"""Regression tests for native enum qualification and source-local repair."""
from __future__ import annotations

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "src"
FIXTURES = ROOT / "fixtures"
sys.path.insert(0, str(SOURCE))

from native_manifest import canonical_hash, validate_native_manifest
from qualification import qualify_sdk
from repair import apply_plan
from source import parse_source


class EnumReconstructionTests(unittest.TestCase):
    """Exercise evidence checks, membership classification, and idempotent edits."""

    def setUp(self) -> None:
        self._temporary = tempfile.TemporaryDirectory(dir=ROOT / "build", prefix="test-run-")
        self.root = Path(self._temporary.name) / "SDK"
        self.root.mkdir()
        (self.root / "GeneratedEnumFixture.hpp").write_bytes(
            (FIXTURES / "GeneratedEnumFixture.hpp").read_bytes()
        )
        self.manifest = json.loads((FIXTURES / "NativeFixtureEvidence.json").read_text(encoding="utf-8"))
        self.plan = qualify_sdk(self.root, "Client", "TestFixture", self.manifest)

    def tearDown(self) -> None:
        self._temporary.cleanup()

    def test_artificial_members_are_not_limited_to_sentinel_names_or_ranges(self) -> None:
        members = self._members_by_identity()
        self.assertEqual(members["Fixture.Plain"]["Plain_MAX"]["classification"], "generated-only")
        self.assertEqual(members["Fixture.Flags"]["MAX"]["classification"], "generated-only")
        self.assertEqual(members["Fixture.ExplicitCount"]["GeneratedOnly"]["classification"], "generated-only")
        self.assertEqual(members["Fixture.SignedValues"]["Signed_MIN"]["classification"], "generated-only")
        self.assertEqual(members["Fixture.SignedValues"]["SignedUnderflow"]["classification"], "generated-only")
        self.assertEqual(members["Fixture.ExplicitMax"]["ExplicitMax_MAX"]["classification"], "genuine-correct")
        self.assertEqual(members["Fixture.ExplicitMin"]["ExplicitMin_MIN"]["classification"], "genuine-correct")
        self.assertEqual(members["Fixture.ExplicitCount"]["ExplicitCount_COUNT"]["classification"], "genuine-correct")
        self.assertEqual(members["Fixture.ExplicitInvalid"]["ExplicitInvalid_INVALID"]["classification"], "genuine-correct")
        self.assertEqual(members["Fixture.OddSentinel"]["OddSentinelTerminal"]["generatedValue"], "18446744073709551615")

    def test_multiple_identifier_prefix_groups_are_independent_and_stable(self) -> None:
        row = next(item for item in self.plan["declarations"] if item["identity"] == "Fixture.GroupedPrefixes")
        members = {member["generatedName"]: member for member in row["members"]}
        self.assertEqual(len(members), 6)
        self.assertTrue(all(member["classification"] == "genuine-identifier-mismatch" for member in members.values()))
        corrections = [action for action in self.plan["actions"]
                       if action["declarationId"] == row["declarationId"] and action["kind"] == "correct-member"]
        self.assertEqual(len(corrections), 6)
        apply_plan(self.root, self.plan, apply=True)
        second_plan = qualify_sdk(self.root, "Client", "TestFixture", self.manifest)
        self.assertFalse(any(action["declarationId"] == row["declarationId"]
                             for action in second_plan["actions"]))

    def test_identifier_can_be_corrected_while_unrepresentable_value_is_deferred(self) -> None:
        row = next(item for item in self.plan["declarations"] if item["identity"] == "Fixture.PrefixAndNumeric")
        member = next(item for item in row["members"] if item["generatedName"] == "D")
        self.assertEqual(member["classification"], "deferred-genuine-correction")
        action = next(item for item in self.plan["actions"]
                      if item.get("declarationId") == row["declarationId"] and item.get("generatedName") == "D")
        self.assertTrue(action["correctName"])
        self.assertFalse(action["correctValue"])
        apply_plan(self.root, self.plan, apply=True)
        text = (self.root / "GeneratedEnumFixture.hpp").read_text(encoding="utf-8")
        section = text.split("enum class EPrefixAndNumeric", 1)[1].split("};", 1)[0]
        self.assertIn("Numeric_D = 127", section)
        self.assertNotIn("Numeric_D = -129", section)
        after = qualify_sdk(self.root, "Client", "TestFixture", self.manifest)
        self.assertFalse(any(action.get("declarationId") == row["declarationId"] and action["kind"] == "remove-member"
                             for action in after["actions"]))

    def test_numeric_identifier_missing_and_datatype_actions_are_separate(self) -> None:
        kinds = [action["kind"] for action in self.plan["actions"]]
        self.assertIn("correct-member", kinds)
        self.assertIn("restore-member", kinds)
        self.assertTrue(any(action.get("nativeName") == "PlainNext" for action in self.plan["actions"]))
        self.assertTrue(any(row["kind"] == "underlying-datatype" for row in self.plan["deferred"]))
        self.assertTrue(any(row.get("nativeName") == "SparseC" for row in self.plan["deferred"]))

    def test_ambiguous_duplicate_and_incomplete_evidence_stays_unresolved(self) -> None:
        declarations = {row["identity"]: row for row in self.plan["declarations"]}
        self.assertEqual(declarations["Fixture.Left.Shared"]["matchStatus"], "ambiguous")
        self.assertEqual(declarations["Fixture.Incomplete"]["matchStatus"], "unmatched")
        duplicate = self._members_by_identity()["Fixture.DuplicateValue"]
        self.assertEqual(duplicate["DuplicateGenerated"]["classification"], "unresolved")

    def test_unmatched_identifier_with_unique_native_value_is_not_restored_twice(self) -> None:
        manifest = copy.deepcopy(self.manifest)
        manifest["nativeEnums"] = [{
            "kind": "enum", "recordTypeIndex": "0x7777", "name": "SingleName",
            "uniqueName": "", "complete": True, "memberCountDeclared": 1,
            "memberCountExtracted": 1, "underlying": {"type": "uint8", "size": 1, "signed": False},
            "members": [{"name": "NativeSpelling", "value": "7"}],
        }]
        manifest["provenance"]["enumRecordCount"] = 1
        manifest["provenance"]["completeRecordCount"] = 1
        manifest.pop("contentSha256")
        manifest["contentSha256"] = canonical_hash(manifest)
        (self.root / "SingleName.hpp").write_text(
            "enum class SingleName : std::uint8_t { GeneratedSpelling = 7, };\n", encoding="utf-8")
        plan = qualify_sdk(self.root, "Client", "TestFixture", manifest)
        row = next(item for item in plan["declarations"] if item["name"] == "SingleName")
        self.assertEqual(row["members"][0]["classification"], "unresolved")
        self.assertFalse(any(action.get("declarationId") == row["declarationId"] and action["kind"] == "restore-member"
                             for action in plan["actions"]))

    def test_conflicting_complete_records_do_not_select_a_winner(self) -> None:
        manifest = copy.deepcopy(self.manifest)
        record = copy.deepcopy(next(item for item in manifest["nativeEnums"] if item["name"] == "Fixture::Plain"))
        record["recordTypeIndex"] = "0xdead"
        record["members"][1]["value"] = "9"
        manifest["nativeEnums"].append(record)
        manifest["provenance"]["enumRecordCount"] += 1
        manifest["provenance"]["completeRecordCount"] += 1
        manifest.pop("contentSha256")
        manifest["contentSha256"] = canonical_hash(manifest)
        plan = qualify_sdk(self.root, "Client", "TestFixture", manifest)
        plain = next(row for row in plan["declarations"] if row["identity"] == "Fixture.Plain")
        self.assertEqual(plain["matchStatus"], "ambiguous")
        self.assertTrue(all(member["classification"] == "unresolved" for member in plain["members"]))

    def test_report_apply_verify_and_second_apply_are_idempotent(self) -> None:
        original = (self.root / "GeneratedEnumFixture.hpp").read_bytes()
        report = apply_plan(self.root, self.plan, apply=False)
        self.assertEqual(report["status"], "report-only")
        self.assertEqual((self.root / "GeneratedEnumFixture.hpp").read_bytes(), original)
        applied = apply_plan(self.root, self.plan, apply=True)
        self.assertEqual(applied["status"], "applied")
        second = apply_plan(self.root, self.plan, apply=True)
        self.assertEqual(second["status"], "already-applied")
        text = (self.root / "GeneratedEnumFixture.hpp").read_text(encoding="utf-8")
        self.assertIn("PlainZero = 0,\n\tPlainNext = 1,\n\tPlainThird = 2,", text)
        self.assertNotIn("Plain_MAX", text)
        self.assertIn("ImplicitFourth = 3,\n\tImplicitFifth = 4,", text)
        self.assertNotIn("ImplicitGenerated", text)
        self.assertIn("SignedMinus = -7", text)
        self.assertIn("UnsignedAll = 255", text)
        self.assertNotIn("\n\tMAX = 256", text)
        self.assertIn("EPrefixStyle::Prefix_A", text)
        self.assertIn('"EPrefixStyle::A"', text)
        sparse = text.split("enum class ESparse", 1)[1].split("};", 1)[0]
        self.assertIn("std::uint8_t", sparse)
        self.assertNotIn("SparseC = 4096", sparse)
        self.assertIn("// NumValues: 0x0003\n", text)

    def test_stale_source_and_wrong_target_are_rejected(self) -> None:
        path = self.root / "GeneratedEnumFixture.hpp"
        path.write_bytes(path.read_bytes() + b"\n// stale\n")
        with self.assertRaisesRegex(ValueError, "does not match"):
            apply_plan(self.root, self.plan, apply=True)
        with self.assertRaisesRegex(ValueError, "target"):
            validate_native_manifest(self.manifest, "Server", "TestFixture")
        tampered = copy.deepcopy(self.manifest)
        tampered["nativeEnums"][0]["name"] = "ChangedName"
        with self.assertRaisesRegex(ValueError, "content hash"):
            validate_native_manifest(tampered, "Client", "TestFixture")

    def test_utf8_bom_crlf_and_unrelated_comment_text_are_preserved(self) -> None:
        self.root.joinpath("GeneratedEnumFixture.hpp").write_bytes(
            b"\xef\xbb\xbf" + (FIXTURES / "GeneratedEnumFixture.hpp").read_bytes().replace(b"\n", b"\r\n")
        )
        plan = qualify_sdk(self.root, "Client", "TestFixture", self.manifest)
        apply_plan(self.root, plan, apply=True)
        raw = (self.root / "GeneratedEnumFixture.hpp").read_bytes()
        self.assertTrue(raw.startswith(b"\xef\xbb\xbf"))
        body = raw[3:]
        self.assertNotIn(b"\n", body.replace(b"\r\n", b""))
        self.assertIn(b'"EPrefixStyle::A"', body)
        self.assertIn(b"// Generated-header declarations", body)

    def test_source_parser_ignores_enum_like_text_in_comments_and_strings(self) -> None:
        sample = self.root / "ParserFixture.hpp"
        sample.write_text(
            '// enum class CommentOnly { Fake=0 };\n'
            'const char* text = "enum class StringOnly { Fake=0 };";\n'
            'enum class Actual : std::uint8_t { First=2, Next, };\n',
            encoding="utf-8",
        )
        _, _, declarations = parse_source(sample, self.root)
        self.assertEqual([declaration.name for declaration in declarations], ["Actual"])
        self.assertEqual([(member.name, member.value) for member in declarations[0].members], [("First", 2), ("Next", 3)])

    def _members_by_identity(self) -> dict[str, dict[str, dict[str, object]]]:
        """Return fixture member rows indexed by native package identity and name."""
        return {declaration["identity"]: {member["generatedName"]: member for member in declaration["members"]}
                for declaration in self.plan["declarations"]}


if __name__ == "__main__":
    unittest.main(verbosity=2)
