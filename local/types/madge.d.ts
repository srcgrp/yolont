// madge ships no types; only the slice local/zones/graph.ts uses.
declare module "madge" {
  interface MadgeResult {
    obj(): Record<string, string[]>;
  }
  export default function madge(path: string | string[], config?: Record<string, unknown>): Promise<MadgeResult>;
}
