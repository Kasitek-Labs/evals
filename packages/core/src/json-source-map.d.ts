declare module "json-source-map" {
  export interface Position {
    line: number;
    column: number;
    pos: number;
  }
  export interface Pointer {
    key?: Position;
    value: Position;
    valueEnd: Position;
  }
  export function parse(text: string): {
    data: unknown;
    pointers: Record<string, Pointer>;
  };
}
