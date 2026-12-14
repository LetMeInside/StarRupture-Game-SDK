# Native enum reconstruction

This standalone tool compares generated Client or Server SDK enums with complete native enum records from the matching game PDB. It inventories every enumerator, creates a source-snapshot-bound correction plan, and applies only corrections supported by the evidence. Report-only is the default.

The tool is Python standard-library only for manifest qualification, scanning, reporting, repair, and verification. Native extraction uses the Windows x64 Visual Studio C++ toolchain and the installed DIA SDK. No DIA registration is required.

## Build the DIA extractor

Run from this directory in PowerShell. `vswhere` locates Visual Studio; the `amd64` DIA library is linked and loaded by absolute path at runtime.

```powershell
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
$vcvars = Join-Path $vs 'Common7\Tools\VsDevCmd.bat'
$diaInclude = Join-Path $vs 'DIA SDK\include'
$diaLibrary = Join-Path $vs 'DIA SDK\lib\amd64'
New-Item -ItemType Directory -Force .\build | Out-Null
cmd /d /c "`"$vcvars`" -arch=amd64 && cl /nologo /std:c++17 /EHsc /W4 /I`"$diaInclude`" src\NativeEnumExtract.cpp /link /LIBPATH:`"$diaLibrary`" diaguids.lib advapi32.lib ole32.lib oleaut32.lib /OUT:build\NativeEnumExtract.exe"
```

The extractor validates the expected PDB GUID and age through `IDiaDataSource::loadAndValidateDataFromPdb`, using registration-free DIA loading. The manifest builder also checks the executable PE RSDS identity against the PDB and records executable/PDB SHA-256 values. Keep the executable, PDB, DIA DLL, and selected generated SDK from the same target and game build.

## Extract native evidence

Supply the exact build identifier and corresponding generated SDK root. The SDK root scopes the manifest to native enum names that could match declarations in that tree, while retaining every matching PDB record so duplicate and conflicting definitions remain visible.

```powershell
python src\enum_reconstruction.py extract `
  --target Client `
  --build-id '++Earth20+Kobalt-CL-131596' `
  --executable 'C:\path\to\Client.exe' `
  --pdb 'C:\path\to\Client.pdb' `
  --dia-extractor .\build\NativeEnumExtract.exe `
  --dia-dll 'C:\path\to\DIA SDK\bin\amd64\msdia140.dll' `
  --sdk-root 'C:\path\to\Client SDK' `
  --output .\Client-NativeEvidence.v1.json
```

Use a separate command and output manifest for `Server`. The native evidence format is `starrupture.native-enum-evidence` schema version 1. Its deterministic content hash covers target, build ID, PE/PDB identity and hashes, DIA validation, native enum identity, completeness, underlying type, and exact signed/unsigned integer values. Integer values are serialized as decimal strings; no float conversion is used. Completeness comes from the CodeView enum record and declared versus extracted member counts.

## Qualify the complete generated tree

Qualification recursively scans `.h`, `.hpp`, `.cpp`, `.inl`, `.cc`, and `.cxx` files. It writes one plan containing every enum declaration and enumerator, candidate matching evidence, correction actions, unresolved cases, and deferred type mismatches.

```powershell
python src\enum_reconstruction.py qualify `
  --target Client `
  --build-id '++Earth20+Kobalt-CL-131596' `
  --sdk-root 'C:\path\to\Client SDK' `
  --native-manifest .\Client-NativeEvidence.v1.json `
  --output .\Client-RepairPlan.v1.json
```

The plan format is `starrupture.enum-reconstruction-plan` schema version 1. It records SHA-256 for every supported SDK source file and the full source-tree fingerprint before and after the proposed patch. It also binds to the native evidence hash. Matching uses complete native records plus names, values, type shape, and corroborating identity. Conflicting or incomplete records do not establish non-membership.

## Report, apply, and verify

`repair` is report-only unless `--apply` is supplied. The entire plan and source snapshot are validated and patched in memory before any write. Stale files, mismatched target/build, bad evidence hashes, overlapping edits, and unsupported source anchors are rejected. A second apply of the same plan is a no-op.

```powershell
# Report only; no source files are written.
python src\enum_reconstruction.py repair --target Client --build-id '++Earth20+Kobalt-CL-131596' --sdk-root 'C:\path\to\Client SDK' --evidence .\Client-RepairPlan.v1.json

# Apply the validated plan.
python src\enum_reconstruction.py repair --target Client --build-id '++Earth20+Kobalt-CL-131596' --sdk-root 'C:\path\to\Client SDK' --evidence .\Client-RepairPlan.v1.json --apply

# Verify exact corrected source file hashes.
python src\enum_reconstruction.py verify --target Client --build-id '++Earth20+Kobalt-CL-131596' --sdk-root 'C:\path\to\Client SDK' --evidence .\Client-RepairPlan.v1.json
```

The source editor changes only qualified member spans, exact fully qualified reference tokens, and established `NumValues` annotations. It preserves UTF-8 BOMs and line endings, and it writes explicit values where removing an earlier implicit enumerator would otherwise change later values. It rejects ambiguous anchors and collisions. Unscoped token references that cannot be attributed safely are reported and deferred.

## Regression fixtures

Run the permanent standard-library test suite:

```powershell
python tests\test_enum_reconstruction.py
```

`fixtures\NativeEnumFixture.cpp` covers scoped/unscoped, nested, duplicate-valued, sparse, signed/unsigned boundary, flags, and explicit sentinel declarations. Its DIA evidence fixture was extracted from the compiled test PDB. `fixtures\GeneratedEnumFixture.hpp` exercises generated-only entries, incorrect names and values, missing members, comments, strings, implicit values, and source formatting. `fixtures\EnumStorageLayoutFixture.cpp` statically demonstrates how widening an enum without changing its byte-backed property representation changes the containing structure layout.

Compile only these standalone fixtures and the standalone DIA utility. Do not build the generated SDK, plugins, or ModLoader as part of this tool's workflow.

## Safety boundaries

- Artificial membership is determined from complete matching native definitions, never from sentinel names or numeric ranges.
- Proven generated-only members are removed; explicitly native members remain.
- Proven names and values are repaired only when source references and retained underlying types permit it.
- Missing native members are restored only with complete membership, exact values, an unambiguous identifier, and retained-type representability.
- Native underlying-type differences are reported, not changed. Numeric repairs that cannot fit the currently emitted type are deferred.
- Unmatched, conflicting, ambiguous, incomplete, and reflection-only declarations remain untouched and are reported. An unmatched enum is not presumed Blueprint-defined.
- The evidence manifest avoids reopening the PDB during qualification and repair. Extract a new manifest for each validated target/build pair.

No build-specific manifest, full SDK copy, PDB, game executable, or plugin material belongs in this directory's contribution. CI or generation-workflow integration should be proposed separately after maintainer review; this tool does not alter existing workflows.

