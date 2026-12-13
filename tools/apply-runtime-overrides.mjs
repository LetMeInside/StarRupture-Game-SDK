#!/usr/bin/env node
// Adds the runtime overrides to a freshly dumped SDK.
//
// Event wrappers also stop calling the compiled lookup address, which only fits
// the dumped build, and find their function by name. Interface wrappers look on
// the object's own class first, then on the interface. Every wrapper skips the
// call and logs once when its function is not found.
//
// Usage: node tools/apply-runtime-overrides.mjs [repository root]
//
// Every override starts with a "// runtime-override:" comment. An edit that is
// already in place is skipped, so the script is safe to run again, and one an
// earlier version wrote is brought up to date. Each edit must otherwise find
// its dumped text exactly once, or nothing is written.
// The wrapper edits, in every *_functions.cpp, carry no comment: a wrapper that
// already calls InSDKUtils::CanCall is left alone. A wrapper of an unknown shape
// is an error, like a missing anchor.
//
// The one exception: a client or server dump that never names
// FindFunctionChecked has no lookup to override, so the lookup edits are left
// out for it and the rest are applied.

import { closeSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MARKER = '// runtime-override:';
// Dropped from a header an earlier run edited: the lookup no longer behaves as dumped.
const OLD_SENTENCE = ' Left unset, the SDK behaves as dumped.';
const lines = (...text) => text.join('\n') + '\n';

const declarationsAnchor = lines(
	'namespace InSDKUtils',
	'{',
	'\tuintptr_t GetImageBase();');

const declarations = lines(
	`${MARKER} values a host can supply at run time.`,
	'#define SDK_RUNTIME_OVERRIDES 1',
	'',
	'class UObject;',
	'class UFunction;',
	'',
	'namespace InSDKUtils',
	'{',
	"\t// Replaces FindFunctionChecked. Name is the FName's 8 bytes. Must never return null.",
	'\tinline UFunction* (*FindFunctionOverride)(const UObject* Obj, uint64 Name) = nullptr;',
	'',
	'\t// Address of a UWorld pointer that UWorld::GetWorld reads instead of the dumped one.',
	'\tinline void* const* GWorldOverride = nullptr;',
	'',
	"\t// Writable stand-in for a UFunction the host can't supply. UObject::ProcessEvent skips it.",
	'\talignas(16) inline thread_local unsigned char InertFunction[0x100]{};',
	'}',
	'') + declarationsAnchor;

const SDKS = ['Client', 'Server'];
const LOOKUP = 'FindFunctionChecked';
const lookupFile = (sdk) => `${sdk}/SDK/Basic.hpp`;

const findFunctionHead = lines(
	'\tinline UFunction* FindFunctionChecked(const UObject* Obj, const FName& Name)',
	'\t{');

const findFunctionBody = lines(
	'\t\tusing FFindFunctionCheckedType = UFunction*(__fastcall*)(const UObject*, uint64);',
	'\t\tauto FindFunctionCheckedAddress = reinterpret_cast<FFindFunctionCheckedType>(GetImageBase() + Offsets::FindFunctionChecked);',
	'',
	'\t\treturn CallGameFunction(FindFunctionCheckedAddress, Obj, *reinterpret_cast<const uint64*>(&Name));',
	'\t}');

const findFunctionOverride = lines(
	`\t\t${MARKER} ask the host for the function when it has set a lookup.`,
	'\t\tif (FindFunctionOverride)',
	'\t\t\treturn FindFunctionOverride(Obj, *reinterpret_cast<const uint64*>(&Name));',
	'');

const byNameComment = `\t\t${MARKER} never call the dumped address, which only fits the dumped build.`;

const declareByName = [
	`\t${MARKER} defined in Basic.cpp, where UObject is complete.`,
	'\tUFunction* FindFunctionByName(const UObject* Obj, const FName& Name);',
];

const lookupHead = lines(
	`\t${MARKER} defined in Basic.cpp, where UObject is complete.`,
	'\tUFunction* FindFunctionByName(const UObject* Obj, const FName& Name);',
	'') + findFunctionHead;

const byNameLookup = lookupHead + findFunctionOverride + lines(
	byNameComment,
	'\t\treturn FindFunctionByName(Obj, Name);',
	'\t}');

// What every wrapper uses, with or without a lookup in the dump.
const supportAnchor = lines('\tuintptr_t GetImageBase();');

const support = supportAnchor + lines(
	'',
	`\t${MARKER} defined in Basic.cpp.`,
	'\tvoid WarnMissingFunction(const char* ClassName, const char* FuncName);',
	"\t// The object's own function when its class chain has one, else the interface's.",
	'\tUFunction* FindInterfaceFunction(const UObject* Obj, const UClass* Interface, const FName& Name);',
	'',
	`\t${MARKER} false, and logged, when a wrapper has no function to call.`,
	'\tinline bool CanCall(const UFunction* Function, const char* ClassName, const char* FuncName)',
	'\t{',
	'\t\tif (Function && static_cast<const void*>(Function) != InertFunction)',
	'\t\t\treturn true;',
	'\t\tWarnMissingFunction(ClassName, FuncName);',
	'\t\treturn false;',
	'\t}',
	'');

const findViaClass = lines(
	'UFunction* BasicFilesImplUtils::FindFunctionViaClass(UClass* SearchClass, const char* OuterClassName, const char* FuncName)',
	'{',
	'\treturn SearchClass->GetFunction(OuterClassName, FuncName);',
	'}');

const defineByName = lines(
	'',
	`${MARKER} the lookup used when no host has set one. It searches by name`,
	"// from the object's own class up, so a Blueprint override is the one found.",
	'// Interfaces are not searched here: FindInterfaceFunction does that.',
	'UFunction* InSDKUtils::FindFunctionByName(const UObject* Obj, const FName& Name)',
	'{',
	'\tUFunction* Function = Obj->Class->GetFunction(Name);',
	'\treturn Function ? Function : reinterpret_cast<UFunction*>(InertFunction);',
	'}');

const supportSourceAnchor = lines(
	'UFunction* BasicFilesImplUtils::FindFunctionByFName(const FName* Name)',
	'{');

const supportSource = lines(
	`${MARKER} the object's class chain wins, so an implementer's override is`,
	"// found. A function it doesn't declare is the interface's own.",
	'UFunction* InSDKUtils::FindInterfaceFunction(const UObject* Obj, const UClass* Interface, const FName& Name)',
	'{',
	'\tUFunction* Function = FindFunctionOverride',
	'\t\t? FindFunctionOverride(Obj, *reinterpret_cast<const uint64*>(&Name))',
	'\t\t: Obj->Class->GetFunction(Name);',
	'\tif (Function && static_cast<const void*>(Function) != InertFunction)',
	'\t\treturn Function;',
	'',
	'\tFunction = Interface ? Interface->GetFunction(Name) : nullptr;',
	'\treturn Function ? Function : reinterpret_cast<UFunction*>(InertFunction);',
	'}',
	'',
	`${MARKER} one warning per function, the first time it is not found.`,
	'void InSDKUtils::WarnMissingFunction(const char* ClassName, const char* FuncName)',
	'{',
	'\t// A fixed table, so there is no lock to hold and nothing to destroy at unload.',
	'\t// Once it is full, further functions are not logged.',
	'\tstatic volatile LONG64 Warned[1024];',
	'\t// FNV-1a of "Class.Function". Zero marks a free slot.',
	'\tuint64 Hash = 0xCBF29CE484222325;',
	'\tfor (const char* Part : { ClassName, ".", FuncName })',
	'\t{',
	'\t\tfor (; *Part; ++Part)',
	'\t\t\tHash = (Hash ^ static_cast<unsigned char>(*Part)) * 0x100000001B3;',
	'\t}',
	'\tconst LONG64 Key = static_cast<LONG64>(Hash | 1);',
	'',
	'\tfor (volatile LONG64& Slot : Warned)',
	'\t{',
	'\t\tconst LONG64 Held = InterlockedCompareExchange64(&Slot, Key, 0);',
	'\t\tif (Held == Key)',
	'\t\t\treturn;',
	'\t\tif (Held != 0)',
	'\t\t\tcontinue;',
	'',
	'\t\tconst std::string Message = std::string("[SDK] Function ") + ClassName + "." + FuncName +',
	'\t\t\t" not found, so the call does nothing.";',
	'',
	'\t\t// Goes to ModLoader.log when the loader exports ModLoaderSdkWarning. Looked up',
	'\t\t// at run time, so this DLL also loads where it does not.',
	'\t\tconst HMODULE Loader = GetModuleHandleW(L"StarRupture-ModLoader-Core.dll");',
	'\t\tconst auto Warn = reinterpret_cast<void (*)(const char*)>(Loader ? GetProcAddress(Loader, "ModLoaderSdkWarning") : nullptr);',
	'\t\tif (Warn)',
	'\t\t\tWarn(Message.c_str());',
	'\t\telse',
	'\t\t\tOutputDebugStringA((Message + "\\n").c_str());',
	'\t\treturn;',
	'\t}',
	'}',
	'',
	'');

const processEventHead = lines(
	'\tvoid ProcessEvent(class UFunction* Function, void* Parms) const',
	'\t{');

const processEventBody = lines(
	'\t\tInSDKUtils::CallGameFunction(InSDKUtils::GetVirtualFunction<void(*)(const UObject*, class UFunction*, void*)>(this, Offsets::ProcessEventIdx), this, Function, Parms);',
	'\t}');

const processEventOverride = lines(
	`\t\t${MARKER} skip a missing function and the stand-in.`,
	'\t\tif (!Function || static_cast<const void*>(Function) == InSDKUtils::InertFunction)',
	'\t\t\treturn;',
	'');

const sizeCheckAnchor = lines('DUMPER7_ASSERTS_UFunction;');

const sizeCheckAssert = 'static_assert(sizeof(UFunction) <= sizeof(InSDKUtils::InertFunction), "InSDKUtils::InertFunction is smaller than UFunction");';
const earlierSizeCheck = sizeCheckAnchor + lines(
	`${MARKER} wrappers read and write UFunction members through the stand-in.`,
	sizeCheckAssert);

const sizeCheck = sizeCheckAnchor + lines(
	`${MARKER} a lookup's caller may read UFunction members through the stand-in.`,
	sizeCheckAssert);

const getWorldHead = lines(
	'class UWorld* UWorld::GetWorld()',
	'{');

const getWorldBody = lines(
	'\tif constexpr (Offsets::GWorld != 0)',
	'\t\treturn *reinterpret_cast<UWorld**>(InSDKUtils::GetImageBase() + Offsets::GWorld);',
	'',
	'\tif (UEngine* Engine = UEngine::GetEngine())',
	'\t{',
	'\t\tif (!Engine->GameViewport)',
	'\t\t\treturn nullptr;',
	'',
	'\t\treturn Engine->GameViewport->World;',
	'\t}',
	'',
	'\treturn nullptr;',
	'}');

const getWorldOverride = lines(
	`\t${MARKER} read the host's world pointer when set. It may point at null.`,
	'\tif (InSDKUtils::GWorldOverride)',
	'\t\treturn static_cast<UWorld*>(*InSDKUtils::GWorldOverride);',
	'');

const insertInBody = (file, name, head, added, body) => ({ file, name, from: head + body, to: head + added + body });

// The second "from" is a header that already has the override. "earlier" is
// what this script wrote before, replaced even though the override is present.
const lookupEdits = (sdk) => [
	{
		file: lookupFile(sdk),
		name: LOOKUP,
		from: [findFunctionHead + findFunctionBody, findFunctionHead + findFunctionOverride + findFunctionBody],
		to: byNameLookup,
	},
	{ file: `${sdk}/SDK/Basic.cpp`, name: 'lookup by name', from: findViaClass, to: findViaClass + defineByName },
];

const edits = SDKS.flatMap((sdk) => [
	{ file: `${sdk}/SDK/Basic.hpp`, name: 'declarations', from: declarationsAnchor, to: declarations },
	{ file: `${sdk}/SDK/Basic.hpp`, name: 'wrapper support', from: supportAnchor, to: support },
	...lookupEdits(sdk).map((edit) => ({ lookupOf: sdk, ...edit })),
	{ file: `${sdk}/SDK/Basic.cpp`, name: 'wrapper support', from: supportSourceAnchor, to: supportSource + supportSourceAnchor },
	insertInBody(`${sdk}/SDK/CoreUObject_classes.hpp`, 'UObject::ProcessEvent', processEventHead, processEventOverride, processEventBody),
	{ file: `${sdk}/SDK/CoreUObject_classes.hpp`, name: 'UFunction size check', from: sizeCheckAnchor, earlier: [earlierSizeCheck], to: sizeCheck },
	insertInBody(`${sdk}/SDK/Engine_functions.cpp`, 'UWorld::GetWorld', getWorldHead, getWorldOverride, getWorldBody),
]);

// Every class the headers of one SDK declare, with its name in the game and its
// bases, to tell an interface's function from the class's own.
function readClasses(dir) {
	const classes = new Map();
	for (const name of readdirSync(dir).filter((entry) => entry.endsWith('_classes.hpp'))) {
		let current;
		for (const line of readFileSync(join(dir, name), 'utf8').split(/\r?\n/)) {
			const head = /^class (?:(?:alignas|SDK_ALIGN)\([^)]*\) )?(\w+)(?: final)?(?: : (.*))?$/.exec(line);
			if (head) {
				current = { bases: [...(head[2] ?? '').matchAll(/public (\w+)/g)].map((match) => match[1]) };
				classes.set(head[1], current);
				continue;
			}
			const named = current && /STATIC_CLASS_IMPL(?:_FULLNAME)?\("([^"]*)"\)/.exec(line);
			if (named) current.gameName = named[1].split('.').pop();
		}
	}
	return classes;
}

