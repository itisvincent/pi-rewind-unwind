declare module "@earendil-works/pi-coding-agent" {
  export type ExtensionSessionManager = {
    getSessionId(): string;
    getLeafId(): string | null;
    getBranch?: () => Array<{
      id?: string;
      parentId?: string | null;
      type?: string;
      customType?: string;
      timestamp?: string | number;
      message?: { role?: string; timestamp?: number };
    }>;
    getEntries(): Array<{
      id?: string;
      parentId?: string | null;
      type?: string;
      customType?: string;
      timestamp?: string | number;
      message?: { role?: string; timestamp?: number };
    }>;
  };

  export type ExtensionContext = {
    cwd: string;
    sessionManager: ExtensionSessionManager;
    ui: {
      notify(message: string, type?: "info" | "warning" | "error"): void;
      confirm(title: string, message: string): Promise<boolean>;
      setWidget?: (key: string, content: string[] | undefined) => void;
      onTerminalInput?: (handler: (data: string) => { consume?: boolean; data?: string } | undefined) => () => void;
    };
  };

  export type ExtensionCommandContext = ExtensionContext & {
    hasUI: boolean;
    waitForIdle(): Promise<void>;
  };

  export type ExtensionAPI = {
    on(event: "tool_result", handler: (event: { toolCallId: string; isError?: boolean }, ctx: ExtensionContext) => unknown): void;
    on(event: string, handler: (event: Record<string, unknown>, ctx: ExtensionContext) => unknown): void;
    appendEntry(customType: string, data?: unknown): void;
    registerCommand(name: string, command: {
      description: string;
      handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
    }): void;
    registerTool(tool: {
      name: string;
      label: string;
      description: string;
      parameters: unknown;
      execute(
        toolCallId: string,
        params: { count?: number },
        signal: unknown,
        onUpdate: unknown,
        ctx: ExtensionCommandContext,
      ): Promise<unknown> | unknown;
    }): void;
  };

  export function isToolCallEventType(
    name: "write" | "edit",
    event: unknown,
  ): event is { toolCallId: string; toolName: string; input: { path: string } };
}

declare module "@firstpick/pi-utils" {
  export function getAgentDir(): string;
  export function resolvePathFromAgentDir(inputPath: string): string;
  export function normalizeTimestampMs(timestamp: number): number;
}

declare module "@earendil-works/pi-tui" {
  export function matchesKey(data: string, key: string): boolean;
}

declare module "typebox" {
  export const Type: {
    Object(properties: Record<string, unknown>): unknown;
    Optional(schema: unknown): unknown;
    Number(options?: Record<string, unknown>): unknown;
    String(options?: Record<string, unknown>): unknown;
  };
}
