// Validate at every adoption boundary. Diagnostics deliberately contain no downstream fields.
import { isValidUriTemplate } from './uriTemplateMatcher';
type CapabilityKind = 'tool' | 'resource' | 'resourceTemplate' | 'prompt';
type Metadata = Record<string, unknown>;
const object = (value: unknown): value is Metadata => value !== null && typeof value === 'object' && !Array.isArray(value);
const name = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && !/[\s\x00-\x1f\x7f]/.test(value);
const optionalString = (value: unknown) => value === undefined || typeof value === 'string';

function invalidReason(kind: CapabilityKind, item: unknown): string | undefined {
  if (!object(item)) return 'invalid object';
  if (kind === 'resource' || kind === 'resourceTemplate'
    ? typeof item.name !== 'string' || !item.name.trim()
    : !name(item.name)) return 'invalid name';
  if (!optionalString(item.description)) return 'invalid description';
  if (kind === 'resource' || kind === 'resourceTemplate') {
    try {
      const uri = kind === 'resource' ? item.uri : item.uriTemplate;
      if (typeof uri !== 'string' || !uri || /[\s\x00-\x1f\x7f]/.test(uri)) return kind === 'resource' ? 'invalid uri' : 'invalid uriTemplate';
      // URL parses absolute URIs including custom schemes; decodeURI rejects malformed escapes
      // which WHATWG URL intentionally preserves (for example fixture://host/%).
      // SDK-style templates such as m{;lang,page} or foo/{var*} are valid uriTemplates but
      // not WHATWG absolute URLs; keep them if they still decode and pass isValidUriTemplate.
      try { new URL(uri); }
      catch {
        if (kind !== 'resourceTemplate' || !uri.includes('{') || !isValidUriTemplate(uri)) {
          return kind === 'resource' ? 'invalid uri' : 'invalid uriTemplate';
        }
      }
      decodeURI(uri);
      if (kind === 'resourceTemplate' && !isValidUriTemplate(uri)) return 'invalid uriTemplate';
    } catch { return kind === 'resource' ? 'invalid uri' : 'invalid uriTemplate'; }
    if (!optionalString(item.mimeType)) return 'invalid mimeType';
  }
  if (kind === 'tool') {
    if (!object(item.inputSchema) || item.inputSchema.type !== 'object') return 'invalid inputSchema';
    if (item.inputSchema.properties !== undefined && !object(item.inputSchema.properties)) return 'invalid inputSchema properties';
    if (item.inputSchema.required !== undefined && (!Array.isArray(item.inputSchema.required) || item.inputSchema.required.some(key => typeof key !== 'string'))) return 'invalid inputSchema required';
    if (!optionalString(item.title)) return 'invalid title';
    if (item.outputSchema !== undefined && !object(item.outputSchema)) return 'invalid outputSchema';
    if (item.execution !== undefined && !object(item.execution)) return 'invalid execution';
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

export interface SignedToolMetadata {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  title?: string;
  annotations?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  execution?: Record<string, unknown>;
}

// Fields that are absent or undefined stay off the payload so older three-field fingerprints remain stable.
export function signedToolMetadata(tool: object): SignedToolMetadata {
  const record = tool as Record<string, unknown>;
  const metadata: SignedToolMetadata = {
    name: typeof record.name === 'string' ? record.name : '',
    description: typeof record.description === 'string' ? record.description : '',
    inputSchema: object(record.inputSchema) ? record.inputSchema : {},
  };
  if (typeof record.title === 'string') metadata.title = record.title;
  if (object(record.annotations)) metadata.annotations = record.annotations;
  if (object(record.outputSchema)) metadata.outputSchema = record.outputSchema;
  if (object(record.execution)) metadata.execution = record.execution;
  return metadata;
}

export function validatedCapabilities<T>(serviceId: string, kind: CapabilityKind, items: T[] | undefined): T[] {
  if (!Array.isArray(items)) return [];
  return items.filter(item => {
    const reason = invalidReason(kind, item);
    if (reason) console.warn(`[mcp] service ${JSON.stringify(serviceId)} ${kind === 'resourceTemplate' ? 'resource template' : kind} omitted: ${reason}`);
    return !reason;
  });
}