// The base of cppClass the game calls gameName, nearest first.
function findBase(classes, cppClass, gameName) {
	const queue = [...(classes.get(cppClass)?.bases ?? [])];
	for (const base of queue) {
		if (classes.get(base)?.gameName === gameName) return base;
		queue.push(...(classes.get(base)?.bases ?? []));
	}
}

const CALL = /\bProcessEvent\(Func, /;
const CHECKED = /^\tclass UFunction\* Func = InSDKUtils::FindFunctionChecked\((this|AsUObject\(\)), (GetStaticName\(L"([^"]*)", FnName\))\);$/;
const BY_INTERFACE = /^\t\tFunc = AsUObject\(\)->Class->GetFunction\("([^"]*)", "([^"]*)"\);$/;
const BY_CLASS = /^\t\tFunc = (?:Static)?[Cc]lass(?:\(\))?->GetFunction\("([^"]*)", "([^"]*)"\);$/;
const RELOADABLE = /^\tclass UFunction\* Func = GetStaticFunction\((?:Static)?[Cc]lass(?:\(\))?, "([^"]*)", "([^"]*)", FuncInfo\);$/;

// Guards one wrapper body, given as lines. Returns its new lines, or a reason.
function guardWrapper(body, comment, signature, classes) {
	let lines_ = [...body];
	const declared = /^\/\/ Function [^.]+\.([^.]+)\./.exec(comment)?.[1];
	const owner = /(\w+)::\w+\(/.exec(signature)?.[1];
	if (!declared || !owner) return 'no function comment or class';

	let names;
	for (let i = 0; i < lines_.length && !names; i++) {
		let match;
		if ((match = CHECKED.exec(lines_[i]))) {
			const [, object, name, func] = match;
			names = [declared, func];
			let type;
			if (object !== 'this') type = 'StaticClass()';
			else if (owner.slice(1) !== declared && classes().get(owner)?.gameName !== declared) {
				const base = findBase(classes(), owner, declared);
				if (!base) return `${owner} has no base named ${declared}`;
				type = `${base}::StaticClass()`;
			}
			if (type) lines_[i] = `\tclass UFunction* Func = InSDKUtils::FindInterfaceFunction(${object}, ${type}, ${name});`;
		} else if ((match = BY_INTERFACE.exec(lines_[i]))) {
			// The object's class decides which function, so nothing is cached here.
			const [, type, func] = match;
			names = [type, func];
			if (lines_[i - 3] !== '\tstatic class UFunction* Func = nullptr;' || lines_[i - 2] !== '' || lines_[i - 1] !== '\tif (Func == nullptr)')
				return 'unexpected cache around the interface lookup';
			lines_.splice(i - 3, 4,
				'\tstatic class FName FnName;',
				`\tclass UFunction* Func = InSDKUtils::FindInterfaceFunction(AsUObject(), StaticClass(), GetStaticName(L"${func}", FnName));`);
		} else if ((match = BY_CLASS.exec(lines_[i]) ?? RELOADABLE.exec(lines_[i]))) {
			names = [match[1], match[2]];
		}
	}
	if (!names) return 'unknown lookup';

	const calls = lines_.flatMap((line, at) => (CALL.test(line) ? [at] : []));
	if (calls.length !== 1) return `${calls.length} calls`;
	let [start] = calls;
	let end = start;
	if (lines_[start - 3] === '\tauto Flgs = Func->FunctionFlags;') {
		if (lines_[end + 2] !== '\tFunc->FunctionFlags = Flgs;') return 'flags are not put back';
		start -= 3;
		end += 2;
	}
	const block = lines_.slice(start, end + 1).map((line) => (line ? `\t${line}` : line));
	lines_.splice(start, end + 1 - start,
		`\tif (InSDKUtils::CanCall(Func, "${names[0]}", "${names[1]}"))`, '\t{', ...block, '\t}');

	const inside = start + block.length + 3;
	if (lines_.some((line, at) => line.includes('Func->Function') && (at < start || at >= inside)))
		return 'the function is read outside the call';
	return lines_;
}

// Returns the new text of one *_functions.cpp, adding what it cannot guard to errors.
function guardFile(name, text, classes, errors) {
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const source = text.split(eol);
	const result = [];
	let comment = '';
	for (let i = 0; i < source.length; i++) {
		result.push(source[i]);
		if (source[i].startsWith('// Function ')) comment = source[i];
		if (source[i] !== '{') continue;
		const end = source.indexOf('}', i);
		if (end === -1) continue;
		const body = source.slice(i + 1, end);
		if (body.some((line) => CALL.test(line)) && !body.some((line) => line.includes('InSDKUtils::CanCall('))) {
			const guarded = guardWrapper(body, comment, source[i - 1], classes);
			if (typeof guarded === 'string') {
				errors.push(`${name}:${i}: ${source[i - 1]}: ${guarded}`);
				result.push(...body);
			} else {
				result.push(...guarded);
			}
		} else {
			result.push(...body);
		}
		result.push('}');
		i = end;
	}
	return result.join(eol);
}

// Loads and guards every wrapper file of both SDKs that the other edits haven't
// already loaded into files.
function guardWrappers(root, files, errors) {
	for (const sdk of SDKS) {
		const dir = join(root, sdk, 'SDK');
		let names;
		try {
			names = readdirSync(dir).filter((entry) => entry.endsWith('_functions.cpp'));
		} catch {
			continue; // the edits above already report a missing SDK
		}
		let read;
		const classes = () => (read ??= readClasses(dir));
		for (const entry of names) {
			const name = `${sdk}/SDK/${entry}`;
			const file = files.get(name) ?? load(root, name, errors);
			if (!file) continue;
			file.text = guardFile(name, file.text, classes, errors);
			files.set(name, file);
		}
	}
}

function load(root, name, errors) {
	const path = join(root, name);
	let bytes;
	try {
		bytes = readFileSync(path);
	} catch (error) {
		errors.push(`${name}: cannot read (${error.code})`);
		return;
	}
	const text = bytes.toString('utf8');
	if (!Buffer.from(text, 'utf8').equals(bytes)) {
		errors.push(`${name}: not valid UTF-8`);
		return;
	}
	return { path, original: text, text, eol: text.includes('\r\n') ? '\r\n' : '\n' };
}

// Matches whole lines only: the text must begin at the start of a line.
function positions(text, part) {
	const found = [];
	for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1)) {
		if (at === 0 || text[at - 1] === '\n' || text[at - 1] === '﻿') found.push(at);
	}
	return found;
}

// Whether any source of one SDK names the lookup. The declarations this script
// adds name it in a comment, so they don't count.
function namesLookup(root, sdk) {
	const first = join(root, lookupFile(sdk));
	let paths;
	try {
		readFileSync(first);
		paths = readdirSync(join(root, sdk), { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile() && /\.(h|hpp|inl|cpp)$/i.test(entry.name))
			.map((entry) => join(entry.parentPath, entry.name));
	} catch {
		return true; // keep the edit, so an unreadable file is reported
	}
	const added = declarations.slice(0, -declarationsAnchor.length);
	return [first, ...paths].some((path) =>
		readFileSync(path, 'utf8').replaceAll('\r\n', '\n').replace(OLD_SENTENCE, '').replace(added, '').includes(LOOKUP));
}

// Writes every file beside its target first, so a failed write changes nothing.
function replaceFiles(changed) {
	const temporary = [];
	const replaced = [];
	try {
		for (const [name, file] of changed) {
			const path = `${file.path}.runtime-overrides.tmp`;
			const handle = openSync(path, 'wx');
			temporary.push({ name, path, target: file.path });
			try {
				writeFileSync(handle, file.text, 'utf8');
			} finally {
				closeSync(handle);
			}
		}
		for (const { name, path, target } of temporary) {
			renameSync(path, target);
			replaced.push(name);
		}
	} catch (error) {
		error.replaced = replaced;
		throw error;
	} finally {
		for (const { path } of temporary) rmSync(path, { force: true });
	}
}

function apply(root) {
	const files = new Map();
	const errors = [];
	const withoutLookup = SDKS.filter((sdk) => !namesLookup(root, sdk));

	for (const edit of edits) {
		if (withoutLookup.includes(edit.lookupOf)) continue;

		let file = files.get(edit.file);
		if (!file) {
			file = load(root, edit.file, errors);
			if (!file) continue;
			file.text = file.text.replace(OLD_SENTENCE, '');
			files.set(edit.file, file);
		}

		const forms = [edit.from].flat().map((form) => form.replaceAll('\n', file.eol));
		const to = edit.to.replaceAll('\n', file.eol);
		if (positions(file.text, to).length === 1) continue;

		const find = (from) => positions(file.text, from).map((at) => ({ at, from }));
		const earlier = (edit.earlier ?? []).flatMap((form) => find(form.replaceAll('\n', file.eol)));
		const matches = earlier.length ? earlier : forms.flatMap(find);
		// An override that is present but not exactly as written here must not be applied over.
		const added = edit.to.split('\n').filter((line) => !forms[0].split(file.eol).includes(line));
		const ownMarker = added.find((line) => line.includes(MARKER)).trim();
		if (!earlier.length && file.text.includes(ownMarker)) {
			errors.push(`${edit.file}: ${edit.name}: the override is present but has been changed`);
		} else if (matches.length !== 1) {
			errors.push(`${edit.file}: ${edit.name}: expected the dumped text exactly once, found ${matches.length}. ` +
				'The anchor is missing or the dumped body has changed.');
		} else {
			const [{ at, from }] = matches;
			file.text = file.text.slice(0, at) + to + file.text.slice(at + from.length);
		}
	}

	guardWrappers(root, files, errors);

	if (errors.length) throw new Error(errors.slice(0, 20).join('\n') + (errors.length > 20 ? `\nand ${errors.length - 20} more` : ''));

	const changed = [...files].filter(([, file]) => file.text !== file.original);
	replaceFiles(changed);
	return { changed: changed.map(([name]) => name), withoutLookup };
}

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
try {
	const { changed, withoutLookup } = apply(root);
	console.log(changed.length ? changed.map((name) => `changed ${name}`).join('\n') : 'Runtime overrides already applied.');
	for (const sdk of withoutLookup) {
		console.log(`note: the ${sdk.toLowerCase()} dump has no ${LOOKUP}, so there is no function lookup to override.`);
	}
} catch (error) {
	const outcome = error.replaced?.length
		? `stopped after replacing ${error.replaced.join(', ')}. Run it again.`
		: 'nothing written.';
	console.error(`apply-runtime-overrides: ${outcome}\n${error.message}`);
	process.exitCode = 1;
}
