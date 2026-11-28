import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function registerFakeQuotaPackage(agentDir: string, providerIds: string[]): void {
	const packageDir = join(agentDir, "quota-source-package");
	mkdirSync(packageDir, { recursive: true });
	copyFileSync(join(import.meta.dirname, "fake-quota-source.ts"), join(packageDir, "source.ts"));
	writeFileSync(join(packageDir, "extension.js"), "export default function () {}\n");
	writeFileSync(join(packageDir, "package.json"), JSON.stringify({
		name: "quota-source-test-package",
		type: "module",
		pi: {
			extensions: ["./extension.js"],
			quotaProviders: Object.fromEntries(providerIds.map((id) => [id, "./source.ts"])),
		},
	}));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [packageDir] }));
}
