import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PI_PACKAGES, resolveTestVersions } from "./packed-versions.ts";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const optionalRoot = process.env.PI_FORGE_SUBAGENTS_ROOT ?? resolve(rootDir, "../pi-forge-subagents");
const npmCli = process.env.npm_execpath;
const npm = npmCli ? process.execPath : process.platform === "win32" ? "npm.cmd" : "npm";
const npmPrefix = npmCli ? [npmCli] : [];

const { piVersion, typeboxVersion } = resolveTestVersions(rootDir, process.env);
console.log(`Packed install test: Pi version = ${piVersion}, TypeBox version = ${typeboxVersion}`);

// Opt-in coherent fixture (PI_TEST_COHERENT_UPSTREAM=1, set by CI compatibility lanes).
// Pi 1.0.1-1.1.x declare caret ranges on their own upstream packages, which now
// resolve to newer, incompatible releases (e.g. Pi 1.1.0 + pi-codemode 1.3.0 lacks
// MCP_TYPESCRIPT_PREAMBLE) independently of Forge. Without the flag, consumers keep
// normal npm resolution; the ordinary 1.10.0 jobs are the unconstrained-consumer gate.
const UPSTREAM_PACKAGES = ["@earendil-works/pi-codemode", "@earendil-works/pi-mcp", "@earendil-works/pi-telemetry", "@earendil-works/chord"];
const coherentUpstream = process.env.PI_TEST_COHERENT_UPSTREAM === "1" && piVersion.startsWith("1.");
const upstreamPins = coherentUpstream ? UPSTREAM_PACKAGES.map((pkg) => `${pkg}@${piVersion}`) : [];
console.log(`Upstream codemode/MCP/telemetry/chord: ${coherentUpstream
	? `pinned to ${piVersion} (PI_TEST_COHERENT_UPSTREAM=1 coherent fixture)`
	: "unconstrained (normal npm resolution)"}`);

