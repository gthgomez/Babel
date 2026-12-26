/**
 * Parse a command-line string into argv without invoking a shell.
 * Shell operators remain the responsibility of the sandbox validator.
 */

export class CommandArgvParseError extends Error {
  readonly code = 'COMMAND_ARGV_PARSE_ERROR' as const

  constructor(message: string) {
    super(message)
    this.name = 'CommandArgvParseError'
  }
}

/** Bind a whole imperative to exact argv; no suffix is silently dropped. */
export function parseForegroundCommandClause(clause: string, grammar: 'quoted' | 'argv' = 'argv'): string[] | null {
  const quoted = /^(?:please\s+)?(?:run|execute)\s+`([^`]+)`$/i.exec(clause)?.[1]
  if (quoted !== undefined) return parseSingleProcessArgv(quoted)
  if (grammar === 'quoted') return null
  const command = /^(?:please\s+)?(?:run|execute)\s+([^`]+)$/i.exec(clause)?.[1]
  if (command === undefined || command.endsWith('?')) return null
  // Quoted operands are literal data. Unquoted English objects, conditions and
  // continuations are ambiguous, so they cannot become extra command arguments.
  // This is syntax admission, not an executable-name or capability allowlist.
  const unquoted = command.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""')
  if (/^(?:an?|the|this|that|these|those|all|any|some|my|our|your|its)\s/i.test(unquoted) ||
      /(?:^|\s)(?:and|or|but|if|unless|when|whenever|until|before|after|then|once|only|without|optionally|maybe|perhaps|to|using|with|from|as|for)(?=\s|$)/i.test(unquoted) ||
      /[,;](?=\s)/.test(unquoted)) return null
  return parseSingleProcessArgv(command)
}

