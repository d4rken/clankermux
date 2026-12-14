import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BODY = {
	messages: [
		{ role: "system", content: "Primary working directory: /home/u/repo" },
	],
};

function envelope(headers: Record<string, string>, body: unknown): string {
	return JSON.stringify({
		request: {
			headers,
			body:
				body === null
					? null
					: Buffer.from(JSON.stringify(body)).toString("base64"),
		},
	});
}

// [id, project, attribution source, stored payload or null]
const ROWS: Array<[string, string, string | null, string | null]> = [
	["header-egg", "acme/eggshell-ABC123", "header", null],
	["inherited-egg", "acme/eggshell-ABC123", "session_inherited", null],
	["inherited-orphan", "other/eggshell-XYZ", "session_inherited", null],
	["header-system", "System", "header", null],
	["inherited-system", "System", "session_inherited", null],
	["header-payload", "explicit-name", "header", envelope({}, BODY)],
	[
		"legacy",
		"legacy-proj",
		null,
		envelope({ "x-project": "legacy-proj" }, BODY),
	],
	[
		"legacy-system-capped",
		"System",
		null,
		envelope({ "x-project": "System" }, null),
	],
	["rederive", "old", null, envelope({}, BODY)],
	[
		"invalid-legacy",
		"old2",
		null,
		envelope({ "x-project": ".hidden" }, BODY),
	],
	["junk", "System", null, null],
	["string-repair", "repair-me,", null, null],
];

test("repairs history without touching client-named or legacy-header projects", () => {
	const dir = mkdtempSync(join(tmpdir(), "project-names-backfill-"));
	const dbPath = join(dir, "test.db");
	const db = new Database(dbPath);
	db.exec(`
		CREATE TABLE requests (id TEXT PRIMARY KEY, method TEXT, path TEXT,
		 project TEXT, project_attribution_source TEXT);
		CREATE TABLE request_payloads (id TEXT PRIMARY KEY, json TEXT, timestamp INTEGER);
	`);
	const insertRequest = db.query(
		"INSERT INTO requests VALUES (?, 'POST', '/v1/messages', ?, ?)",
	);
	const insertPayload = db.query(
		"INSERT INTO request_payloads VALUES (?, ?, 100)",
	);
	for (const [id, project, source, payload] of ROWS) {
		insertRequest.run(id, project, source);
		if (payload !== null) insertPayload.run(id, payload);
	}
	const snapshot = () =>
		db
			.query<{ id: string; project: string | null; source: string | null }, []>(
				"SELECT id, project, project_attribution_source AS source FROM requests ORDER BY id",
			)
			.all();

	const env: Record<string, string | undefined> = {
		...process.env,
		CLANKERMUX_DB_PATH: dbPath,
		CLANKERMUX_CONFIG_PATH: join(dir, "config.json"),
	};
	delete env.PAYLOAD_ENCRYPTION_KEY;
	// cwd is the temp dir so bun loads no .env that could set a key.
	const run = (...args: string[]) =>
		Bun.spawnSync({
			cmd: [
				process.execPath,
				join(import.meta.dir, "backfill-project-names.ts"),
				...args,
			],
			cwd: dir,
			env,
		});

	try {
		const before = snapshot();
		const dry = run("--dry-run");
		expect(dry.stderr.toString()).toBe("");
		expect(dry.exitCode).toBe(0);
		expect(snapshot()).toEqual(before);
		const out = dry.stdout.toString();
		expect(out).toContain("values changed: 1, rows would change: 1");
		expect(out).toContain("would change: 2");
		expect(out).toContain("skipped (header or inherited): 1");
		expect(out).toContain("kept (legacy x-project): 2");
		expect(out).toContain("rows would be set to NULL: 1");

		const live = run();
		expect(live.stderr.toString()).toBe("");
		expect(live.exitCode).toBe(0);
		const after = new Map(snapshot().map((r) => [r.id, r]));
		const unchanged = [
			"header-egg",
			"inherited-egg",
			"inherited-orphan",
			"header-system",
			"inherited-system",
			"header-payload",
			"legacy",
			"legacy-system-capped",
		];
		for (const id of unchanged) {
			expect(after.get(id)).toEqual(before.find((r) => r.id === id));
		}
		expect(after.get("rederive")).toEqual({
			id: "rederive",
			project: "repo",
			source: "wd_primary",
		});
		expect(after.get("invalid-legacy")).toEqual({
			id: "invalid-legacy",
			project: "repo",
			source: "wd_primary",
		});
		expect(after.get("junk")?.project).toBeNull();
		expect(after.get("string-repair")?.project).toBe("repair-me");
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
