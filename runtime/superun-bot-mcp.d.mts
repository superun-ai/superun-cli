import type { RequestInit, Response } from "undici";

export declare class BotMcpError extends Error {
  constructor(code: string, message: string, details?: unknown);
  readonly code: string;
}

export declare function runCli(argv: string[], options: {
  sessionsDir: string;
  fetchImpl?: (url: string, options?: RequestInit) => Promise<Response>;
}): Promise<unknown>;

export declare function isBotSubcommandHelp(argv: string[]): boolean;
