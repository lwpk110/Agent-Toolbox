function expressionPattern(expression: string): string | undefined {
  if (!expression) return undefined;
  const operator = '+#./;?&'.includes(expression[0]) ? expression[0] : '';
  const variables = operator ? expression.slice(1) : expression;
  if (!variables || variables.split(',').some(variable => /^(?:\*|:[1-9][0-9]{0,3})$/.test(variable)
    || !/^(?:[A-Za-z0-9_]|%[0-9A-Fa-f]{2})(?:[A-Za-z0-9_.]|%[0-9A-Fa-f]{2})*(?:\*|:[1-9][0-9]{0,3})?$/.test(variable))) return undefined;
  if (operator === '+' || operator === '#') return '.+?';
  if (operator === '/') return '[^/]+?';
  if (operator === '.') return '[^.]+?';
  if (operator === '?') return '[^&#]+?';
  if (operator === '&') return '[^&#]+?';
  if (operator === ';') return '[^;]+?';
  return '[^/,]+?';
}

function templatePattern(uriTemplate: string): RegExp | undefined {
  let pattern = '^';
  for (let index = 0; index < uriTemplate.length;) {
    if (uriTemplate[index] !== '{') {
      if (uriTemplate[index] === '}') return undefined;
      pattern += uriTemplate[index].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      index++;
      continue;
    }
    const end = uriTemplate.indexOf('}', index + 1);
    if (end < 0) return undefined;
    const expression = expressionPattern(uriTemplate.slice(index + 1, end));
    if (!expression) return undefined;
    const operator = '+#./;?&'.includes(uriTemplate[index + 1]) ? uriTemplate[index + 1] : '';
    if (operator === '/') pattern += `/${expression}`;
    else if (operator === '.') pattern += `\\.${expression}`;
    else if (operator === '#') pattern += `#${expression}`;
    else if (operator === '?') pattern += `\\?[^#]*?`;
    else if (operator === '&') pattern += `&[^#]*?`;
    else if (operator === ';') pattern += `;${expression}`;
    else pattern += expression;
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
