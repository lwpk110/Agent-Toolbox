export const initializeRequest = {
  jsonrpc: '2.0', id: 'test-initialize', method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Codex CLI', version: '1' } },
};

export async function initializeMcp(url: string, headers: HeadersInit, host = 'Codex CLI') {
  const response = await postMcp(url, headers, {
    ...initializeRequest, params: { ...initializeRequest.params, clientInfo: { name: host, version: '1' } },
  });
  const session = response.headers.get('Mcp-Session-Id');
  const body = await response.json();
  if (!response.ok || !session || !body.result) throw new Error(`MCP initialize failed (${response.status}): ${JSON.stringify(body)}`);
  return session;
}

export function postMcp(url: string, headers: HeadersInit, body: unknown) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set('Content-Type', 'application/json');
  return fetch(url, { method: 'POST', headers: requestHeaders, body: JSON.stringify(body) });
}

export function mcpEventReader(response: Response) {
  if (!response.ok || !response.body) throw new Error(`MCP event stream failed (${response.status})`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return {
    async next() {
      while (true) {
        const end = buffer.indexOf('\n\n');
        if (end !== -1) {
          const lines = buffer.slice(0, end).split('\n');
          buffer = buffer.slice(end + 2);
          const data = lines.filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n');
          if (data) return { type: lines.find(line => line.startsWith('event: '))?.slice(7) ?? 'message', data };
          continue;
        }
        const read = await reader.read();
        if (read.done) return null;
        buffer += read.value;
      }
    },
    close: () => reader.cancel(),
  };
}

export function testMcpClient(url: string, auth: Record<string, string>, sessions = new Map<string, Promise<string>>()) {
  return async (body: unknown, host = 'Codex CLI', route = '/api/mcp/messages') => {
    const headers = new Headers({ ...auth, 'X-Toolbox-Host': host });
    const endpoint = url + route;
    const initialization = (Array.isArray(body) ? body : [body]).some(item => item?.method === 'initialize');
    if (!initialization) {
      const key = new URL(endpoint).searchParams.get('host') || host;
      let session = sessions.get(key);
      if (!session) {
        session = initializeMcp(endpoint, headers, host);
        sessions.set(key, session);
      }
      headers.set('Mcp-Session-Id', await session);
    }
    const response = await postMcp(endpoint, headers, body);
    return { status: response.status, text: await response.text(), headers: response.headers };
  };
}
