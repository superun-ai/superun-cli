import type { Command } from "commander";
import type { Dispatcher, RequestInit } from "undici";

/**
 * 为一次 Bot 命令创建 HTTP 客户端，逐个 URL 尊重已有的代理和 NO_PROXY。
 * @returns 供 Bot 运行时使用的 fetch，以及命令结束时释放连接的方法。未配置代理时返回 undefined。
 */
function createBotHttpClient() {
  const proxyVariables = ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"];
  if (!proxyVariables.some((name) => process.env[name])) return undefined;

  const dispatchers = new Map<string, Dispatcher>();
  return {
    /**
     * 用匹配的代理或直连访问 OAuth、MCP 和附件端点。
     * @param url 要请求的 URL。
     * @param options Bot 运行时传入的请求选项。
     * @returns 服务器的 HTTP 响应。
     * @throws 代理配置无效或请求失败时抛出异常。
     */
    async fetch(url: string, options?: RequestInit) {
      const [{ getProxyForUrl }, { Agent, ProxyAgent, fetch }] = await Promise.all([
        import("proxy-from-env"),
        import("undici"),
      ]);
      const proxyUrl = getProxyForUrl(url);
      let dispatcher = dispatchers.get(proxyUrl);
      if (!dispatcher) {
        try {
          dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : new Agent();
        } catch {
          // 代理 URL 可能包含用户名和密码，避免把原始异常写进 CLI 输出。
          throw new Error("Invalid HTTP proxy configuration for superun bot");
        }
        dispatchers.set(proxyUrl, dispatcher);
      }
      // fetch 和 dispatcher 使用同一个 Undici 版本，让 Node 20 和新版 Node 走同一条请求路径。
      return fetch(url, { ...options, dispatcher });
    },
    /**
     * 命令结束后释放代理和直连连接，包括运行时未读取的错误响应。
     * @returns 所有连接清理完毕的 Promise。
     */
    async destroy() {
      await Promise.allSettled([...dispatchers.values()].map((dispatcher) => dispatcher.destroy()));
    },
  };
}

/**
 * 将 Bot 参数转给托管 Bot 客户端，向宿主输出一份 JSON 调用结果。
 * @param program 已创建的顶层 CLI。
 * @param getSessionsDir 返回独立 Bot 授权会话目录的回调。
 * @returns Bot 命令组，供顶层 CLI 设置版本选项与参数透传。
 */
export function registerBot(program: Command, getSessionsDir: () => string): Command {
  return program
    .command("bot")
    .description("run a hosted Bot through its dedicated MCP endpoint")
    .argument("[args...]", "Bot command and its flags")
    .allowUnknownOption()
    .addHelpText("after", [
      "",
      "Usage: superun bot <command> --mcp-url <bot-mcp-url> [options]",
      "Commands: login, whoami, tools, ask, read, conversations, stop, connector, takeover, upload, download",
      "Choose one authorization mode: --browser for a reachable local callback (default for login),",
      "or --managed for a remote sandbox or an unreachable local callback.",
      'Example: superun bot ask --mcp-url <bot-mcp-url> --text "Hello"',
    ].join("\n"))
    .action(async (args: string[]) => {
      // 执行 Bot 时才加载授权和附件运行时，隔离项目命令的启动路径。
      const { BotMcpError, isBotSubcommandHelp, runCli } = await import("../../runtime/superun-bot-mcp.mjs");
      const httpClient = createBotHttpClient();
      try {
        const { app, env } = program.opts<{ app?: string; env?: string }>();
        if (app !== undefined || env !== undefined) {
          throw new BotMcpError("invalid_arguments", "--app and --env apply to project commands. Use --mcp-url to target a Bot");
        }
        const output = await runCli(args, { sessionsDir: getSessionsDir(), fetchImpl: httpClient?.fetch });
        console.log(typeof output === "string" && isBotSubcommandHelp(args) ? output : JSON.stringify(output, null, 2));
      } catch (error) {
        if (!(error instanceof BotMcpError)) throw error;
        console.error(JSON.stringify({ error: error.code, message: error.message }));
        process.exitCode = 1;
      } finally {
        await httpClient?.destroy();
      }
    });
}
