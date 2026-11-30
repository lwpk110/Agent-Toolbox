// Match-or-not semantics aligned with official MCP TypeScript SDK 1.25.2 UriTemplate.match.
// Operators are only +#./?&; ';' is not an operator.
const OPERATORS = '+#./?&';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getOperator(expression: string): string {
  return OPERATORS.includes(expression[0]) ? expression[0] : '';
}

function getNames(expression: string): string[] {
  return expression
    .slice(getOperator(expression).length)
    .split(',')
    .map(name => name.replace('*', '').trim())
    .filter(name => name.length > 0);
}

function isValidExpression(expression: string): boolean {
  if (!expression) return false;
  const names = getNames(expression);
  if (!names.length) return false;
  // RFC 6570-ish varnames, plus a leading ';' so SDK simple expressions like {;lang} stay valid.
  return names.every(name => /^(?:;?[A-Za-z0-9_]|%[0-9A-Fa-f]{2})(?:[A-Za-z0-9_.]|%[0-9A-Fa-f]{2})*(?::[1-9][0-9]{0,3})?$/.test(name));
}

function partToRegExp(expression: string): string | undefined {
  if (!isValidExpression(expression)) return undefined;
  const operator = getOperator(expression);
  const names = getNames(expression);
  const exploded = expression.includes('*');
  if (operator === '?' || operator === '&') {
    return names.map((name, index) => `${index === 0 ? `\\${operator}` : '&'}${escapeRegExp(name)}=([^&]+)`).join('');
  }
  switch (operator) {
    case '':
      return exploded ? '([^/,]+(?:,[^/,]+)*)' : '([^/,]+)';
    case '+':
    case '#':
      return '(.+)';
    case '.':
      return '\\.([^/,]+)';
    case '/':
      return `/${exploded ? '([^/,]+(?:,[^/,]+)*)' : '([^/,]+)'}`;
    default:
      return '([^/]+)';
  }
}

function templatePattern(uriTemplate: string): RegExp | undefined {
  let pattern = '^';
  for (let index = 0; index < uriTemplate.length;) {
    if (uriTemplate[index] !== '{') {
      if (uriTemplate[index] === '}') return undefined;
      pattern += escapeRegExp(uriTemplate[index]);
      index++;
      continue;
    }
    const end = uriTemplate.indexOf('}', index + 1);
    if (end < 0) return undefined;
    const expression = partToRegExp(uriTemplate.slice(index + 1, end));
    if (!expression) return undefined;
    pattern += expression;
    index = end + 1;
  }
  try { return new RegExp(`${pattern}$`); } catch { return undefined; }
}

export function isValidUriTemplate(uriTemplate: string): boolean {
  return templatePattern(uriTemplate) !== undefined;
}

export function uriTemplateMatches(uriTemplate: string, uri: string): boolean {
  return templatePattern(uriTemplate)?.test(uri) ?? false;
}
