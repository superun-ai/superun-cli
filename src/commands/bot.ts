import type { Command } from "commander";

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
      try {
        const { app, env } = program.opts<{ app?: string; env?: string }>();
        if (app !== undefined || env !== undefined) {
          throw new BotMcpError("invalid_arguments", "--app and --env apply to project commands. Use --mcp-url to target a Bot");
        }
        const output = await runCli(args, { sessionsDir: getSessionsDir() });
        console.log(typeof output === "string" && isBotSubcommandHelp(args) ? output : JSON.stringify(output, null, 2));
      } catch (error) {
        if (!(error instanceof BotMcpError)) throw error;
        console.error(JSON.stringify({ error: error.code, message: error.message }));
        process.exitCode = 1;
      }
    });
}
