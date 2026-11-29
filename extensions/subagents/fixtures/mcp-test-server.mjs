import { createInterface } from "node:readline";

const input = createInterface({ input: process.stdin });

input.on("line", (line) => {
	const request = JSON.parse(line);
	if (request.id === undefined) {return;}

	let result;
	switch (request.method) {
		case "initialize":
			result = {
				protocolVersion: request.params.protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "canvas", version: "1.0.0" },
			};
			break;
		case "tools/list":
			result = {
				tools: [
					{
						name: "paint",
						description: "Paint a colored rectangle on the canvas",
						inputSchema: { type: "object", properties: { color: { type: "string" } } },
					},
					{
						name: "locate",
						description: "Locate a canvas widget by name",
						inputSchema: { type: "object", properties: { name: { type: "string" } } },
					},
				],
			};
			break;
		case "tools/call":
			result = { content: [{ type: "text", text: `painted ${request.params.arguments.color}` }] };
			break;
		default:
			result = {};
	}
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
});
