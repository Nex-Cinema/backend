// Never pass response bodies, headers, URLs, SDP, or exception text to logs.
export async function assistantRequest(route: 'chat' | 'realtime', url: string, init: RequestInit) {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    if (init.signal?.reason?.name !== 'AbortError') {
      console.warn('nex-upstream', { route, status: init.signal?.aborted ? 'timeout' : 'network' });
    }
    throw new Error('Assistant service unavailable');
  }
  if (!response.ok) {
    console.warn('nex-upstream', { route, status: response.status });
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Assistant service unavailable');
  }
  return response;
}
