import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	cpSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

import { ensurePreamblePatch } from "./host-patch.ts";

it("preserves prompt behavior in the installed SDK and CLI after patching", () => {
	const installed = dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
	const temporary = mkdtempSync(join(tmpdir(), "persona-host-runtime-"));
	const host = join(temporary, "host");
	try {
		cpSync(installed, host, { recursive: true });
		symlinkSync(dirname(dirname(installed)), join(temporary, "node_modules"), "dir");
		expect(["patched", "already-patched"]).toContain(ensurePreamblePatch(host).kind);
		expect(ensurePreamblePatch(host)).toEqual({ kind: "already-patched" });

		const builders = [join(host, "dist", "core", "system-prompt.js")];
		const bundle = join(host, "dist", "bundle");
		for (const directory of [bundle, join(bundle, "chunks")]) {
			for (const entry of readdirSync(directory)) {
				if (!entry.endsWith(".js")) {continue;}
				const file = join(directory, entry);
				if (!readFileSync(file, "utf8").includes("Invalid system prompt section name")) {continue;}
				appendFileSync(file, "\nexport { buildSystemPromptSections, buildSystemPromptState, buildSystemPrompt, diffSystemPromptSections };\n");
				builders.push(file);
			}
		}
		expect(builders.length).toBeGreaterThan(1);

		for (const builder of builders) {
			execFileSync(process.execPath, ["--input-type=module", "-e", `
				import assert from "node:assert/strict";
				const { buildSystemPromptSections, buildSystemPromptState, buildSystemPrompt, diffSystemPromptSections } =
					await import(${JSON.stringify(pathToFileURL(builder).href)});
				const input = {
					cwd: "/workspace",
					selectedTools: ["read", "bash"],
					toolSnippets: { read: "Read a file", bash: "Run a command" },
					promptGuidelines: ["Preserve user changes"],
					appendSystemPrompt: "Additional instructions",
					contextFiles: [{ path: "/workspace/AGENTS.md", content: "Project instructions" }],
					skills: [{ name: "example", description: "Example skill", filePath: "/skills/example/SKILL.md", baseDir: "/skills/example", disableModelInvocation: false }],
					model: { id: "model-a", name: "Model A", provider: "example" },
					sections: { subagents: "Agent definitions", "model-overlays": "Model instructions" },
				};
				const baseline = buildSystemPromptSections(input);
				const personaInput = { ...input, sections: { ...input.sections, preamble: "Workspace persona" } };
				const persona = buildSystemPromptSections(personaInput);
				assert.equal(persona.preamble, "Workspace persona");
				assert.deepEqual(persona, { ...baseline, preamble: "Workspace persona" });
				for (const section of ["tools", "rules", "docs", "project_context", "skills", "model", "cwd", "subagents", "model-overlays"]) {
					assert.ok(persona[section], section + " must remain present");
				}
				assert.match(persona.model, /Model A/);
				const text = buildSystemPrompt(personaInput);
				assert.ok(text.startsWith("Workspace persona"));
				assert.ok(!text.includes(baseline.preamble));

				const explicitInput = { ...input, customPrompt: "Explicit launch prompt" };
				assert.deepEqual(buildSystemPromptSections({ ...personaInput, customPrompt: explicitInput.customPrompt }), buildSystemPromptSections(explicitInput));
				assert.equal(buildSystemPromptSections({ ...personaInput, customPrompt: explicitInput.customPrompt }).preamble, "Explicit launch prompt");
				assert.deepEqual(buildSystemPromptState({ ...personaInput, forceSystemPrompt: "Forced prompt" }), { content: "Forced prompt" });

				const switched = buildSystemPromptSections({ ...personaInput, model: { id: "model-b", name: "Model B", provider: "example" } });
				assert.match(switched.model, /Model B/);
				assert.deepEqual(diffSystemPromptSections(persona, switched), { model: switched.model });
				const edited = buildSystemPromptSections({ ...personaInput, sections: { ...personaInput.sections, preamble: "Edited persona" } });
				assert.deepEqual(diffSystemPromptSections(persona, edited), { preamble: "Edited persona" });
				assert.throws(() => buildSystemPromptSections({ ...input, sections: { "invalid tag": "Rejected" } }), /Invalid system prompt section name/);
			`], { encoding: "utf8", timeout: 30_000 });
		}
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
}, 60_000);
