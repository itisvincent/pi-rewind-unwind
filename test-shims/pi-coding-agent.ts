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
): event is { toolCallId: string; toolName: string; input: { path: string } } {
  return Boolean(event && typeof event === "object" && "toolName" in event && (event as { toolName?: string }).toolName === name);
}
