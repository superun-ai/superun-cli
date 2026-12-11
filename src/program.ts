import { Command } from "commander";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadApp, resolveRef, setActiveOverride, setEnvironmentOverride } from "./config/app.js";
import { registerApp } from "./commands/app-config.js";
import { registerBot } from "./commands/bot.js";
import { registerCompletion } from "./commands/completion.js";
import { registerDb } from "./commands/db.js";
import { buildFnCommands } from "./commands/fn.js";
import { registerLogin } from "./commands/login.js";
import { registerMcp } from "./commands/mcp.js";
import {
  AUTO_UPGRADE_RESTARTED_ENV,
  registerUpgrade,
  rerunCurrentCommand,
  runUpgrade,
} from "./commands/upgrade.js";
import { registerWhoami } from "./commands/whoami.js";
import { ensureManifest } from "./discovery/functions-manifest.js";
import { configRoot } from "./paths.js";
import { checkUpdatePolicy } from "./update-check.js";

const PACKAGE = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  name: string;
  version: string;
};

/** 从 argv 里取 `-a/--app <ref>`(命令树需在 parse 前据此定位 app)。 */
function peekAppRef(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-a" || a === "--app") return argv[i + 1];
    if (a.startsWith("--app=")) return a.slice("--app=".length);
  }
  return undefined;
}

/** 从 argv 里取 `-e/--env <environment>`。 */
function peekEnvironment(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-e" || a === "--env") return argv[i + 1];
    if (a.startsWith("--env=")) return a.slice("--env=".length);
  }
  return undefined;
}

/**
 * 定位顶层命令及真正的全局帮助或版本选项，保留子命令参数原有含义。
 * @param argv 用户输入的命令行参数。
 * @returns 顶层命令的索引，以及用户是否请求了全局帮助或版本。
 */
function topLevelInvocation(argv: string[]): { index: number; helpOrVersion: boolean } {
  let helpOrVersion = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-a" || a === "--app" || a === "-e" || a === "--env") {
      i++;
      continue;
    }
    if (a.startsWith("--app=") || a.startsWith("--env=")) continue;
    if (a === "--") return { index: i + 1, helpOrVersion };
    if (a.startsWith("-")) {
      if (a === "--help" || a === "-h" || a === "--version" || a === "-V") helpOrVersion = true;
      continue;
    }
    return { index: i, helpOrVersion };
  }
  return { index: argv.length, helpOrVersion };
}

/**
 * 本地帮助和版本查询跳过更新检查，Bot 工具调用仍遵循 CLI 的更新策略。
 * @param argv 用户输入的命令行参数。
 * @param invocation 顶层命令位置和全局帮助或版本状态。
 * @returns 是否跳过在线版本检查的 Promise。
 */
async function shouldSkipUpdateCheck(argv: string[], invocation: ReturnType<typeof topLevelInvocation>): Promise<boolean> {
  const command = argv[invocation.index];
  if (command === "bot") {
    const botArgsStart = invocation.index + 1;
    // Commander 会剥离紧跟 bot 的选项终止符，再把子命令参数交给 Bot。
    const botArgs = argv.slice(argv[botArgsStart] === "--" ? botArgsStart + 1 : botArgsStart);
    const botCommand = botArgs[0];
    if (invocation.helpOrVersion || !botCommand || ["help", "--help", "-h", "--version", "-V"].includes(botCommand)) {
      return true;
    }
    if (!botArgs.includes("--help") && !botArgs.includes("-h")) return false;
    // Bot 的帮助检测会跳过正文、路径等值参数。
    const { isBotSubcommandHelp } = await import("../runtime/superun-bot-mcp.mjs");
    return isBotSubcommandHelp(botArgs);
  }
  if (argv.some((arg) => arg === "--help" || arg === "-h" || arg === "--version" || arg === "-V")) {
    return true;
  }
  return !command || ["upgrade", "help", "completion", "__complete"].includes(command);
}

async function ensureCliVersion(argv: string[], invocation: ReturnType<typeof topLevelInvocation>): Promise<void> {
  if (await shouldSkipUpdateCheck(argv, invocation)) return;

  const requiredVersion = await checkUpdatePolicy(PACKAGE.name, PACKAGE.version);
  if (!requiredVersion) return;

  if (process.env[AUTO_UPGRADE_RESTARTED_ENV] === "1") {
    throw new Error(
      `The installed version is still below required v${requiredVersion} after auto-upgrade. `
      + `Run npm install -g ${PACKAGE.name}@latest manually`,
    );
  }

  console.error(
    `superun CLI v${PACKAGE.version} is below required v${requiredVersion}; `
    + "upgrading automatically before continuing the original command",
  );
  const result = await runUpgrade(PACKAGE.name, PACKAGE.version, {
    minimumVersion: requiredVersion,
    automatic: true,
  });
  await rerunCurrentCommand(result.cliEntryPath);
}

/**
 * 根据实际 CLI 参数初始化对应的命令树和更新策略。
 * @returns 注册完成、等待解析参数的 Commander 根命令。
 * @throws 自动升级未能满足最低版本时抛出错误。
 */
export async function createProgram(): Promise<Command> {
  const argv = process.argv.slice(2);
  const invocation = topLevelInvocation(argv);
  const command = argv[invocation.index];
  const isBot = command === "bot";
  await ensureCliVersion(argv, invocation);

  const program = new Command().enablePositionalOptions(isBot);
  program
    .name("superun")
    .description("A universal, configuration-driven CLI for any Supabase-compatible backend; run db and fn as the current user")
    .version(PACKAGE.version)
    .option("-a, --app <ref>", "target a registered app (name or id) for this command, overriding the active project")
    .option("-e, --env <environment>", "target production or debug for this command, overriding the project's default");

  program.hook("preAction", () => {
    if (isBot) return;
    const ref = program.opts().app as string | undefined;
    if (ref) setActiveOverride(resolveRef(ref) ?? ref);
    const environment = program.opts().env as string | undefined;
    if (environment) setEnvironmentOverride(environment);
  });

  registerApp(program); // 顶层 init + app 组(list/use/remove/show/set/where/refresh)
  registerLogin(program);
  registerWhoami(program);
  registerDb(program);
  registerMcp(program);
  registerUpgrade(program, PACKAGE.name, PACKAGE.version);
  registerCompletion(program); // 隐藏:completion / __complete

  // fn 命令树按缓存的 manifest 动态生成(tag → 函数 → 调用)
  const fnCmd = program.command("fn").description("Edge Functions, grouped by tag: superun fn <tag> <function>");
  if (command === "fn") {
    try {
      const ref = peekAppRef(argv);
      if (ref) setActiveOverride(resolveRef(ref) ?? ref);
      const environment = peekEnvironment(argv);
      if (environment) setEnvironmentOverride(environment);
      const app = loadApp();
      await ensureManifest(app); // 无缓存则懒拉一次
      buildFnCommands(fnCmd, app);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      fnCmd
        .allowUnknownOption(true)
        .argument("[args...]")
        .action(() => {
          console.error("Error:", msg);
          process.exit(1);
        });
    }
  }

  // 只有 Bot 调用需要原样透传参数，项目命令可以继续把全局选项放在子命令后。
  registerBot(program, () => join(configRoot(), "bot", "sessions"))
    .version(PACKAGE.version)
    .passThroughOptions(isBot);

  return program;
}
