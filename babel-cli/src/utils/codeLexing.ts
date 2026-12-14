import { tokenizer } from 'acorn';

/** Preserve offsets and line numbers while removing trivia from lexical discovery. */
export function maskCodeTrivia(source: string, extension: string): string {
  const blank = (value: string) => value.replace(/[^\r\n]/g, ' ');
  if (extension === 'py') {
    return source.replace(/'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|#[^\r\n]*/g, blank);
  }
  let masked = source.replace(/'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, blank);
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(extension)) {
    // The existing JS lexer distinguishes regex literals from division. It
    // also tokenizes common TS syntax; unsupported dialects retain the mask.
    try {
      const chars = masked.split('');
      for (const token of tokenizer(source, { ecmaVersion: 'latest', allowHashBang: true })) {
        if (token.type.label !== 'regexp') continue;
        for (let index = token.start; index < token.end; index++) {
          if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' ';
        }
      }
      masked = chars.join('');
    } catch { /* Lexical discovery remains available for unsupported syntax. */ }
  }
  return masked;
}

/** Identifier boundaries include '$'; user-supplied symbol names are literal. */
export function literalIdentifierPattern(names: readonly string[]): RegExp {
  const escaped = names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(?<![A-Za-z0-9_$])(?:${escaped.join('|')})(?![A-Za-z0-9_$])`);
}
