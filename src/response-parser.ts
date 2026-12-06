export class ResponseFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ResponseFormatError"
  }
}

type JsonValue = string | number | boolean | null | JsonValue[] | Map<string, JsonValue>

const EXPECTED_FIELDS: Record<string, readonly string[]> = {
  round1: ["turn"],
  round2: ["turn", "consensus_reached", "recommend_stopping"],
}

function extractJsonObject(raw: string): string {
  const start = raw.indexOf("{")
  const end = raw.lastIndexOf("}")
  if (start < 0 || end < start) {
    throw new ResponseFormatError("Response does not contain a JSON object")
  }
  return raw.slice(start, end + 1)
}

function escapeControlCharacters(candidate: string): string {
  const repaired: string[] = []
  let inString = false
  let escaped = false
  for (const character of candidate) {
    if (escaped) {
      repaired.push(character)
      escaped = false
      continue
    }
    if (character === "\\") {
      repaired.push(character)
      if (inString) escaped = true
      continue
    }
    if (character === '"') {
      repaired.push(character)
      inString = !inString
      continue
    }
    if (inString && character.codePointAt(0)! <= 0x1f) {
      const escapedControls: Record<string, string> = {
        "\b": "\\b",
        "\f": "\\f",
        "\n": "\\n",
        "\r": "\\r",
        "\t": "\\t",
      }
      repaired.push(escapedControls[character] ?? `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`)
      continue
    }
    repaired.push(character)
  }
  return repaired.join("")
}

function jsonError(candidate: string, position: number, message: string): ResponseFormatError {
  const prefix = candidate.slice(0, position)
  const line = 1 + (prefix.match(/\n/gu)?.length ?? 0)
  const lastLineBreak = prefix.lastIndexOf("\n")
  const column = [...prefix.slice(lastLineBreak + 1)].length + 1
  return new ResponseFormatError(`Malformed JSON at line ${line}, column ${column}: ${message}`)
}

class JsonParser {
  private index = 0
  private readonly source: string

  constructor(source: string) {
    this.source = source
  }

  parse(): JsonValue {
    this.skipWhitespace()
    const value = this.parseValue()
    this.skipWhitespace()
    if (this.index < this.source.length) this.fail("Extra data")
    return value
  }

  private fail(message: string, position = this.index): never {
    throw jsonError(this.source, position, message)
  }

  private skipWhitespace(): void {
    while (this.index < this.source.length && /[ \t\n\r]/u.test(this.source[this.index])) this.index++
  }

  private parseValue(): JsonValue {
    const character = this.source[this.index]
    if (character === "{") return this.parseObject()
    if (character === "[") return this.parseArray()
    if (character === '"') return this.parseString()
    if (character === "t") return this.parseConstant("true", true)
    if (character === "f") return this.parseConstant("false", false)
    if (character === "n") return this.parseConstant("null", null)
    if (character === "N") return this.parseConstant("NaN", Number.NaN)
    if (character === "I") return this.parseConstant("Infinity", Number.POSITIVE_INFINITY)
    if (character === "-" && this.source.startsWith("-Infinity", this.index)) {
      this.index += "-Infinity".length
      return Number.NEGATIVE_INFINITY
    }
    if (character === "-" || (character !== undefined && /[0-9]/u.test(character))) {
      return this.parseNumber()
    }
    this.fail("Expecting value")
  }

  private parseConstant(spelling: string, value: JsonValue): JsonValue {
    if (!this.source.startsWith(spelling, this.index)) this.fail("Expecting value")
    this.index += spelling.length
    return value
  }

  private parseObject(): Map<string, JsonValue> {
    this.index++
    this.skipWhitespace()
    const value = new Map<string, JsonValue>()
    if (this.source[this.index] === "}") {
      this.index++
      return value
    }
    while (true) {
      if (this.source[this.index] !== '"') this.fail("Expecting property name enclosed in double quotes")
      const key = this.parseString()
      if (value.has(key)) throw new ResponseFormatError(`Duplicate JSON object key: ${key}`)
      this.skipWhitespace()
      if (this.source[this.index] !== ":") this.fail("Expecting ':' delimiter")
      this.index++
      this.skipWhitespace()
      value.set(key, this.parseValue())
      this.skipWhitespace()
      if (this.source[this.index] === "}") {
        this.index++
        return value
      }
      if (this.source[this.index] !== ",") this.fail("Expecting ',' delimiter")
      this.index++
      this.skipWhitespace()
    }
  }

  private parseArray(): JsonValue[] {
    this.index++
    this.skipWhitespace()
    const value: JsonValue[] = []
    if (this.source[this.index] === "]") {
      this.index++
      return value
    }
    while (true) {
      value.push(this.parseValue())
      this.skipWhitespace()
      if (this.source[this.index] === "]") {
        this.index++
        return value
      }
      if (this.source[this.index] !== ",") this.fail("Expecting ',' delimiter")
      this.index++
      this.skipWhitespace()
    }
  }

