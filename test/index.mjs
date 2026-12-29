/* eslint-disable import/no-extraneous-dependencies */
//@ts-check
import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { transform } from "esbuild";

if (!existsSync(new URL("../esm/index.mjs", import.meta.url))) {
	childProcess.execSync("npm run build", {
		cwd: new URL("../", import.meta.url),
		stdio: "inherit",
	});
}

const cwd = new URL(".", import.meta.url);
/** @type {Set<{name: string, fn: () => void | Promise<void>}>} */
const closeFunctions = new Set();
const onClose = async () => {
	const total = closeFunctions.size;
	for (const { name, fn } of closeFunctions) {
		const index = total - closeFunctions.size;
		console.info(`closing ${name} (${index + 1}/${total})`);
		await fn();
		console.info(`closed ${name} (${index + 1}/${total})`);
	}
	closeFunctions.clear();
};

/**
 * @param {string} command
 */
const start = async (command) => {
	const abc = new AbortController();
	closeFunctions.add({ name: "AbortController", fn: () => abc.abort() });
	const timeoutMs = 10000;
	const timerId = setTimeout(() => abc.abort(), timeoutMs);
	abc.signal.addEventListener("abort", () => clearTimeout(timerId));
	const child = childProcess.spawn(`npx ${command}`, {
		cwd,
		shell: true,
		detached: process.platform !== "win32",
	});
	const kill = () => {
		console.info(`stopping ${child.pid} (${process.platform})`);
		let command = "";
		switch (process.platform) {
			case "win32":
				command = `taskkill /pid ${child.pid} /f /t`;
				break;
			default:
				command = `kill -15 -${child.pid}`;
				break;
		}
		if (command) {
			console.info(`executing: ${command}`);
			childProcess.spawnSync(command, { stdio: "inherit", shell: true });
		}
		console.info(`stopped ${child.pid} (${process.platform})`);
	};
	abc.signal.addEventListener("abort", kill);
	let output = "";
	child.stdout.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr.on("data", (chunk) => {
		output += chunk;
	});
	/** @param {RegExp} pattern */
	const waitForOutput = async (pattern) => {
		while (!pattern.test(output)) {
			await once(child.stdout, "data", { signal: abc.signal });
		}
		return output;
	};
	await waitForOutput(/http:\/\/\S+/);
	const matched = /http:\/\/\S+/.exec(output);
	assert.ok(matched);
	return {
		localUrl: new URL(matched[0]),
		abc,
		child,
		waitForOutput,
		output: () => output,
	};
};

test.before(() => {
	console.info("---- test.before ----");
	childProcess.execSync("npm install --no-save", { cwd, stdio: "inherit" });
});

test.beforeEach(async () => {
	console.info("---- test.beforeEach ----");
});

test.afterEach(async () => {
	console.info("---- test.afterEach ----");
	await onClose();
});

test.after(async () => {
	console.info("---- test.after ----");
	await onClose();
});

let port = 9200;

const networkAddresses = [
	...new Set(
		Object.values(networkInterfaces()).flatMap((entries) =>
			(entries || [])
				.filter((entry) => entry.family === "IPv4" && !entry.internal)
				.map((entry) => entry.address),
		),
	),
];
const networkTest = { skip: networkAddresses.length === 0 };

/** @param {string} [args] @param {string} [host] */
const startNetworkServer = async (args = "src", host = "0.0.0.0") => {
	const server = await start(`sable --host ${host} --port ${port++} ${args}`);
	for (const address of networkAddresses) {
		await server.waitForOutput(
			new RegExp(
				`http://${address.replaceAll(".", "\\.")}:${server.localUrl.port}`,
			),
		);
	}
	const urls = [...server.output().matchAll(/http:\/\/\S+/g)].map(
		([url]) => new URL(url),
	);
	assert.deepEqual(
		urls.map((url) => url.hostname).sort(),
		[...networkAddresses].sort(),
	);
	assert.ok(urls.every((url) => url.search === ""));
	return server;
};

