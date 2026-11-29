// Validate at every adoption boundary. Diagnostics deliberately contain no downstream fields.
type CapabilityKind = 'tool' | 'resource' | 'prompt';
type Metadata = Record<string, unknown>;
const object = (value: unknown): value is Metadata => value !== null && typeof value === 'object' && !Array.isArray(value);
const name = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && !/[\s\x00-\x1f\x7f]/.test(value);
const optionalString = (value: unknown) => value === undefined || typeof value === 'string';

function invalidReason(kind: CapabilityKind, item: unknown): string | undefined {
  if (!object(item)) return 'invalid object';
  if (kind === 'resource' ? typeof item.name !== 'string' || !item.name.trim() : !name(item.name)) return 'invalid name';
  if (!optionalString(item.description)) return 'invalid description';
  if (kind === 'resource') {
    try {
      if (typeof item.uri !== 'string' || !item.uri || /[\s\x00-\x1f\x7f]/.test(item.uri)) return 'invalid uri';
      // URL parses absolute URIs including custom schemes; decodeURI rejects malformed escapes
      // which WHATWG URL intentionally preserves (for example fixture://host/%).
      new URL(item.uri);
      decodeURI(item.uri);
    } catch { return 'invalid uri'; }
    if (!optionalString(item.mimeType)) return 'invalid mimeType';
  }
  if (kind === 'tool') {
    if (!object(item.inputSchema) || item.inputSchema.type !== 'object') return 'invalid inputSchema';
    if (item.inputSchema.properties !== undefined && !object(item.inputSchema.properties)) return 'invalid inputSchema properties';
    if (item.inputSchema.required !== undefined && (!Array.isArray(item.inputSchema.required) || item.inputSchema.required.some(key => typeof key !== 'string'))) return 'invalid inputSchema required';
    if (item.annotations !== undefined) {
      if (!object(item.annotations)) return 'invalid annotations';
      for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
        if (item.annotations[key] !== undefined && typeof item.annotations[key] !== 'boolean') return 'invalid annotations';
      }
      if (!optionalString(item.annotations.title)) return 'invalid annotations title';
    }
  }
  if (kind === 'prompt' && item.arguments !== undefined) {
    if (!Array.isArray(item.arguments) || item.arguments.some(arg => !object(arg) || !name(arg.name)
      || !optionalString(arg.description) || (arg.required !== undefined && typeof arg.required !== 'boolean'))) return 'invalid arguments';
  }
  try { JSON.stringify(item); } catch { return 'not serializable'; }
}

export function validatedCapabilities<T>(serviceId: string, kind: CapabilityKind, items: T[] | undefined): T[] {
  if (!Array.isArray(items)) return [];
  return items.filter(item => {
    const reason = invalidReason(kind, item);
    if (reason) console.warn(`[mcp] service ${JSON.stringify(serviceId)} ${kind} omitted: ${reason}`);
    return !reason;
  });
}
