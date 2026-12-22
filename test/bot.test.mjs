import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runCli } from "../runtime/superun-bot-mcp.mjs";

const exec = promisify(execFile);
const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const botOrigin = "https://bot.example.test";
const ossOrigin = "https://fixture.oss-cn-hangzhou.aliyuncs.com";
const botPath = "/bot-runtime/mcp/bots/bot_fixture";
const mcpUrl = botOrigin + botPath;
const etag = "0123456789abcdef0123456789abcdef";

test("superun exposes the hosted Bot commands alongside the existing project commands", async () => {
  const { stdout: help } = await exec(process.execPath, [entry, "--help"]);
  assert.match(help, /^Usage: superun /m);
  for (const name of ["bot", "login", "whoami", "db", "mcp", "fn"]) {
    assert.match(help, new RegExp(`^\\s+${name}\\b`, "m"));
  }
  const { stdout: botHelp } = await exec(process.execPath, [entry, "bot", "--help"]);
  assert.match(botHelp, /--mcp-url/);
  assert.match(botHelp, /upload/);
  assert.match(botHelp, /--browser/);
  assert.match(botHelp, /--managed/);
});

/**
 * 在临时目录内运行 CLI，隔离测试所需的更新策略和会话。
 * @param {import("node:test").TestContext} t 当前测试的清理上下文。
 * @param {number} [checkedAt] 更新策略的缓存时间，默认使用当天缓存。
 * @returns {Promise<string>} 临时 CLI 状态目录。
 */
async function createCliHome(t, checkedAt = Date.now()) {
  const home = await mkdtemp(join(tmpdir(), "superun-bot-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "update-policy.json"), JSON.stringify({ checkedAt }));
  return home;
}

test("Bot discovers OAuth through the environment proxy and bypasses it with NO_PROXY", async (t) => {
  const home = await createCliHome(t);
  const connections = [];
  // 只记录连接到达代理还是目标，避免测试访问外部网络或签发 OAuth 凭证。
  const target = createTcpServer((socket) => {
    connections.push("direct");
    socket.destroy();
  });
  const proxy = createServer();
  proxy.on("connect", (request, socket) => {
    connections.push(request.url);
    socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
  });
  for (const server of [target, proxy]) {
    t.after(() => new Promise((resolve) => server.close(resolve)));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }

  const host = `127.0.0.1:${target.address().port}`;
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const env = { ...process.env, SUPERUN_HOME: home };
  for (const name of Object.keys(env)) {
    if (/^(http|https|all|no)_proxy$/i.test(name)) delete env[name];
  }
  const args = [entry, "bot", "whoami", "--managed", "--mcp-url", `https://${host}${botPath}`];
  for (const [variables, expected] of [
    [{ HTTPS_PROXY: proxyUrl }, host],
    [{ https_proxy: proxyUrl, NO_PROXY: host }, "direct"],
    [{}, "direct"],
  ]) {
    connections.length = 0;
    await assert.rejects(exec(process.execPath, args, { env: { ...env, ...variables }, timeout: 5000 }), {
      code: 1,
      stderr: "Error: fetch failed\n",
    });
    assert.deepEqual(connections, [expected]);
  }
});

test("Bot version flags bypass registry checks even if the update policy is outdated", async (t) => {
  const home = await createCliHome(t, 0);
  const preload = join(home, "registry.mjs");
  const marker = join(home, "registry-requested");
  await writeFile(preload, [
    'import { writeFileSync } from "node:fs";',
    'globalThis.fetch = async () => {',
    '  writeFileSync(' + JSON.stringify(marker) + ', "called");',
    '  return Response.json({ latest: "999.0.0", required: "999.0.0" });',
    '};',
  ].join("\n"));
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const env = { ...process.env, SUPERUN_HOME: home, SUPERUN_AUTO_UPGRADE_RESTARTED: "1" };
  for (const flag of ["--version", "-V"]) {
    const { stdout, stderr } = await exec(process.execPath, ["--import", preload, entry, "bot", flag], { env });
    assert.equal(stdout.trim(), version);
    assert.equal(stderr, "");
  }
  await assert.rejects(readFile(marker), { code: "ENOENT" });
});

test("Bot subcommand help exits successfully without contacting the registry or Bot", async (t) => {
  const home = await createCliHome(t, 0);
  const preload = join(home, "offline.mjs");
  const marker = join(home, "unexpected-request");
  await writeFile(preload, `
    import { writeFileSync } from "node:fs";
    globalThis.fetch = async () => {
      writeFileSync(${JSON.stringify(marker)}, "called");
      throw new Error("Help must not make a network request");
    };
  `);
  const env = { ...process.env, SUPERUN_HOME: home, SUPERUN_AUTO_UPGRADE_RESTARTED: "1" };
  const run = (...args) => exec(process.execPath, ["--import", preload, entry, "bot", ...args], { env, timeout: 8000 });
  const commands = {
    login: /--browser/,
    whoami: /--managed/,
    tools: /--mcp-url/,
    ask: /--wait.*0.*25/,
    read: /--after/,
    conversations: /--page/,
    stop: /--conversation-id/,
    connector: /--mode.*get_url.*complete.*cancel/,
    upload: /--file/,
    download: /--out/,
    takeover: /--bot-id/,
  };
  for (const [command, option] of Object.entries(commands)) {
    for (const flag of ["--help", "-h"]) {
      const { stdout, stderr } = await run(command, flag);
      assert.match(stdout, new RegExp(`^Usage: superun bot ${command}\\b`));
      assert.match(stdout, /--mcp-url/);
      assert.match(stdout, option);
      if (command === "ask") {
        assert.match(stdout, /\[--text <text>\]/);
        assert.match(stdout, /Supply text or at least one --file-id/);
        assert.match(stdout, /^  --file-id\s+Bot file ID\. Repeat for multiple attachments\./m);
      }
      if (command === "download") {
        for (const name of ["--conversation-id", "--file-id", "--out"]) {
          assert.match(stdout, new RegExp(`^  ${name}\\s+Required\\.`, "m"));
        }
        assert.doesNotMatch(stdout, /multiple attachments/);
      }
      assert.equal(stderr, "");
    }
  }
  for (const args of [
    ["--", "ask", "--help"],
    ["--", "ask", "-h"],
    ["ask", "--wait", "30", "--help"],
    ["ask", "--browser", "--managed", "-h"],
    ["ask", "--text", "--help", "--mcp-url", "invalid-url", "--managed", "-h"],
    ["ask", "--text", "--", "--help"],
  ]) {
    const { stdout, stderr } = await run(...args);
    assert.match(stdout, /^Usage: superun bot ask\b/);
    assert.equal(stderr, "");
    await assert.rejects(readFile(marker), { code: "ENOENT" }, args.join(" "));
  }
  await assert.rejects(run("unknown", "--help"), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, "");
    assert.deepEqual(JSON.parse(error.stderr), { error: "unknown_command", message: "Unknown command: unknown" });
    return true;
  });
  const { stdout: groupHelp, stderr: groupErrors } = await run("--", "--help");
  assert.match(JSON.parse(groupHelp).commands[0], /^login\b/);
  assert.equal(groupErrors, "");
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  assert.deepEqual((await readdir(home)).sort(), ["offline.mjs", "update-policy.json"]);
});