test(
	"approves an address once and permits reads and live reload",
	networkTest,
	async () => {
		const { localUrl, abc, child, waitForOutput, output } =
			await startNetworkServer();
		const page = fetch(new URL("/index.html", localUrl), {
			headers: { "user-agent": "sable-test" },
			signal: abc.signal,
		});
		await waitForOutput(/\[y\/N\] /);
		assert.ok(
			output().includes(`Allow ${localUrl.hostname} (sable-test)? [y/N] `),
		);
		child.stdin.write("y\n");
		const res = await page;
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("set-cookie"), null);
		assert.match(await res.text(), /test-src/);
		const events = await fetch(
			new URL("/middleware-static-livereload.js/connect", localUrl),
			{
				headers: { accept: "text/event-stream" },
				signal: abc.signal,
			},
		);
		assert.equal(events.status, 200);
		assert.equal(events.headers.get("content-type"), "text/event-stream");
		await events.body?.cancel();
		assert.equal((output().match(/Allow /g) || []).length, 1);
	},
);

test("denies an address without asking again", networkTest, async () => {
	const { localUrl, abc, child, waitForOutput, output } =
		await startNetworkServer();
	const page = fetch(localUrl, { signal: abc.signal });
	await waitForOutput(/\[y\/N\] /);
	child.stdin.write("n\n");
	assert.equal((await page).status, 403);
	assert.equal((await fetch(localUrl, { signal: abc.signal })).status, 403);
	assert.equal((output().match(/Allow /g) || []).length, 1);
});

test(
	"closed stdin denies pending and later requests",
	networkTest,
	async () => {
		const { localUrl, abc, child, waitForOutput, output } =
			await startNetworkServer();
		const page = fetch(localUrl, { signal: abc.signal });
		await waitForOutput(/\[y\/N\] /);
		child.stdin.end();
		assert.equal((await page).status, 403);
		assert.equal((await fetch(localUrl, { signal: abc.signal })).status, 403);
		localUrl.hostname = "127.0.0.1";
		assert.equal((await fetch(localUrl, { signal: abc.signal })).status, 200);
		assert.equal((output().match(/Allow /g) || []).length, 1);
	},
);

test("allows an upload after approval", networkTest, async () => {
	const documentRoot = await mkdtemp(join(tmpdir(), "sable-approval-"));
	closeFunctions.add({
		name: "temporary document root",
		fn: () => rm(documentRoot, { recursive: true, force: true, maxRetries: 3 }),
	});
	const { localUrl, abc, child, waitForOutput } = await startNetworkServer(
		`--fileOperations "${documentRoot}"`,
	);
	const upload = fetch(
		new URL("/?_mslAction=upload&name=uploaded.txt", localUrl),
		{
			method: "POST",
			body: "uploaded content",
			signal: abc.signal,
		},
	);
	await waitForOutput(/\[y\/N\] /);
	child.stdin.write("y\n");
	assert.equal((await upload).status, 200);
	assert.equal(
		await readFile(join(documentRoot, "uploaded.txt"), "utf8"),
		"uploaded content",
	);
});

test(
	"IPv6 wildcard prints network IPv4 URLs and allows loopback without approval",
	networkTest,
	async () => {
		const { localUrl, abc, child, output } = await startNetworkServer(
			"src",
			"::",
		);
		child.stdin.end();
		localUrl.hostname = "[::1]";
		assert.equal((await fetch(localUrl, { signal: abc.signal })).status, 200);
		localUrl.hostname = "127.0.0.1";
		assert.equal((await fetch(localUrl, { signal: abc.signal })).status, 200);
		assert.equal((output().match(/Allow /g) || []).length, 0);
	},
);