  private parseString(): string {
    const start = this.index
    this.index++
    while (this.index < this.source.length) {
      const character = this.source[this.index]
      if (character === '"') {
        this.index++
        return JSON.parse(this.source.slice(start, this.index)) as string
      }
      if (character === "\\") {
        const escapePosition = this.index
        this.index++
        const escaped = this.source[this.index]
        if (escaped === undefined) this.fail(`Unterminated string starting at`, start)
        if ('"\\/bfnrt'.includes(escaped)) {
          this.index++
          continue
        }
        if (escaped === "u") {
          const digits = this.source.slice(this.index + 1, this.index + 5)
          if (digits.length !== 4 || !/^[0-9a-fA-F]{4}$/u.test(digits)) {
            this.fail("Invalid \\uXXXX escape", escapePosition)
          }
          this.index += 5
          continue
        }
        this.fail("Invalid \\escape", escapePosition)
      }
      this.index++
    }
    this.fail("Unterminated string starting at", start)
  }

  private parseNumber(): number {
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/u.exec(this.source.slice(this.index))
    if (match === null) this.fail("Expecting value")
    this.index += match[0].length
    return Number(match[0])
  }
}

function pythonString(value: string): string {
  let output = '"'
  for (const character of value) {
    const point = character.codePointAt(0)!
    if (character === '"') output += '\\"'
    else if (character === "\\") output += "\\\\"
    else if (character === "\b") output += "\\b"
    else if (character === "\f") output += "\\f"
    else if (character === "\n") output += "\\n"
    else if (character === "\r") output += "\\r"
    else if (character === "\t") output += "\\t"
    else if (point <= 0x1f || point > 0x7e) {
      if (point <= 0xffff) output += `\\u${point.toString(16).padStart(4, "0")}`
      else {
        const adjusted = point - 0x10000
        const high = 0xd800 + (adjusted >> 10)
        const low = 0xdc00 + (adjusted & 0x3ff)
        output += `\\u${high.toString(16)}\\u${low.toString(16)}`
      }
    } else output += character
  }
  return `${output}"`
}

function canonicalJson(value: JsonValue): string {
  if (value === null) return "null"
  if (typeof value === "string") return pythonString(value)
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN"
    if (value === Number.POSITIVE_INFINITY) return "Infinity"
    if (value === Number.NEGATIVE_INFINITY) return "-Infinity"
    return String(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(", ")}]`
  return `{${[...value].map(([key, item]) => `${pythonString(key)}: ${canonicalJson(item)}`).join(", ")}}`
}

function compareCodePoints(left: string, right: string): number {
  const leftPoints = [...left].map((character) => character.codePointAt(0)!)
  const rightPoints = [...right].map((character) => character.codePointAt(0)!)
  for (let index = 0; index < Math.min(leftPoints.length, rightPoints.length); index++) {
    if (leftPoints[index] !== rightPoints[index]) return leftPoints[index] - rightPoints[index]
  }
  return leftPoints.length - rightPoints.length
}

function validateFields(response: Map<string, JsonValue>, schema: string): void {
  const expected = EXPECTED_FIELDS[schema]
  const missing = expected.filter((field) => !response.has(field)).sort(compareCodePoints)
  const unexpected = [...response.keys()].filter((field) => !expected.includes(field)).sort(compareCodePoints)
  const errors: string[] = []
  if (missing.length) errors.push(`missing required field(s): ${missing.join(", ")}`)
  if (unexpected.length) errors.push(`unexpected field(s): ${unexpected.join(", ")}`)
  if (errors.length) throw new ResponseFormatError(errors.join("; "))
}

export function formatResponse(raw: string, schema: string): string {
  if (!Object.hasOwn(EXPECTED_FIELDS, schema)) throw new ResponseFormatError("schema must be round1 or round2")
  if (typeof raw !== "string") throw new ResponseFormatError("raw response must be a string")
  const candidate = escapeControlCharacters(extractJsonObject(raw))
  const parsed = new JsonParser(candidate).parse()
  if (!(parsed instanceof Map)) throw new ResponseFormatError("Response JSON must be an object")
  validateFields(parsed, schema)
  const turn = parsed.get("turn")
  if (typeof turn !== "string" || !turn.trim()) {
    throw new ResponseFormatError("turn must be a non-empty string")
  }
  if (schema === "round2") {
    for (const field of ["consensus_reached", "recommend_stopping"]) {
      if (typeof parsed.get(field) !== "boolean") {
        throw new ResponseFormatError(`${field} must be a boolean`)
      }
    }
  }
  return canonicalJson(parsed)
}
