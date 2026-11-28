import { createProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { streamMock } from "./stream.js";

export default function registerMockProvider(pi: ExtensionAPI): void {
	pi.registerProvider(createProvider({
		id: "mock",
		name: "Mock",
		baseUrl: "http://localhost:0",
		auth: { apiKey: { name: "Mock", resolve: async () => ({ auth: {} }) } },
		models: [{
			id: "mock",
			name: "Mock",
			provider: "mock",
			api: "my-pi-mock",
			baseUrl: "http://localhost:0",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		}],
		api: { stream: streamMock, streamSimple: streamMock },
	}));
}