// Exercise distinct remote addresses deterministically, without relying on
// multiple physical interfaces or file-watcher event timing.
const { code } = await transform(
	await readFile(new URL("../src/security.ts", import.meta.url), "utf8"),
	{ loader: "ts", format: "esm" },
);
const { deviceApprovalGuard } = await import(
	`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
);

test("shares pending answers, serializes prompts, and denies after stdin closes", async (t) => {
	const input = new PassThrough();
	t.mock.getter(process, "stdin", () => input);
	const prompts = [];
	const write = process.stdout.write;
	t.mock.method(process.stdout, "write", function (chunk, ...args) {
		if (`${chunk}`.startsWith("Allow ")) {
			prompts.push(`${chunk}`);
			return true;
		}
		return write.call(this, chunk, ...args);
	});
	const guard = deviceApprovalGuard();
	t.after(() => guard.close());
	/** @param {string} address */
	const request = (address) =>
		new Promise((resolve) => {
			const res = {
				statusCode: 200,
				setHeader() {},
				end() {
					resolve(res.statusCode);
				},
			};
			guard(
				{
					socket: { remoteAddress: address },
					headers: { "user-agent": "test" },
				},
				res,
				() => resolve(200),
			);
		});
	const first = request("192.0.2.1");
	const concurrent = request("192.0.2.1");
	const completed = [];
	void first.then((status) => completed.push(status));
	void concurrent.then((status) => completed.push(status));
	await Promise.resolve();
	assert.deepEqual(completed, []);
	assert.equal(prompts.length, 1);
	assert.equal(await request("192.0.2.2"), 403);
	input.write("y\n");
	assert.deepEqual(await Promise.all([first, concurrent]), [200, 200]);
	assert.equal(await request("192.0.2.1"), 200);
	const retry = request("192.0.2.2");
	assert.equal(prompts.length, 2);
	input.write("\n");
	assert.equal(await retry, 403);
	assert.equal(await request("192.0.2.2"), 403);
	const pending = request("192.0.2.3");
	input.end();
	assert.equal(await pending, 403);
	assert.equal(await request("192.0.2.4"), 403);
	assert.equal(prompts.length, 3);
	for (const address of ["127.0.0.2", "::1", "::ffff:127.0.0.2"]) {
		assert.equal(await request(address), 200);
	}
});

test("unavailable stdin denies remote requests without prompting", async (t) => {
	t.mock.getter(process, "stdin", () => {
		throw new Error("stdin unavailable");
	});
	const guard = deviceApprovalGuard();
	t.after(() => guard.close());
	const status = await new Promise((resolve) => {
		const res = {
			statusCode: 200,
			setHeader() {},
			end() {
				resolve(res.statusCode);
			},
		};
		guard({ socket: { remoteAddress: "192.0.2.1" }, headers: {} }, res, () =>
			resolve(200),
		);
	});
	assert.equal(status, 403);
});

test("GET /src", async (_t) => {
	const command = `sable --verbose --port ${port++}`;
	const { localUrl, abc } = await start(command);
	const res = await fetch(new URL("/src", localUrl), { signal: abc.signal });
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("content-type"), "text/html; charset=UTF-8");
	const html = await res.text();
	assert.ok(html.includes('href="./index.html"'));
});

test("GET /src (documentRoot)", async (_t) => {
	const command = `sable --verbose --port ${port++} src`;
	const { localUrl, abc } = await start(command);
	const res = await fetch(new URL("/", localUrl), { signal: abc.signal });
	assert.equal(res.status, 200);
	const html = await res.text();
	assert.ok(html.includes("test-src"));
});

test("GET /", async (_t) => {
	const command = `sable --verbose --port ${port++}`;
	const { localUrl, abc } = await start(command);
	assert.equal(localUrl.hostname, "127.0.0.1");
	assert.equal(localUrl.search, "");
	const res = await fetch(new URL("/", localUrl), { signal: abc.signal });
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("set-cookie"), null);
});

test("rejects paths that escape documentRoot", async (_t) => {
	const command = `sable --verbose --port ${port++} src`;
	const { localUrl, abc } = await start(command);
	for (const pathname of [
		"/%252e%252e/index.mjs",
		"/%252e%252e/%252e%252e/package.json",
		"/%2fetc/passwd",
	]) {
		const res = await fetch(new URL(pathname, localUrl), {
			signal: abc.signal,
		});
		assert.equal(res.status, 400, pathname);
	}
});

test("rejects cross-origin file operations", async (_t) => {
	const command = `sable --verbose --port ${port++} --allowTextUpload src`;
	const { localUrl, abc } = await start(command);
	const res = await fetch(
		new URL("/?_mslAction=upload&name=blocked.txt", localUrl),
		{
			method: "POST",
			headers: { origin: "https://example.com" },
			body: "blocked",
			signal: abc.signal,
		},
	);
	assert.equal(res.status, 403);
});

test("limits file operation request bodies", async (_t) => {
	const command = `sable --verbose --port ${port++} --allowTextUpload --maxFileOperationBytes 4 src`;
	const { localUrl, abc } = await start(command);
	const res = await fetch(
		new URL("/?_mslAction=upload&name=blocked.txt", localUrl),
		{
			method: "POST",
			body: "12345",
			signal: abc.signal,
		},
	);
	assert.equal(res.status, 413);
});

test("GET /index.mjs", async (_t) => {
	const command = `sable --verbose --port ${port++}`;
	const { localUrl, abc } = await start(command);
	const res = await fetch(
		new URL(`http://localhost:${localUrl.port}/index.mjs`),
		{ signal: abc.signal },
	);
	assert.equal(res.status, 200);
});
