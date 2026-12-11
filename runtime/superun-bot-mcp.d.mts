export declare class BotMcpError extends Error {
  constructor(code: string, message: string, details?: unknown);
  readonly code: string;
}

export declare function runCli(argv: string[], options: { sessionsDir: string }): Promise<unknown>;

export declare function isBotSubcommandHelp(argv: string[]): boolean;
