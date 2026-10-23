export type WaitStage = "replying";

export type Entry =
  | { id: number; kind: "user"; text: string; image?: string }
  | { id: number; kind: "assistant"; text: string; reasoning?: string; pending?: WaitStage }
  | { id: number; kind: "notice"; text: string };