function run(command, args, opts = {}) {
	const result = spawnSync(command, args, { encoding: "utf8", ...opts });
	if (result.error) throw result.error;
	if (result.status !== 0) {
		process.stderr.write(result.stdout ?? "");
		process.stderr.write(result.stderr ?? "");
		throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status ?? 1}`);
	}
	return result.stdout;
}

function packInto(cwd, into) {
	const stdout = run(npm, [...npmPrefix, "pack", "--pack-destination", into, "--json", "--ignore-scripts"], { cwd });
	const [manifest] = JSON.parse(stdout);
	return join(into, manifest.filename);
}

function assertInstalledVersions(consumerDir, expectedPiVersion, expectedTypeboxVersion) {
	// Report upstream caret resolutions separately from the four asserted SDKs.
	// Normal consumers deliberately do not receive the coherent CI fixture pins.
	const resolved = {};
	for (const pkg of [...PI_PACKAGES, ...UPSTREAM_PACKAGES]) {
		const file = join(consumerDir, "node_modules", ...pkg.split("/"), "package.json");
		if (existsSync(file)) resolved[pkg] = JSON.parse(readFileSync(file, "utf8")).version;
	}
	console.log(`Resolved packed consumer host packages: ${JSON.stringify(resolved)}`);
	for (const pkg of PI_PACKAGES) {
		const pkgJsonPath = join(consumerDir, "node_modules", ...pkg.split("/"), "package.json");
		if (!existsSync(pkgJsonPath)) {
			throw new Error(`Consumer at ${consumerDir} missing installed package: ${pkg}`);
		}
		const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
		if (pkgJson.version !== expectedPiVersion) {
			throw new Error(`Consumer at ${consumerDir} installed ${pkg}@${pkgJson.version}, expected ${expectedPiVersion}`);
		}
	}
	if (expectedTypeboxVersion) {
		const tbPath = join(consumerDir, "node_modules", "typebox", "package.json");
		if (!existsSync(tbPath)) {
			throw new Error(`Consumer at ${consumerDir} missing installed package: typebox`);
		}
		const tbJson = JSON.parse(readFileSync(tbPath, "utf8"));
		if (tbJson.version !== expectedTypeboxVersion) {
			throw new Error(`Consumer at ${consumerDir} installed typebox@${tbJson.version}, expected ${expectedTypeboxVersion}`);
		}
	}
}

function smokeScript(imports) {
	const lines = [
		"const mainDefault = (await import('@zihanw/pi-forge')).default;",
		"const port = await import('@zihanw/pi-forge/subagent');",
		"const commandPort = await import('@zihanw/pi-forge/command-contribution');",
		"if (typeof commandPort.contributeForgeCommand !== 'function') throw new Error('command contribution export missing');",
		"if (typeof mainDefault !== 'function') throw new Error('@zihanw/pi-forge default is not a function');",
		"if (typeof port.ForgeHostClient !== 'function') throw new Error('@zihanw/pi-forge/subagent ForgeHostClient is not exported');",
	];
	for (const line of imports) lines.push(line);
	lines.push("console.log('packed-install smoke ok');");
	return lines.join("\n");
}

// The packed tarball ships .d.ts files whose relative specifiers keep the
// authored .ts extensions (TypeScript resolves them to sibling .d.ts files).
// Prove the shipped type surface resolves the way consumers use it by
// typechecking a consumer module under nodenext with the repo's own tsc.
function typeSmoke(dir, entryImports) {
	const lines = [
		"import piForge, { registerMacro, registerSlot, type PromptMacroDefinition, type PromptEnvironment, type ForgeExtensionApi } from '@zihanw/pi-forge';",
		"import { ForgeHostClient, ForgeHost, FORGE_HOST_PORT_VERSION, type ForgePrepareRequest, type ForgeHostTransport, subagentFingerprint } from '@zihanw/pi-forge/subagent';",
		"import { contributeForgeCommand, FORGE_COMMAND_DISCOVERY_EVENT, type ForgeCommandContribution } from '@zihanw/pi-forge/command-contribution';",
		"void [contributeForgeCommand, FORGE_COMMAND_DISCOVERY_EVENT]; export type { ForgeCommandContribution };",
		...entryImports,
		"const version: 1 = FORGE_HOST_PORT_VERSION;",
		"void [piForge, registerMacro, registerSlot, ForgeHostClient, ForgeHost, version, subagentFingerprint];",
		"export type { PromptMacroDefinition, PromptEnvironment, ForgeExtensionApi, ForgePrepareRequest, ForgeHostTransport };",
	];
	writeFileSync(join(dir, "smoke.ts"), lines.join("\n"));
	writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
		compilerOptions: {
			strict: true,
			noEmit: true,
			module: "nodenext",
			moduleResolution: "nodenext",
			skipLibCheck: true,
		},
		include: ["smoke.ts"],
	}));
	run(process.execPath, [join(rootDir, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"], { cwd: dir });
}

const tmp = mkdtempSync(join(tmpdir(), "pi-forge-packed-"));
try {
	// 1) main-only packed install
	const mainPack = packInto(rootDir, tmp);
	const mainOnly = mkdtempSync(join(tmpdir(), "pi-forge-packed-main-"));
	try {
		writeFileSync(join(mainOnly, "package.json"), JSON.stringify({ name: "smoke-main", private: true, type: "module" }));
		run(npm, [...npmPrefix, "install", mainPack,
			...PI_PACKAGES.map((pkg) => `${pkg}@${piVersion}`),
			`typebox@${typeboxVersion}`, ...upstreamPins,
			"--no-audit", "--no-fund", "--ignore-scripts"], { cwd: mainOnly });
		assertInstalledVersions(mainOnly, piVersion, typeboxVersion);
		writeFileSync(join(mainOnly, "smoke.mjs"), smokeScript([`const { ForgeHostPortOperation } = await import('@zihanw/pi-forge/subagent');`]));
		run(process.execPath, ["smoke.mjs"], { cwd: mainOnly });
		typeSmoke(mainOnly, []);
	} finally {
		rmSync(mainOnly, { recursive: true, force: true });
	}
	console.log("main-only packed install smoke: PASS");

	// 2) main + optional packed install
	if (existsSync(optionalRoot)) {
		const optionalPack = packInto(optionalRoot, tmp);
		const both = mkdtempSync(join(tmpdir(), "pi-forge-packed-both-"));
		try {
			writeFileSync(join(both, "package.json"), JSON.stringify({
				name: "smoke-both",
				private: true,
				type: "module",
				dependencies: {
					"@zihanw/pi-forge": `file:${mainPack}`,
					"@zihanw/pi-forge-subagents": `file:${optionalPack}`,
				},
			}, null, 2));

			run(npm, [...npmPrefix, "install",
				...PI_PACKAGES.map((pkg) => `${pkg}@${piVersion}`),
				`typebox@${typeboxVersion}`, ...upstreamPins,
				"--no-audit", "--no-fund", "--ignore-scripts"], { cwd: both });

			assertInstalledVersions(both, piVersion, typeboxVersion);

			writeFileSync(join(both, "smoke.mjs"), smokeScript([
				`const optional = await import('@zihanw/pi-forge-subagents');`,
				`if (typeof optional.default !== 'function') throw new Error('pi-forge-subagents default is not a function');`,
				`if (typeof optional.ForgeHostSession !== 'function') throw new Error('ForgeHostSession is not exported');`,
				`if (typeof optional.createForgeSubagentRuntime !== 'function') throw new Error('createForgeSubagentRuntime is not exported');`,
			]));
			run(process.execPath, ["smoke.mjs"], { cwd: both });
			typeSmoke(both, [
				"import forgeSubagents, { ForgeHostSession, createForgeSubagentRuntime, type ForgeSubagentRuntime } from '@zihanw/pi-forge-subagents';",
				"void [forgeSubagents, ForgeHostSession, createForgeSubagentRuntime];",
				"export type { ForgeSubagentRuntime };",
			]);
		} finally {
			rmSync(both, { recursive: true, force: true });
		}
		console.log("main + optional packed install smoke: PASS");
	} else {
		console.log("optional package not present; skipping main+optional packed smoke");
	}
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
