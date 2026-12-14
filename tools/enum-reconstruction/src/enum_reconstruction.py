"""Offline native enum evidence, qualification, and SDK source repair CLI."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from native_manifest import build_native_manifest, validate_native_manifest
from qualification import PLAN_FORMAT, PLAN_VERSION, qualify_sdk
from repair import apply_plan, current_file_hashes


def _read_json(path: Path) -> dict[str, Any]:
    """Load a UTF-8 JSON object and reject non-object roots."""
    value = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(value, dict): raise ValueError(f"expected JSON object in {path}")
    return value


def _write_json(path: Path, value: dict[str, Any]) -> None:
    """Write stable, human-readable UTF-8 JSON without altering SDK sources."""
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    path.write_text(data, encoding="utf-8", newline="\n")


def _plan_summary(plan: dict[str, Any]) -> dict[str, Any]:
    """Summarize proven actions and unresolved/deferred evidence."""
    actions: dict[str, int] = {}
    for action in plan.get("actions", []):
        key = action["kind"]
        actions[key] = actions.get(key, 0) + 1
    classes: dict[str, int] = {}
    declarations = plan.get("declarations", [])
    enumerators = 0
    for declaration in declarations:
        for member in declaration.get("members", []):
            classes[member["classification"]] = classes.get(member["classification"], 0) + 1
            enumerators += 1
    deferred: dict[str, int] = {}
    for item in plan.get("deferred", []):
        key = item["kind"]
        deferred[key] = deferred.get(key, 0) + 1
    datatype_group_status = {"applied": 0, "deferred": 0}
    for group in plan.get("datatypeGroups", []):
        datatype_group_status[group["status"]] = datatype_group_status.get(group["status"], 0) + 1
    return {"target": plan["target"], "gameBuildId": plan["gameBuildId"],
            "sourceFiles": plan["sourceFileCount"], "enumDeclarations": len(declarations),
            "generatedEnumerators": enumerators, "matchStatus": {
                "matched": sum(row["matchStatus"] == "matched-complete-unique" for row in declarations),
                "ambiguous": sum(row["matchStatus"] == "ambiguous" for row in declarations),
                "unmatched": sum(row["matchStatus"] == "unmatched" for row in declarations)},
            "memberClassifications": classes, "proposedActions": actions,
            "datatypeGroups": datatype_group_status,
            "byteBackedStorageRepairs": len(plan.get("fieldStorageEdits", [])),
            "deferred": deferred, "sourceTreeSha256": plan["sourceTreeSha256"],
            "sourceTreeSha256After": plan.get("sourceTreeSha256After")}


def _extract(args: argparse.Namespace) -> dict[str, Any]:
    """Create a native manifest after strict PE/PDB and DIA identity checks."""
    manifest = build_native_manifest(args.target, args.build_id, args.executable,
                                     args.pdb, args.dia_extractor, args.dia_dll, args.sdk_root)
    _write_json(args.output, manifest)
    return {"status": "extracted", "target": args.target, "gameBuildId": args.build_id,
            "nativeEnumRecords": len(manifest["nativeEnums"]),
            "completeNativeEnumRecords": manifest["provenance"]["completeRecordCount"],
            "contentSha256": manifest["contentSha256"], "output": str(args.output)}


def _qualify(args: argparse.Namespace) -> dict[str, Any]:
    """Build a report-only, source-snapshot-bound correction plan."""
    manifest = _read_json(args.native_manifest)
    use_site_evidence = _read_json(args.use_site_evidence) if args.use_site_evidence else None
    plan = qualify_sdk(args.sdk_root, args.target, args.build_id, manifest, use_site_evidence,
                       args.plain_char_mode)
    _write_json(args.output, plan)
    summary = _plan_summary(plan)
    summary.update({"status": "plan-created", "output": str(args.output),
                    "planSha256": plan["contentSha256"]})
    return summary


def _repair(args: argparse.Namespace) -> dict[str, Any]:
    """Report proposed changes by default or apply a fully validated plan."""
    plan = _read_json(args.evidence)
    if plan.get("target") != args.target:
        raise ValueError(f"evidence target is {plan.get('target')!r}; requested {args.target!r}")
    if plan.get("gameBuildId") != args.build_id:
        raise ValueError("evidence game build does not match the requested SDK build")
    expected_char_mode = plan.get("targetConfiguration", {}).get("plainCharMode", "unknown")
    if args.plain_char_mode != expected_char_mode:
        raise ValueError("repair plain-char configuration does not match the qualified plan")
    result = apply_plan(args.sdk_root, plan, args.apply, args.plain_char_mode)
    return {**_plan_summary(plan), **result, "evidence": str(args.evidence)}


def _verify(args: argparse.Namespace) -> dict[str, Any]:
    """Check that an SDK tree exactly matches the qualified corrected snapshot."""
    plan = _read_json(args.evidence)
    if plan.get("target") != args.target or plan.get("gameBuildId") != args.build_id:
        raise ValueError("evidence target/build does not match verification request")
    expected_char_mode = plan.get("targetConfiguration", {}).get("plainCharMode", "unknown")
    if args.plain_char_mode != expected_char_mode:
        raise ValueError("verification plain-char configuration does not match the qualified plan")
    if plan.get("format") != PLAN_FORMAT or plan.get("schemaVersion") != PLAN_VERSION:
        raise ValueError("unsupported repair plan format or schema")
    expected_hash = __import__("hashlib").sha256(json.dumps(
        {key: value for key, value in plan.items() if key != "contentSha256"},
        sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()
    if plan.get("contentSha256") != expected_hash:
        raise ValueError("repair plan content hash does not match")
    actual = current_file_hashes(args.sdk_root)
    if actual != plan.get("sourceFileHashesAfter"):
        raise ValueError("SDK tree does not match the qualified corrected snapshot")
    return {"status": "verified", "target": args.target, "gameBuildId": args.build_id,
            "sourceFiles": len(actual), "sourceTreeSha256": plan["sourceTreeSha256After"]}


def _add_target_args(parser: argparse.ArgumentParser) -> None:
    """Add explicit target and build identifiers to a CLI operation."""
    parser.add_argument("--target", required=True, choices=("Client", "Server"))
    parser.add_argument("--build-id", required=True, help="exact game build identifier from the matching executable")


def create_parser() -> argparse.ArgumentParser:
    """Build the documented standalone command-line interface."""
    parser = argparse.ArgumentParser(description="Qualify and repair generated game SDK enum declarations.")
    subparsers = parser.add_subparsers(dest="command", required=True)
    extract = subparsers.add_parser("extract", help="validate a PE/PDB pair and emit native enum evidence")
    _add_target_args(extract)
    extract.add_argument("--executable", type=Path, required=True)
    extract.add_argument("--pdb", type=Path, required=True)
    extract.add_argument("--dia-extractor", type=Path, required=True)
    extract.add_argument("--dia-dll", type=Path, required=True)
    extract.add_argument("--sdk-root", type=Path, required=True, help="matching generated Client or Server SDK tree to scope evidence")
    extract.add_argument("--output", type=Path, required=True)
    extract.set_defaults(handler=_extract)
    qualify = subparsers.add_parser("qualify", help="inventory the full SDK and create a report-only repair plan")
    _add_target_args(qualify)
    qualify.add_argument("--sdk-root", type=Path, required=True)
    qualify.add_argument("--native-manifest", type=Path, required=True)
    qualify.add_argument("--use-site-evidence", type=Path,
                         help="optional PDB-qualified field-use evidence from the matching build")
    qualify.add_argument("--plain-char-mode", choices=("unknown", "signed", "unsigned"), default="unknown",
                         help="explicit target compilation contract; select signed only when plain char is signed")
    qualify.add_argument("--output", type=Path, required=True)
    qualify.set_defaults(handler=_qualify)
    repair = subparsers.add_parser("repair", help="report or apply a previously qualified plan")
    _add_target_args(repair)
    repair.add_argument("--sdk-root", type=Path, required=True)
    repair.add_argument("--evidence", type=Path, required=True)
    repair.add_argument("--plain-char-mode", choices=("unknown", "signed", "unsigned"), default="unknown",
                        help="must match the target configuration recorded by qualification")
    repair.add_argument("--apply", action="store_true", help="apply after whole-tree validation; default is report-only")
    repair.set_defaults(handler=_repair)
    verify = subparsers.add_parser("verify", help="verify the SDK tree against a corrected qualified plan")
    _add_target_args(verify)
    verify.add_argument("--sdk-root", type=Path, required=True)
    verify.add_argument("--evidence", type=Path, required=True)
    verify.add_argument("--plain-char-mode", choices=("unknown", "signed", "unsigned"), default="unknown",
                        help="must match the target configuration recorded by qualification")
    verify.set_defaults(handler=_verify)
    return parser


def main(argv: list[str] | None = None) -> int:
    """Run one CLI operation and print deterministic machine-readable JSON."""
    parser = create_parser()
    args = parser.parse_args(argv)
    try:
        result = args.handler(args)
    except (OSError, ValueError, KeyError, json.JSONDecodeError) as error:
        print(f"enum-reconstruction: error: {error}", file=sys.stderr)
        return 2
    print(f"Enum reconstruction {result.get('status')}: {result.get('target', '')} {result.get('gameBuildId', '')}".strip())
    print(json.dumps(result, sort_keys=True, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
