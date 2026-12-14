import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";

import { copyLogJson, LogEntry } from "./log-entry.tsx";
import { presentLog } from "./structured-log.ts";

test("copies the complete JSON record including message, timestamp, severity and error context", async () => {
	const data = { level: 50, time: 0, msg: "failed", error: { message: "outer", cause: { message: "root" } } };
	const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue();
	expect(await copyLogJson(data, { writeText })).toBe("Copied JSON");
	expect(writeText).toHaveBeenCalledExactlyOnceWith(JSON.stringify(data, undefined, 2));
});

test("copy failure feedback is safe and retryable", async () => {
	const writeText = vi.fn<(value: string) => Promise<void>>().mockRejectedValueOnce(new Error("private"));
	expect(await copyLogJson({}, { writeText })).toBe("Unable to copy JSON");
	writeText.mockResolvedValueOnce();
	expect(await copyLogJson({}, { writeText })).toBe("Copied JSON");
	expect(await copyLogJson({}, undefined)).toBe("Unable to copy JSON");
});

test("details are collapsed initially with message and minute timestamp in the summary", () => {
	const entry = presentLog('{"time":0,"msg":"Ready","level":"info"}')!;
	const html = renderToStaticMarkup(<LogEntry entry={entry} />);
	expect(html).toMatch(/^<details class="log-entry log-entry-info"><summary>/);
	expect(html).toMatch(/<summary>[^]*Ready[^]*<time[^]*<\/summary>/);
	expect(html).toContain('class="text-action"');
	expect(html).toContain('role="status"');
});

test("request summaries show severity, status, method and path in order before the timestamp", () => {
	const request = {
		level: 30,
		time: "2026-11-05T05:00:40.361Z",
		msg: "Request completed",
		method: "GET",
		path: "/api/agents",
		status: 200,
		durationMs: 3,
	};
	const html = renderToStaticMarkup(<LogEntry entry={presentLog(JSON.stringify(request))!} />);
	expect(html).toMatch(
		/^<details class="log-entry log-entry-info"><summary><span class="log-summary-fields log-summary-fields-http">/,
	);
	const positions = ["log-level", "log-status", "log-method", "log-path", "<time"].map((marker) =>
		html.indexOf(marker),
	);
	expect(
		positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1]!)),
	).toBe(true);
	expect(html).toContain(
		'>info</span><span class="log-status">200</span><span class="log-method">GET</span><span class="log-path">/api/agents</span>',
	);
});

test("failed request summaries keep their own severity and status", () => {
	const failed = { level: 50, time: 0, msg: "Request completed", method: "POST", path: "/api/agents", status: 500 };
	const html = renderToStaticMarkup(<LogEntry entry={presentLog(JSON.stringify(failed))!} />);
	expect(html).toMatch(/^<details class="log-entry log-entry-error">/);
	expect(html).toContain(
		'>error</span><span class="log-status">500</span><span class="log-method">POST</span><span class="log-path">/api/agents</span>',
	);
});

test("generic summaries keep the plain message without HTTP slots", () => {
	const entry = presentLog('{"time":0,"msg":"Ready","level":"info"}')!;
	const html = renderToStaticMarkup(<LogEntry entry={entry} />);
	expect(html).toContain('<span class="log-summary-fields">');
	expect(html).toContain('class="log-message"');
	expect(html).not.toContain("log-status");
	expect(html).not.toContain("log-method");
	expect(html).not.toContain("log-path");
});

test("long paths stay complete in the expanded context and copied JSON", async () => {
	const longPath = "/api/" + "agents/".repeat(40) + "summary";
	const entry = presentLog(
		JSON.stringify({ level: 30, msg: "Request completed", method: "GET", path: longPath, status: 200 }),
	)!;
	const html = renderToStaticMarkup(<LogEntry entry={entry} />);
	expect(html.match(new RegExp(longPath, "g"))?.length).toBe(2);
	const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue();
	expect(await copyLogJson(entry.data, { writeText })).toBe("Copied JSON");
	expect(writeText).toHaveBeenCalledExactlyOnceWith(JSON.stringify(entry.data, undefined, 2));
	expect(writeText.mock.calls[0]![0]).toContain(longPath);
});
