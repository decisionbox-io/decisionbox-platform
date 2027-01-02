import {
  CreateNoteRequest,
  MAX_NOTE_BODY_CHARS,
  MAX_PINNED_NOTES_PER_PROJECT,
  SOURCE_TYPE_NOTE,
  formatBytes,
  sourcesApi,
  UpdateNoteRequest,
} from '@/lib/sources-api';

const mockFetch = jest.fn();
global.fetch = mockFetch;

beforeEach(() => {
  mockFetch.mockClear();
});

// JSON responses carry an application/json content-type so request()'s
// non-JSON guard passes through to res.json().
const jsonHeaders = {
  get: (h: string) => (h.toLowerCase() === 'content-type' ? 'application/json' : null),
};

function mockSuccess<T>(data: T) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: jsonHeaders,
    json: async () => ({ data }),
  });
}

function mockError(status: number, error: string) {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status,
    headers: jsonHeaders,
    json: async () => ({ error }),
  });
}

// mockPlainText simulates chi's response for an UNREGISTERED route: a
// non-JSON, text/plain body ("404 page not found"). Calling res.json() on it
// would throw the cryptic "Unexpected non-whitespace character…".
function mockPlainText(status: number, body: string) {
  mockFetch.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (h: string) => (h.toLowerCase() === 'content-type' ? 'text/plain; charset=utf-8' : null),
    },
    text: async () => body,
    json: async () => {
      throw new SyntaxError('Unexpected non-whitespace character after JSON at position 4');
    },
  });
}

describe('sourcesApi.list', () => {
  it('queries the project-scoped list endpoint with limit + offset', async () => {
    mockSuccess({
      sources: [],
      limit: 50,
      offset: 0,
      used_bytes: 0,
      max_bytes: 100 * 1024 * 1024,
    });

    const resp = await sourcesApi.list('proj-1');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/sources?limit=50&offset=0',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
    expect(resp.max_bytes).toBe(100 * 1024 * 1024);
  });

  it('throws on API error with the server message', async () => {
    mockError(500, 'database down');
    await expect(sourcesApi.list('proj-1')).rejects.toThrow('database down');
  });
});

describe('request() non-JSON body handling (#212)', () => {
  it('surfaces a clear HTTP error for a plain-text 404, not a JSON parse error', async () => {
    mockPlainText(404, '404 page not found');
    // The message names the status + path + body snippet…
    await expect(sourcesApi.list('proj-1')).rejects.toThrow(/HTTP 404.*404 page not found/);
  });

  it('does not leak the cryptic JSON.parse message', async () => {
    mockPlainText(404, '404 page not found');
    await expect(sourcesApi.list('proj-1')).rejects.not.toThrow(/Unexpected non-whitespace/);
  });
});

describe('sourcesApi.capability (#211)', () => {
  it('returns true when the sources route responds', async () => {
    mockSuccess({ sources: [], limit: 1, offset: 0, used_bytes: 0, max_bytes: 0 });
    await expect(sourcesApi.capability('proj-1')).resolves.toBe(true);
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/sources?limit=1&offset=0',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it('returns false when the sources route is unregistered (plain-text 404)', async () => {
    mockPlainText(404, '404 page not found');
    await expect(sourcesApi.capability('proj-1')).resolves.toBe(false);
  });

  it('returns false on a network error', async () => {
    mockFetch.mockRejectedValueOnce(new Error('boom'));
    await expect(sourcesApi.capability('proj-1')).resolves.toBe(false);
  });
});

describe('sourcesApi.upload', () => {
  it('POSTs multipart with the file body', async () => {
    const file = new File(['hello'], 'doc.txt', { type: 'text/plain' });
    mockSuccess({ id: 'src-1', project_id: 'proj-1', name: 'doc.txt' });

    await sourcesApi.upload('proj-1', file);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('/api/v1/projects/proj-1/sources');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
    // FormData is multipart — Content-Type header MUST NOT be set by us
    // (browser/node sets it with the right boundary).
    expect(init.headers['Content-Type']).toBeUndefined();
  });

  it('surfaces 413 with the server message', async () => {
    mockError(413, 'file size 60000000 exceeds per-file cap 52428800 bytes');
    const file = new File(['x'], 'big.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    await expect(sourcesApi.upload('proj-1', file)).rejects.toThrow(/exceeds per-file cap/);
  });
});

describe('sourcesApi.get', () => {
  it('fetches detail endpoint and returns preview info', async () => {
    mockSuccess({
      source: { id: 'src-1', project_id: 'proj-1', name: 'doc.docx', status: 'ready' },
      preview: 'first chunk text',
      preview_truncated: false,
      preview_max_chars: 5000,
    });

    const resp = await sourcesApi.get('proj-1', 'src-1');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/sources/src-1',
      expect.any(Object),
    );
    expect(resp.preview).toBe('first chunk text');
    expect(resp.preview_truncated).toBe(false);
  });
});

