import * as path from "node:path";

export function getAgentDir(): string {
  return process.env.PI_AGENT_DIR?.trim() || process.cwd();
}

export function resolvePathFromAgentDir(inputPath: string): string {
  return path.isAbsolute(inputPath) ? path.normalize(inputPath) : path.resolve(getAgentDir(), inputPath);
}

export function normalizeTimestampMs(timestamp: number): number {
  return timestamp < 1e12 ? timestamp * 1000 : timestamp;
}