/** Split active task prose outside code spans; examples cannot require execution. */
export function foregroundTaskClauses(
  activeProse: readonly string[], amendment = false, examplePolicy: 'discard-all' | 'keep-prefix' = 'discard-all',
): string[] {
  const clauses = activeProse.flatMap(line => {
    let cleaned = line.trim()
      .replace(/^(?:[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/^(?:acceptance criteria|requirements?)\s*:\s*/i, '')
    if (amendment) cleaned = cleaned.replace(/^(?:also|additionally|and)\b[\s,:]*/i, '')
    return cleaned.split(/(`[^`]*`)/g).reduce<string[]>((parts, piece, index) => {
      if (index % 2 === 1) {
        parts[parts.length - 1] += piece
      } else {
        const [start, ...rest] = piece.split(/[.!](?=\s|$)|(?<=\?)\s+|;/)
        parts[parts.length - 1] += start ?? ''
        parts.push(...rest)
      }
      return parts
    }, ['']).map(clause => clause.trim()).filter(Boolean)
  })
  const example = /^(?:for example|an? example|example|sample|illustration|logs?|quoted text)(?:\s*:|\s*$)/i
  const exampleStart = clauses.findIndex(clause => example.test(clause))
  if (exampleStart === -1) return clauses
  return examplePolicy === 'keep-prefix' ? clauses.slice(0, exampleStart) : []
}

/** Identify one process and its arguments. Execution policy still owns authorization. */
export function parseSingleProcessArgv(command: string): string[] | null {
  try {
    // Reject shell operators only outside quotes: a literal `;` or `&&`
    // inside a quoted argument (for example `node -e "a; b"`) belongs to the
    // program argument, not to command composition. Native execution remains
    // shell-free, and every unquoted operator still fails closed.
    const argv = parseCommandArgv(command, process.platform, { rejectUnquotedOperators: true })
    return argv[0] && !argv[0].includes('=') ? argv : null
  } catch {
    return null
  }
}

/** Compare two command lines by native argv identity when both are parseable. */
export function sameProcessArgvText(left: string, right: string): boolean {
  const leftArgv = parseSingleProcessArgv(left)
  const rightArgv = parseSingleProcessArgv(right)
  if (leftArgv && rightArgv) return JSON.stringify(leftArgv) === JSON.stringify(rightArgv)
  return left.trim() === right.trim()
}

/**
 * Parse a non-shell command string while preserving quoted whitespace and
 * empty quoted arguments.
 *
 * @param command - command line to parse
 * @param platform - target platform quoting convention
 * @returns argv with the executable as the first item
 */
export function parseCommandArgv(
  command: string,
  platform: NodeJS.Platform = process.platform,
  options: { rejectUnquotedOperators?: boolean } = {},
): string[] {
  const args: string[] = []
  let current = ''
  let tokenStarted = false
  let quote: 'single' | 'double' | null = null

  const push = (): void => {
    if (tokenStarted) args.push(current)
    current = ''
    tokenStarted = false
  }

  for (let index = 0; index < command.length; index++) {
    const char = command[index]!
    if (options.rejectUnquotedOperators && char === '\0') throw new CommandArgvParseError('NUL is not a command argument')
    if (quote === 'single') {
      if (char === "'") quote = null
      else current += char
      continue
    }
    if (quote === 'double') {
      if (char === '"') {
        quote = null
        continue
      }
      if (char === '\\') {
        if (platform === 'win32') {
          // CommandLineToArgvW/CRT-compatible handling: backslashes only
          // acquire escape meaning immediately before a double quote. An
          // even run closes the quoted token; an odd run emits a literal
          // quote. This is required to round-trip quoted paths ending in `\`.
          let slashCount = 0
          while (command[index + slashCount] === '\\') slashCount++
          if (command[index + slashCount] === '"') {
            current += '\\'.repeat(Math.floor(slashCount / 2))
            if (slashCount % 2 === 1) current += '"'
            else quote = null
            index += slashCount
            continue
          }
          current += '\\'.repeat(slashCount)
          index += slashCount - 1
          continue
        }
        const next = command[index + 1]
        const escapesOnPlatform = next === '"' || next === '\\' || next === '$' || next === '`'
        if (next !== undefined && escapesOnPlatform) {
          current += next
          index++
          continue
        }
      }
      current += char
      continue
    }

    if (options.rejectUnquotedOperators && /[;&|<>`$(){}!\r\n%^]/.test(char.normalize('NFKC'))) {
      throw new CommandArgvParseError('Unquoted shell operators are not a single native process')
    }
    if (/\s/.test(char)) {
      push()
      continue
    }
    if (char === "'") {
      quote = 'single'
      tokenStarted = true
      continue
    }
    if (char === '"') {
      quote = 'double'
      tokenStarted = true
      continue
    }
    if (char === '\\' && platform !== 'win32') {
      const next = command[index + 1]
      if (next !== undefined) {
        current += next
        tokenStarted = true
        index++
        continue
      }
    }
    current += char
    tokenStarted = true
  }

  if (quote !== null) throw new CommandArgvParseError('Unterminated quoted argument')
  push()
  if (args.length === 0) throw new CommandArgvParseError('Command must contain an executable')
  return args
}

/**
 * Quote an argv item for a Windows command interpreter invocation.
 *
 * @param value - argv item to quote
 * @returns command-line-safe Windows argument
 */
export function quoteWindowsCommandArg(value: string): string {
  if (value.length === 0) return '""'
  if (!/[\s"]/.test(value)) return value
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`
}

/**
 * Build the argv passed to a direct Windows cmd.exe invocation.
 *
 * Node's normal Windows argument quoting escapes the command string itself,
 * which makes cmd.exe see a literal backslash before the opening quote. Keep
 * the command as one explicitly quoted /c payload and request verbatim
 * Windows arguments at the spawn boundary. The inner items use CRT quoting so
 * the target executable receives the same argv that the caller parsed.
 *
 * @param argv - parsed executable and arguments
 * @returns cmd.exe arguments suitable for spawn/spawnSync
 */
export function buildWindowsCommandShellArgs(argv: readonly string[]): string[] {
  if (argv.length === 0) throw new CommandArgvParseError('Command must contain an executable')
  const commandLine = argv.map(quoteWindowsCommandArg).join(' ')
  return ['/d', '/s', '/c', `"${commandLine}"`]
}

/** Quote one argv item for a POSIX-style command line (no shell). */
export function quotePosixCommandArg(value: string): string {
  if (value.length === 0) return "''"
  if (!/[^\w@%+=:,./-]/.test(value)) return value
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Serialize parsed argv back to a command line that `parseCommandArgv` round-trips. */
export function formatArgvAsCommand(argv: readonly string[]): string {
  if (argv.length === 0) throw new CommandArgvParseError('Command must contain an executable')
  return argv.map(quotePosixCommandArg).join(' ')
}
