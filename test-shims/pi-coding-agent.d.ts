declare module "@earendil-works/pi-coding-agent" {
  export type ExtensionSessionManager = {
    getSessionId(): string;
    getLeafId(): string | null;
    getBranch?: () => Array<{ id?: string; parentId?: string | null; type?: string; customType?: string; timestamp?: string | number; message?: { role?: string; timestamp?: number } }>;
    getEntries(): Array<{ id?: string; parentId?: string | null; type?: string; customType?: string; timestamp?: string | number; message?: { role?: string; timestamp?: number } }>;
  };

  export type ExtensionContext = {
    cwd: string;
    sessionManager: ExtensionSessionManager;
    ui: {
      notify(message: string, type?: "info" | "warning" | "error"): void;
      confirm(title: string, message: string): Promise<boolean>;
    };
  };

  export type ExtensionAPI = {
    on(event: string, handler: (event: Record<string, unknown>, ctx: ExtensionContext) => unknown): void;
    appendEntry(customType: string, data?: unknown): void;
    registerCommand(name: string, command: unknown): void;
    registerTool(tool: unknown): void;
  };

  export function isToolCallEventType(
    name: "write" | "edit",
    event: unknown,
  ): event is { toolCallId: string; toolName: string; input: { path: string } };
}