describe('sourcesApi.delete', () => {
  it('issues DELETE and returns status', async () => {
    mockSuccess({ status: 'deleted' });

    const resp = await sourcesApi.delete('proj-1', 'src-1');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/sources/src-1',
      expect.objectContaining({ method: 'DELETE' }),
    );
    expect(resp.status).toBe('deleted');
  });
});

describe('sourcesApi.blobURL', () => {
  it('returns the blob download path', () => {
    expect(sourcesApi.blobURL('proj-1', 'src-1'))
      .toBe('/api/v1/projects/proj-1/sources/src-1/blob');
  });
});

describe('sourcesApi.createNote', () => {
  it('POSTs JSON to /sources with type=note', async () => {
    mockSuccess({
      id: 'src-1', project_id: 'proj-1', type: SOURCE_TYPE_NOTE, name: 'n', body: 'body',
      status: 'pending', size_bytes: 0, mime_type: '', content_hash: '',
      chunk_count: 0, char_count: 0, created_at: '', updated_at: '', uploaded_by: 'a',
    });

    const req: CreateNoteRequest = { type: 'note', name: 'n', body: 'body', pinned: true };
    const got = await sourcesApi.createNote('proj-1', req);
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/sources',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify(req),
      }),
    );
    const fetchedHeaders = (mockFetch.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(fetchedHeaders['Content-Type']).toBe('application/json');
    expect(got.type).toBe(SOURCE_TYPE_NOTE);
  });

  it('surfaces 409 cap-exceeded as a clean error', async () => {
    mockError(409, 'project is at the pinned-notes cap of 20');
    await expect(
      sourcesApi.createNote('p', { type: 'note', name: 'x', body: 'x', pinned: true }),
    ).rejects.toThrow('project is at the pinned-notes cap of 20');
  });
});

describe('sourcesApi.updateNote', () => {
  it('PATCHes the source with the partial body', async () => {
    mockSuccess({
      id: 'src-1', project_id: 'proj-1', type: SOURCE_TYPE_NOTE, name: 'after',
      pinned: true, body: 'old',
      status: 'ready', size_bytes: 0, mime_type: '', content_hash: '',
      chunk_count: 1, char_count: 3, created_at: '', updated_at: '', uploaded_by: 'a',
    });

    const req: UpdateNoteRequest = { name: 'after', pinned: true };
    await sourcesApi.updateNote('proj-1', 'src-1', req);
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/sources/src-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify(req),
      }),
    );
  });

  it('surfaces 400 body-too-long as a clean error', async () => {
    mockError(400, `body exceeds ${MAX_NOTE_BODY_CHARS}-character cap`);
    await expect(
      sourcesApi.updateNote('p', 's', { body: 'x'.repeat(MAX_NOTE_BODY_CHARS + 1) }),
    ).rejects.toThrow(`body exceeds ${MAX_NOTE_BODY_CHARS}-character cap`);
  });
});

describe('exported note constants', () => {
  it('matches the backend caps', () => {
    expect(MAX_NOTE_BODY_CHARS).toBe(8000);
    expect(MAX_PINNED_NOTES_PER_PROJECT).toBe(20);
    expect(SOURCE_TYPE_NOTE).toBe('note');
  });
});

describe('formatBytes', () => {
  it.each([
    [0, '0 B'],
    [512, '512 B'],
    [1024, '1.0 KB'],
    [1536, '1.5 KB'],
    [5 * 1024 * 1024, '5.0 MB'],
    [12.3 * 1024 * 1024, '12.3 MB'],
  ])('formats %i as %s', (input, expected) => {
    expect(formatBytes(input)).toBe(expected);
  });
});
