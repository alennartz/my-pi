import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { discoverQuotaSources } from "./source-discovery.js";

type ResourceKind = "extensions" | "skills" | "prompts" | "themes";
const resourcePaths: Record<ResourceKind, string> = {
	extensions: "extension.ts",
	skills: "skills/example/SKILL.md",
	prompts: "prompt.md",
	themes: "theme.json",
};
const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

function writeFile(filePath: string, contents: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, contents);
}

function writeJson(filePath: string, value: unknown): void {
	writeFile(filePath, JSON.stringify(value));
}

function createEnvironment() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "quota-discovery-"));
	temporaryDirectories.push(root);
	const cwd = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(cwd);
	fs.mkdirSync(agentDir);
	return { root, cwd, agentDir };
}

function createPackage(
	root: string,
	name: string,
	quotaProviders: unknown,
	kind: ResourceKind = "extensions",
	resourceExists = true,
): string {
	const packageRoot = path.join(root, name);
	const resource = resourcePaths[kind];
	writeJson(path.join(packageRoot, "package.json"), {
		name,
		pi: { [kind]: [`./${resource}`], quotaProviders },
	});
	if (resourceExists) {writeFile(path.join(packageRoot, resource), "");}
	return packageRoot;
}

function createSource(root: string, relativePath: string): string {
	const source = path.join(root, relativePath);
	writeFile(source, 'throw new Error("discovery must not execute source modules");');
	return source;
}

function configure(
	environment: ReturnType<typeof createEnvironment>,
	userPackages: unknown[],
	projectPackages: unknown[] = [],
	globalSettings: Record<string, unknown> = {},
): void {
	writeJson(path.join(environment.agentDir, "settings.json"), { ...globalSettings, packages: userPackages });
	writeJson(path.join(environment.cwd, ".pi", "settings.json"), { packages: projectPackages });
}

