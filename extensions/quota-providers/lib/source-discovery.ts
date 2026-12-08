import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";

type Scope = "user" | "project";
type ScopedSources = Record<Scope, Map<string, Set<string>>>;

const resourceTypes = ["extensions", "skills", "prompts", "themes"] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function isInside(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isFile(filePath: string): boolean {
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function readPackageSources(root: string, warnings: string[], quotaOnly: boolean): Map<string, string> {
	const sources = new Map<string, string>();
	const manifestPath = path.join(root, "package.json");
	if (!existsSync(manifestPath)) {return sources;}

	let manifest: unknown;
	try {
		manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch (error) {
		warnings.push(`quota-providers: cannot read ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
		return sources;
	}

	const pi = asRecord(asRecord(manifest)?.pi);
	if (!pi || !("quotaProviders" in pi)) {return sources;}
	if (quotaOnly && (
		resourceTypes.some((type) => type in pi || existsSync(path.join(root, type))) ||
		isFile(path.join(root, "index.ts")) || isFile(path.join(root, "index.js"))
	)) {return sources;}
	const providers = asRecord(pi.quotaProviders);
	if (!providers) {
		warnings.push(`quota-providers: ${manifestPath} pi.quotaProviders must be an object`);
		return sources;
	}

	let realRoot: string;
	try {
		realRoot = realpathSync(root);
	} catch (error) {
		warnings.push(`quota-providers: cannot resolve package ${root}: ${error instanceof Error ? error.message : String(error)}`);
		return sources;
	}

	for (const [providerId, entry] of Object.entries(providers)) {
		const label = `quota-providers: ${manifestPath} provider ${JSON.stringify(providerId)}`;
		if (!providerId.trim() || typeof entry !== "string" || !entry.trim()) {
			warnings.push(`${label} must name a relative source file`);
			continue;
		}
		if (path.isAbsolute(entry) || path.win32.isAbsolute(entry)) {
			warnings.push(`${label} source must be relative to its package`);
			continue;
		}
		const candidate = path.resolve(realRoot, entry);
		if (!isInside(realRoot, candidate)) {
			warnings.push(`${label} source must remain inside its package`);
			continue;
		}
		try {
			const realSource = realpathSync(candidate);
			if (!isInside(realRoot, realSource)) {
				warnings.push(`${label} source must remain inside its package`);
				continue;
			}
			if (!statSync(realSource).isFile() || !/\.[cm]?[jt]sx?$/i.test(realSource)) {
				warnings.push(`${label} source must be a TypeScript or JavaScript file`);
				continue;
			}
			sources.set(providerId, realSource);
		} catch (error) {
			warnings.push(`${label} source cannot be read: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return sources;
}

export async function discoverQuotaSources(
	cwd: string,
	agentDir: string,
	projectTrusted: boolean,
): Promise<{ sources: Map<string, string>; warnings: string[] }> {
	const warnings: string[] = [];
	const sources = new Map<string, string>();
	const roots = new Map<string, { scope: Scope; quotaOnly: boolean }>();
	const scoped: ScopedSources = { user: new Map(), project: new Map() };

	try {
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
		for (const failure of settingsManager.drainErrors()) {
			warnings.push(`quota-providers: cannot read ${failure.scope} settings: ${failure.error.message}`);
		}
		const pm = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		const resolved = await pm.resolve(async () => "skip");
		for (const type of resourceTypes) {
			for (const resource of resolved[type]) {
				const { origin, scope, packageRoot, baseDir } = resource.metadata;
				const root = packageRoot ?? baseDir;
				if (!resource.enabled || origin !== "package" || !root || (scope !== "user" && scope !== "project")) {continue;}
				if (path.resolve(resource.path) === path.resolve(root) && !isFile(resource.path)
					&& !isFile(path.join(root, "index.ts")) && !isFile(path.join(root, "index.js"))) {continue;}
				if (scope === "project" && !projectTrusted) {continue;}
				if (!roots.has(root) || scope === "project") {roots.set(root, { scope, quotaOnly: false });}
			}
		}
		for (const { scope, installedPath } of pm.listConfiguredPackages()) {
			if (!installedPath || (scope === "project" && !projectTrusted)) {continue;}
			const existing = roots.get(installedPath);
			if (!existing || (existing.quotaOnly && scope === "project")) {
				roots.set(installedPath, { scope, quotaOnly: true });
			}
		}
	} catch (error) {
		warnings.push(`quota-providers: package discovery failed: ${error instanceof Error ? error.message : String(error)}`);
		return { sources, warnings };
	}

	for (const [root, { scope, quotaOnly }] of roots) {
		for (const [providerId, source] of readPackageSources(root, warnings, quotaOnly)) {
			const candidates = scoped[scope].get(providerId) ?? new Set<string>();
			candidates.add(source);
			scoped[scope].set(providerId, candidates);
		}
	}

	for (const scope of ["user", "project"] as const) {
		for (const [providerId, candidates] of scoped[scope]) {
			sources.delete(providerId);
			if (candidates.size === 1) {
				const [source] = candidates;
				sources.set(providerId, source);
			} else {
				warnings.push(`quota-providers: conflicting ${scope} sources for provider ${JSON.stringify(providerId)}: ${[...candidates].join(", ")}`);
			}
		}
	}
	return { sources, warnings };
}
