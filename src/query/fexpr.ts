/**
 * Tokenizer/parser PocketBase filters go through (fexpr v0.6.0 semantics). Kept close to
 * the reference behaviour (including its quirks: no precedence beyond SQL's, groups re-parsed from their raw text) so the
 * same strings are accepted and rejected.
 */

export type TokenType =
  | "unexpected"
  | "eof"
  | "whitespace"
  | "join"
  | "sign"
  | "identifier"
  | "function"
  | "number"
  | "text"
  | "group"
  | "comment";

export interface Token {
  type: TokenType;
  literal: string;
  /** Function arguments. */
  args?: Token[];
}

const SIGNS = [
  ...["=", "!=", "~", "!~", "<", "<=", ">", ">="] as const,
  ...["?=", "?!=", "?~", "?!~", "?<", "?<=", "?>", "?>="] as const,
];
export type SignOp = typeof SIGNS[number];
export type JoinOp = "&&" | "||";

export interface Expr {
  left: Token;
  op: SignOp;
  right: Token;
}
export interface ExprGroup {
  join: JoinOp;
  item: Expr | ExprGroup[];
}

export class FexprError extends Error {}

const SPACE = /[ \t\n]+/y;
const COMMENT = /\/(?:\/([^\n]*)\n?)?/y;
const IDENTIFIER = /[a-zA-Z@_#][\w.:]*/y;
const NUMBER = /(?=[-\d])-?\d*(?:\.\d*)?/y;
/** Quoted text with backslash escapes; group 3 is missing when it is never closed. */
const TEXT = /(['"])((?:\\.|(?!\1)[^\\])*)(\1)?/ysu;
const SIGN = /[=?!><~]+/y;
const JOIN = /[&|]+/y;

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"' };
const unescape = (s: string) => s.replace(/\\(.)/gsu, (raw, c) => ESCAPES[c] ?? raw);

const invalid = (what: string, s: string) => new FexprError(`invalid ${what} ${JSON.stringify(s)}`);

export class Scanner {
  private pos = 0;

  constructor(private readonly text: string, private readonly maxFuncDepth = 3) {}

  scan(): Token {
    const char = this.char();
    if (!char) return { type: "eof", literal: "" };
    if (char === "(") return this.group();
    const space = this.eat(SPACE)?.[0];
    if (space) return { type: "whitespace", literal: space };
    const token = this.operand(this.maxFuncDepth) ?? this.comment();
    if (token) return token;
    const sign = this.eat(SIGN)?.[0];
    if (sign) {
      if (!(SIGNS as string[]).includes(sign)) throw invalid("sign operator", sign);
      return { type: "sign", literal: sign };
    }
    const join = this.eat(JOIN)?.[0];
    if (!join) throw new FexprError(`unexpected character ${JSON.stringify(char)}`);
    if (join !== "&&" && join !== "||") throw invalid("join operator", join);
    return { type: "join", literal: join };
  }

  /** The character here, without consuming it; "" at the end. */
  private char(): string {
    return this.pos < this.text.length ? String.fromCodePoint(this.text.codePointAt(this.pos)!) : "";
  }

  /** Consumes what re (sticky) matches here. */
  private eat(re: RegExp): RegExpExecArray | null {
    re.lastIndex = this.pos;
    const m = re.exec(this.text);
    if (m) this.pos = re.lastIndex;
    return m;
  }

  private comment(): Token | undefined {
    const m = this.eat(COMMENT);
    if (!m) return undefined;
    if (m[1] === undefined) throw new FexprError("invalid comment");
    return { type: "comment", literal: m[1].trim() };
  }

  /** What stands on a side of an expression or as a function argument. */
  private operand(funcDepth: number): Token | undefined {
    const name = this.eat(IDENTIFIER)?.[0];
    if (name) {
      const call = this.char() === "(";
      if (call && funcDepth <= 0) {
        throw new FexprError(`max nested function arguments reached (max: ${this.maxFuncDepth})`);
      }
      if (/[.:]$|^[@_#]$/.test(name)) throw invalid(call ? "function name" : "identifier", name);
      return call ? this.call(name, funcDepth) : { type: "identifier", literal: name };
    }
    const number = this.eat(NUMBER)?.[0];
    if (number) {
      if (number === "-" || number.endsWith(".")) throw invalid("number", number);
      return { type: "number", literal: number };
    }
    const text = this.eat(TEXT);
    if (!text) return undefined;
    if (!text[3]) throw invalid("quoted text", unescape(text[2]));
    return { type: "text", literal: unescape(text[2]) };
  }

  /** Kept as raw text: parse reads it again as an expression of its own. */
  private group(): Token {
    const start = ++this.pos;
    let open = 1;
    while (this.pos < this.text.length) {
      const text = this.eat(TEXT);
      if (text && !text[3]) throw invalid("quoted text", this.text.slice(text.index));
      if (text) continue;
      const char = this.text[this.pos++];
      if (char === "(") open++;
      else if (char === ")" && --open === 0) {
        return { type: "group", literal: this.text.slice(start, this.pos - 1) };
      }
    }
    throw new FexprError(`invalid formatted group - missing ${open} closing bracket(s)`);
  }

  private call(name: string, funcDepth: number): Token {
    this.pos++;
    const args: Token[] = [];
    let expectComma = false;
    for (let char = this.char(); char; char = this.char()) {
      if (this.eat(SPACE) || this.comment()) continue;
      if (char === ")") {
        this.pos++;
        return { type: "function", literal: name, args };
      }
      const comma = char === ",";
      if (expectComma && !comma) throw new FexprError(`expected comma after the last argument in ${name}`);
      if (!expectComma && comma) throw new FexprError(`unexpected comma in function ${name}`);
      expectComma = !comma;
      if (comma) {
        this.pos++;
        continue;
      }
      const arg = this.operand(funcDepth - 1);
      if (!arg) throw new FexprError(`unsupported argument character ${JSON.stringify(char)} in function ${name}`);
      args.push(arg);
    }
    throw new FexprError(`invalid or incomplete function ${JSON.stringify(name)} (expected ')')`);
  }
}

const OPERAND = new Set<TokenType>(["identifier", "text", "number", "function"]);

/** fexpr.Parse: a flat list of AND/OR joined expressions and groups; "" (or only comments) is an error. */
export function parse(text: string): ExprGroup[] {
  const result: ExprGroup[] = [];
  const scanner = new Scanner(text);
  let step: "before" | "sign" | "after" | "join" = "before";
  let join: JoinOp = "&&";
  let left: Token | undefined;
  let op: SignOp | undefined;
  for (;;) {
    const t = scanner.scan();
    if (t.type === "eof") break;
    if (t.type === "whitespace" || t.type === "comment") continue;
    if (t.type === "group") {
      const sub = parse(t.literal);
      if (sub.length > 0) result.push({ join, item: sub });
      step = "join";
      continue;
    }
    switch (step) {
      case "before":
        if (!OPERAND.has(t.type)) throw new FexprError(`expected left operand, got ${JSON.stringify(t.literal)}`);
        left = t;
        op = undefined;
        step = "sign";
        break;
      case "sign":
        if (t.type !== "sign") throw new FexprError(`expected a sign operator, got ${JSON.stringify(t.literal)}`);
        op = t.literal as SignOp;
        step = "after";
        break;
      case "after":
        if (!OPERAND.has(t.type)) throw new FexprError(`expected right operand, got ${JSON.stringify(t.literal)}`);
        result.push({ join, item: { left: left!, op: op!, right: t } });
        step = "join";
        break;
      case "join":
        if (t.type !== "join") throw new FexprError(`expected && or ||, got ${JSON.stringify(t.literal)}`);
        join = t.literal as JoinOp;
        step = "before";
    }
  }
  if (step !== "join") {
    throw new FexprError(result.length === 0 && !left ? "empty filter expression" : "invalid or incomplete filter");
  }
  return result;
}