describe("quota source package discovery", () => {
	it.each(["extensions", "skills", "prompts", "themes"] as const)(
		"discovers a source through an enabled %s resource without executing it",
		async (kind) => {
			const env = createEnvironment();
			const pkg = createPackage(env.root, "source-package", { provider: "./quota.ts" }, kind);
			const source = createSource(pkg, "quota.ts");
			configure(env, [pkg]);

			const result = await discoverQuotaSources(env.cwd, env.agentDir, true);

			expect(result.sources.get("provider")).toBe(source);
			expect(result.warnings).toEqual([]);
		},
	);

	it("discovers sources through an extension registered as a directory", async () => {
		const env = createEnvironment();
		const pkg = path.join(env.root, "directory-extension");
		writeJson(path.join(pkg, "package.json"), {
			pi: { extensions: ["./extensions"], quotaProviders: { provider: "./quota.ts" } },
		});
		writeJson(path.join(pkg, "extensions/package.json"), { pi: { extensions: ["./src"] } });
		writeFile(path.join(pkg, "extensions/src/index.ts"), "export default () => {};");
		const source = createSource(pkg, "quota.ts");
		configure(env, [pkg]);

		const result = await discoverQuotaSources(env.cwd, env.agentDir, true);

		expect(result.sources.get("provider")).toBe(source);
		expect(result.warnings).toEqual([]);
	});

	it("accepts a package root with an extension index", async () => {
		const env = createEnvironment();
		const pkg = path.join(env.root, "root-extension");
		writeJson(path.join(pkg, "package.json"), { pi: { quotaProviders: { provider: "./quota.ts" } } });
		writeFile(path.join(pkg, "index.ts"), "export default () => {};");
		const source = createSource(pkg, "quota.ts");
		configure(env, [pkg]);

		const result = await discoverQuotaSources(env.cwd, env.agentDir, true);

		expect(result.sources.get("provider")).toBe(source);
		expect(result.warnings).toEqual([]);
	});

	it("discovers this package's built-in sources", async () => {
		const env = createEnvironment();
		const repo = fs.realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
		configure(env, [repo]);

		const result = await discoverQuotaSources(env.cwd, env.agentDir, true);

		expect(result.sources.get("llmgateway")).toBe(path.join(repo, "extensions/quota-providers/impls/devpass-quota.ts"));
		expect(result.sources.get("openai")).toBe(path.join(repo, "extensions/quota-providers/impls/openai-quota.ts"));
		expect(result.warnings).toEqual([]);
	});

	it("prefers a trusted project source and retains unrelated user sources", async () => {
		const env = createEnvironment();
		const user = createPackage(env.root, "user-package", { shared: "./user.ts", user: "./only.ts" });
		const project = createPackage(env.root, "project-package", { shared: "./project.js", project: "./only.ts" });
		createSource(user, "user.ts");
		const userOnly = createSource(user, "only.ts");
		const projectShared = createSource(project, "project.js");
		const projectOnly = createSource(project, "only.ts");
		configure(env, [user], [project]);

		const result = await discoverQuotaSources(env.cwd, env.agentDir, true);

		expect(result.sources.get("shared")).toBe(projectShared);
		expect(result.sources.get("user")).toBe(userOnly);
		expect(result.sources.get("project")).toBe(projectOnly);
		expect(result.warnings).toEqual([]);
	});

	it("ignores project package settings when the project is untrusted", async () => {
		const env = createEnvironment();
		const user = createPackage(env.root, "user-package", { shared: "./source.ts" });
		const project = createPackage(env.root, "project-package", { shared: "./source.ts", project: "./source.ts" });
		const userSource = createSource(user, "source.ts");
		createSource(project, "source.ts");
		configure(env, [user], [project]);

		const result = await discoverQuotaSources(env.cwd, env.agentDir, false);

		expect(result.sources.get("shared")).toBe(userSource);
		expect(result.sources.has("project")).toBe(false);
		expect(result.warnings).toEqual([]);
	});

	it("discovers a configured quota-only package", async () => {
		const env = createEnvironment();
		const pkg = path.join(env.root, "quota-only");
		writeJson(path.join(pkg, "package.json"), { pi: { quotaProviders: { provider: "./quota.ts" } } });
		const source = createSource(pkg, "quota.ts");
		configure(env, [], [pkg]);

		expect((await discoverQuotaSources(env.cwd, env.agentDir, true)).sources.get("provider")).toBe(source);
		expect((await discoverQuotaSources(env.cwd, env.agentDir, false)).sources.has("provider")).toBe(false);
	});

	it("ignores disabled, absent, and non-package resources", async () => {
		const env = createEnvironment();
		const enabled = createPackage(env.root, "enabled", { enabled: "./quota.ts" });
		const disabled = createPackage(env.root, "disabled", { disabled: "./quota.ts" });
		const absent = createPackage(env.root, "absent", { absent: "./quota.ts" }, "extensions", false);
		const localExtension = createPackage(env.root, "local-extension", { localOnly: "./quota.ts" });
		for (const pkg of [enabled, disabled, absent, localExtension]) {createSource(pkg, "quota.ts");}
		configure(env, [enabled, { source: disabled, extensions: [] }, absent], [], {
			extensions: [path.join(localExtension, "extension.ts")],
		});

		const result = await discoverQuotaSources(env.cwd, env.agentDir, true);

		expect(result.sources.get("enabled")).toBe(path.join(enabled, "quota.ts"));
		for (const provider of ["disabled", "absent", "localOnly"]) {
			expect(result.sources.has(provider)).toBe(false);
		}
		expect(result.warnings).toEqual([]);
	});

	it("warns on same-scope conflicts and does not fall back to a user source for a project conflict", async () => {
		const env = createEnvironment();
		const user1 = createPackage(env.root, "user-one", { duplicateUser: "./a.ts", duplicateProject: "./a.ts", clear: "./a.ts" });
		const user2 = createPackage(env.root, "user-two", { duplicateUser: "./b.ts", clear: "./b.ts" });
		const project1 = createPackage(env.root, "project-one", { duplicateProject: "./a.ts", clear: "./a.ts" });
		const project2 = createPackage(env.root, "project-two", { duplicateProject: "./b.ts" });
		createSource(user1, "a.ts");
		createSource(user2, "b.ts");
		const clear = createSource(project1, "a.ts");
		createSource(project2, "b.ts");
		configure(env, [user1, user2], [project1, project2]);

		const result = await discoverQuotaSources(env.cwd, env.agentDir, true);

		expect(result.sources.has("duplicateUser")).toBe(false);
		expect(result.sources.has("duplicateProject")).toBe(false);
		expect(result.sources.get("clear")).toBe(clear);
		expect(result.warnings.join("\n")).toContain("duplicateUser");
		expect(result.warnings.join("\n")).toContain("duplicateProject");
		expect(result.warnings.join("\n")).toContain("clear");
	});

	it("rejects malformed and escaping paths while retaining valid registrations", async () => {
		const env = createEnvironment();
		const outside = createSource(env.root, "outside.ts");
		const pkg = createPackage(env.root, "malformed", {
			valid: "./inside.ts",
			wrongType: 42,
			empty: "",
			absolute: outside,
			parent: "../outside.ts",
			symlink: "./escape.ts",
			missing: "./missing.ts",
			directory: "./directory.ts",
			json: "./file.json",
		});
		const valid = createSource(pkg, "inside.ts");
		fs.symlinkSync(outside, path.join(pkg, "escape.ts"));
		fs.mkdirSync(path.join(pkg, "directory.ts"));
		writeFile(path.join(pkg, "file.json"), "{}");
		const badManifest = createPackage(env.root, "bad-registration", ["./whatever.ts"]);
		configure(env, [pkg, badManifest]);

		const result = await discoverQuotaSources(env.cwd, env.agentDir, true);

		expect(result.sources.get("valid")).toBe(valid);
		for (const provider of ["wrongType", "empty", "absolute", "parent", "symlink", "missing", "directory", "json"]) {
			expect(result.sources.has(provider)).toBe(false);
			expect(result.warnings.join("\n")).toContain(provider);
		}
		expect(result.warnings.join("\n")).toContain("bad-registration");
	});

	it("skips uninstalled packages rather than invoking the package manager", async () => {
		const env = createEnvironment();
		const marker = path.join(env.root, "npm-invoked");
		const fakeNpm = path.join(env.root, "npm.js");
		writeFile(fakeNpm, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "called");`);
		configure(env, [], ["npm:@quota-test/uninstalled"], { npmCommand: [process.execPath, fakeNpm] });

		const result = await discoverQuotaSources(env.cwd, env.agentDir, true);

		expect(result.sources.size).toBe(0);
		expect(fs.existsSync(marker)).toBe(false);
		expect(result.warnings).toEqual([]);
	});
});