test("Bot calls reject project flags before touching any session files", async (t) => {
  const home = await createCliHome(t);
  const env = { ...process.env, SUPERUN_HOME: home };
  const call = ["bot", "ask", "--mcp-url", mcpUrl];
  for (const option of [["--app", "missing-project"], ["--env", "unexpected-environment"]]) {
    for (const args of [[...option, ...call], [...call, ...option]]) {
      await assert.rejects(exec(process.execPath, [entry, ...args], { env }), (error) => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, "");
        const result = JSON.parse(error.stderr);
        assert.equal(result.error, "invalid_arguments");
        assert.match(result.message, new RegExp(option[0]));
        return true;
      });
    }
  }
  assert.deepEqual(await readdir(home), ["update-policy.json"]);
});

test("project commands accept global options before and after the command when a project is called bot", async (t) => {
  const home = await createCliHome(t);
  const appDir = join(home, "apps", "bot");
  const sessionDir = join(home, "sessions", "bot", "debug");
  await mkdir(appDir, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await writeFile(join(appDir, "app.json"), JSON.stringify({
    id: "bot", url: "https://production.example.test", anonKey: "production-key", environment: "production",
    debugUrl: "https://debug.example.test", debugAnonKey: "debug-key",
  }));
  const claims = { sub: "project-debug-fixture", role: "authenticated" };
  const token = "head." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".signature";
  await writeFile(join(sessionDir, "session.json"), JSON.stringify({ access_token: token, strategy: "token" }));
  const env = { ...process.env, SUPERUN_HOME: home, APP_CLI_DIR: "" };
  const flags = ["--app", "bot", "-e", "debug"];
  for (const args of [[...flags, "whoami", "--json"], ["whoami", "--json", ...flags]]) {
    const { stdout, stderr } = await exec(process.execPath, [entry, ...args], { env });
    assert.deepEqual(JSON.parse(stdout), { claims, strategy: "token", environment: "debug" });
    assert.equal(stderr, "");
  }
});

test("Bot ask and read reject out-of-range wait values before authorization", async () => {
  const options = { fetchImpl: () => assert.fail("An invalid wait must not make a request") };
  const calls = [
    ["ask", "--text", "hello"],
    ["read", "--conversation-id", "lab-conversation"],
  ];
  for (const call of calls) {
    for (const wait of [-1, 26, 30]) {
      await assert.rejects(runCli([...call, "--mcp-url", mcpUrl, "--wait", String(wait)], options), {
        code: "invalid_arguments",
        message: "--wait must be a number between 0 and 25",
      });
    }
  }
});

test("Bot login rejects browser and managed flags together before authorization", async () => {
  const options = { fetchImpl: () => assert.fail("Conflicting options must not make a request") };
  for (const modes of [["--browser", "--managed"], ["--managed", "--browser"]]) {
    await assert.rejects(runCli(["login", "--mcp-url", mcpUrl, ...modes], options), {
      code: "invalid_arguments", message: "Choose either --browser or --managed for Bot authorization",
    });
  }
});

test("Bot takeover needs a conversation before it contacts the Bot", async () => {
  const options = { fetchImpl: () => assert.fail("A takeover without a conversation must not make a request") };
  await assert.rejects(runCli(["takeover", "--mcp-url", mcpUrl], options), { code: "invalid_arguments" });
});

test("Bot managed login uses the public relay without opening a local browser", async (t) => {
  const sessionsDir = await createCliHome(t);
  const issuer = botOrigin + "/auth";
  const relay = botOrigin + "/functions/v1/superun-oauth/requests";
  const requests = [];
  await assert.rejects(runCli(["login", "--mcp-url", mcpUrl, "--managed"], {
    sessionsDir,
    openUrl: () => assert.fail("Managed authorization must not open a local browser"),
    async fetchImpl(input, options) {
      requests.push(input);
      if (input === botOrigin + "/.well-known/oauth-protected-resource" + botPath) {
        return Response.json({ resource: mcpUrl, authorization_servers: [issuer] });
      }
      if (input === botOrigin + "/.well-known/oauth-authorization-server/auth") {
        return Response.json({ issuer, authorization_endpoint: issuer + "/authorize",
          token_endpoint: issuer + "/token", registration_endpoint: issuer + "/register" });
      }
      assert.equal(input, relay);
      assert.equal(JSON.parse(options.body).resource, mcpUrl);
      return Response.json({}, { status: 404 });
    },
  }), { code: "managed_oauth_unavailable" });
  assert.equal(requests.length, 3);
});

test("separate CLI processes authorize, exchange attachments, and switch Bot accounts", async (t) => {
  // 父命令也可能为未知子命令的 --help 返回 0，检查 Bot 帮助内容才能确认入口可用。
  const { stdout: help } = await exec(process.execPath, [entry, "bot", "--help"]);
  assert.match(help, /--mcp-url/);
  const dir = await mkdtemp(join(tmpdir(), "superun-bot-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests = [];
  const authorization = {};
  const parts = new Map();
  let file = Buffer.alloc(0);
  let registryRequests = 0;
  let refreshRequests = 0;
  let userId = "fixture-user";
  let accessToken;

  const server = createServer(async (request, response) => {
    const send = (result, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(result));
    };
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(request.url, botOrigin);
    const issuer = botOrigin + "/auth";
    try {
      switch (url.pathname) {
        case "/-/package/superun-cli/dist-tags":
          registryRequests += 1;
          return send({ latest: "0.0.1" });
        case "/.well-known/oauth-protected-resource" + botPath:
          return send({ resource: mcpUrl, authorization_servers: [issuer], scopes_supported: ["email"] });
        case "/.well-known/oauth-authorization-server/auth":
          return send({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token", registration_endpoint: issuer + "/register" });
        case "/auth/register":
          authorization.redirect = JSON.parse(body).redirect_uris[0];
          return send({ client_id: "fixture-client" }, 201);
        case "/auth/authorize": {
          assert.equal(url.searchParams.get("resource"), mcpUrl);
          assert.equal(url.searchParams.get("redirect_uri"), authorization.redirect);
          authorization.challenge = url.searchParams.get("code_challenge");
          const callback = new URL(authorization.redirect);
          callback.searchParams.set("state", url.searchParams.get("state"));
          callback.searchParams.set("code", "fixture-code");
          response.writeHead(302, { Location: callback.href });
          return response.end();
        }
        case "/auth/token": {
          const form = new URLSearchParams(body.toString());
          assert.equal(form.get("resource"), mcpUrl);
          if (form.get("grant_type") === "refresh_token") {
            assert.equal(form.get("refresh_token"), "fixture-refresh");
            assert.equal(form.get("client_id"), "fixture-client");
            refreshRequests += 1;
            accessToken = "fixture-renewed";
            return send({ access_token: accessToken, refresh_token: "fixture-rotated", expires_in: 3600 });
          }
          assert.equal(form.get("code"), "fixture-code");
          assert.equal(createHash("sha256").update(form.get("code_verifier")).digest("base64url"), authorization.challenge);
          accessToken = "fixture-session-" + userId;
          return send({ access_token: accessToken, refresh_token: "fixture-refresh", expires_in: 3600 });
        }
        case "/oss/part":
          assert.equal(request.headers.authorization, undefined);
          parts.set(Number(url.searchParams.get("partNumber")), body);
          response.writeHead(200, { ETag: '"' + etag + '"' });
          return response.end();
        case "/oss/complete":
          assert.equal(request.headers.authorization, undefined);
          assert.match(body.toString(), /<PartNumber>1<\/PartNumber>.*<PartNumber>2<\/PartNumber>/);
          assert.equal(parts.size, 2);
          file = Buffer.concat([parts.get(1), parts.get(2)]);
          response.writeHead(200, { "Content-Type": "application/xml" });
          return response.end("<CompleteMultipartUploadResult/>");
        case "/oss/download":
          assert.equal(request.headers.authorization, undefined);
          response.writeHead(200, { "Content-Length": file.length });
          return response.end(file);
        case botPath: {
          assert.equal(request.headers.authorization, `Bearer ${accessToken}`);
          const rpc = JSON.parse(body);
          const { name, arguments: args } = rpc.params;
          requests.push({ name, args });
          const results = {
            bot_whoami: { bot_id: "bot_fixture", user_id: userId },
            bot_ask: { conversation_id: "lab-conversation", text: "fixture reply" },
            bot_messages_read: { conversation_id: "lab-conversation", messages: [{ text: "fixture reply" }] },
            bot_file_upload_prepare: {
              conversation_id: "lab-conversation", upload_token: "fixture-upload", part_size: 16,
              parts: [1, 2].map((part) => ({ part_number: part, url: `${ossOrigin}/oss/part?partNumber=${part}` })),
              complete: { url: ossOrigin + "/oss/complete" },
            },
            bot_file_upload_complete: { conversation_id: "lab-conversation", file_id: "lab-file", size_bytes: file.length },
            bot_file_download_prepare: { filename: "round-trip.txt", size_bytes: file.length, download_url: ossOrigin + "/oss/download" },
            // 小队里有几台云电脑时先返回名单，点名其中一台才签发链接。
            bot_desktop_takeover: args.bot_id
              ? { conversation_id: "lab-conversation", bot_id: args.bot_id, url: botOrigin + "/desktop" }
              : { conversation_id: "lab-conversation", desktops: [{ bot_id: "bot_member", bot_name: "member" }] },
          };
          assert.ok(results[name], "unexpected Bot tool");
          return send({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: results[name] } });
        }
        default:
          return send({ error: "unexpected path" }, 404);
      }
    } catch (error) {
      return send({ error: error.message }, 500);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const fixtureOrigin = "http://127.0.0.1:" + server.address().port;

  // 保留生产 HTTPS 校验，只在子进程的测试传输层把两个合成域名映射到回环服务。
  const preload = join(dir, "fixture-fetch.mjs");
  await writeFile(preload, `
    const fetchNative = globalThis.fetch;
    globalThis.fetch = (input, options) => {
      const url = new URL(input);
      if (!${JSON.stringify([botOrigin, ossOrigin, "https://registry.npmjs.org"])}.includes(url.origin)) throw new Error("Unexpected test origin");
      return fetchNative(${JSON.stringify(fixtureOrigin)} + url.pathname + url.search, options);
    };
  `);
  const cliHome = join(dir, "config");
  const projectDir = join(cliHome, "sessions", "existing-project");
  await mkdir(projectDir, { recursive: true });
  const projectSession = join(projectDir, "session.json");
  const projectState = JSON.stringify({ access_token: "untouched-project-fixture" });
  await writeFile(projectSession, projectState);
  const env = { ...process.env, PATH: dir, SUPERUN_HOME: cliHome };
  const run = (command, ...args) => exec(
    process.execPath, ["--import", preload, entry, "bot", command, "--mcp-url", mcpUrl, ...args], { env, timeout: 8000 },
  );

  const authorize = async (...mode) => {
    const login = run("login", ...mode);
    login.catch(() => {});
    for await (const line of createInterface({ input: login.child.stderr })) {
      if (!line.startsWith(botOrigin)) continue;
      const url = new URL(line);
      const result = await fetch(fixtureOrigin + url.pathname + url.search);
      assert.equal(result.status, 200);
      await result.text();
      break;
    }
    assert.equal(JSON.parse((await login).stdout).authenticated, true);
  };
  await authorize("--browser");
  const call = async (...args) => JSON.parse((await run(...args)).stdout);
  const sessionsDir = join(cliHome, "bot", "sessions");
  const [name] = await readdir(sessionsDir);
  const botSession = join(sessionsDir, name);
  const saved = JSON.parse(await readFile(botSession, "utf8"));
  await writeFile(botSession, JSON.stringify({ ...saved, expires_at: 0 }));
  assert.deepEqual(await call("whoami"), { bot_id: "bot_fixture", user_id: "fixture-user" });
  assert.equal(refreshRequests, 1);
  assert.equal(JSON.parse(await readFile(botSession, "utf8")).refresh_token, "fixture-rotated");

  const input = join(dir, "input.txt");
  await writeFile(input, "bot attachment fixture");
  assert.equal((await call("upload", "--file", input)).file_id, "lab-file");
  // 正文与帮助、版本或项目选项同名时仍原样发送，实际请求仍遵守更新策略。
  const texts = ["--help", "-h", "--version", "--app", "--env"];
  const registryBeforeAsk = registryRequests;
  await writeFile(join(cliHome, "update-policy.json"), JSON.stringify({ checkedAt: 0 }));
  for (const text of texts) {
    const reply = await call("ask", "--text", text, "--file-id", "lab-file", "--conversation-id", "lab-conversation");
    assert.equal(reply.text, "fixture reply");
  }
  assert.equal(registryRequests, registryBeforeAsk + 1);
  assert.equal((await call("read", "--conversation-id", "lab-conversation")).messages[0].text, "fixture reply");
  const choice = await call("takeover", "--conversation-id", "lab-conversation");
  const [desktop] = choice.desktops;
  const link = await call("takeover", "--conversation-id", "lab-conversation", "--bot-id", desktop.bot_id);
  assert.equal(link.url, botOrigin + "/desktop");
  assert.deepEqual(requests.filter(({ name }) => name === "bot_desktop_takeover").map(({ args }) => args), [
    { conversation_id: "lab-conversation" },
    { conversation_id: "lab-conversation", bot_id: "bot_member" },
  ]);
  const output = join(dir, "download.txt");
  await call("download", "--conversation-id", "lab-conversation", "--file-id", "lab-file", "--out", output);
  assert.equal(await readFile(output, "utf8"), await readFile(input, "utf8"));
  const askArgs = requests.filter(({ name }) => name === "bot_ask").map(({ args }) => args);
  assert.deepEqual(askArgs.map(({ text }) => text), texts);
  for (const args of askArgs) assert.deepEqual(args.file_ids, ["lab-file"]);
  // 用另一个账号重新授权后，后续进程应使用新的 Bot 会话。
  userId = "fixture-other-user";
  await authorize();
  assert.deepEqual(await call("whoami"), { bot_id: "bot_fixture", user_id: "fixture-other-user" });
  assert.equal(await readFile(projectSession, "utf8"), projectState);

  for (const wait of [0, 25]) {
    assert.equal((await call("ask", "--text", "wait boundary", "--wait", String(wait))).text, "fixture reply");
    assert.deepEqual(requests.at(-1), {
      name: "bot_ask", args: { text: "wait boundary", wait_seconds: wait },
    });
    const result = await call("read", "--conversation-id", "lab-conversation", "--wait", String(wait));
    assert.equal(result.messages[0].text, "fixture reply");
    assert.deepEqual(requests.at(-1), {
      name: "bot_messages_read", args: { conversation_id: "lab-conversation", wait_seconds: wait },
    });
  }
  const requestCount = requests.length;
  for (const wait of [-1, 26, 30]) {
    await assert.rejects(run("ask", "--text", "invalid wait", "--wait", String(wait)), (error) => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, "");
      assert.deepEqual(JSON.parse(error.stderr), {
        error: "invalid_arguments", message: "--wait must be a number between 0 and 25",
      });
      return true;
    });
  }
  assert.equal(requests.length, requestCount);
});
