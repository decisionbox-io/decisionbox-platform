/**
 * @jest-environment node
 */

// The Node.js environment is pinned for this file: it drives the real
// middleware, which needs the undici Agent, a Node http server, and a
// WHATWG ReadableStream request body. The default `jsdom` environment from
// jest.config.js ships none of them.

import http from 'node:http';
import { NextRequest } from 'next/server';
import { proxyApiRequest } from '@/lib/apiProxy';
import { isDecodedTransferCoding, logSafe } from '@/lib/proxyRequest';
import {
  PROXY_ERROR_CODE_CLIENT_DISCONNECTED,
  PROXY_ERROR_CODE_UNSUPPORTED_TRANSFER_CODING,
  PROXY_ERROR_CODE_INCOMPLETE_BODY,
  PROXY_ERROR_CODE_REQUEST_TOO_LARGE,
  PROXY_ERROR_CODE_UPSTREAM_UNREACHABLE,
  proxyErrorResponse,
} from '@/lib/proxyError';
import { PROXY_CLIENT_MAX_BODY_BYTES } from '@/lib/proxyLimits';

type TestServer = {
  port: number;
  bodyBytes: () => number;
  requestCount: () => number;
  close: () => Promise<void>;
};

// Every server started by a test is closed in afterEach rather than inline, so
// an assertion that throws mid-test still releases its handle — a leaked
// listener makes jest hang on exit instead of reporting the failure.
const openServers: TestServer[] = [];

/** An upstream that drains the request body and answers the API's JSON shape. */
function startApi(): Promise<TestServer> {
  return new Promise((resolve) => {
    let received = 0;
    let requests = 0;
    const server = http.createServer((req, res) => {
      requests += 1;
      req.on('data', (chunk: Buffer) => {
        received += chunk.length;
      });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { ok: true } }));
      });
      // A client that abandons the upload destroys this socket; without a
      // handler the 'aborted'/'error' event would take the whole suite down.
      req.on('error', () => undefined);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('failed to start test API');
      }
      const started: TestServer = {
        port: addr.port,
        bodyBytes: () => received,
        requestCount: () => requests,
        close: () =>
          new Promise<void>((done) => {
            // Drop the proxy's keep-alive sockets explicitly: server.close()
            // waits for every connection to end, and the middleware's module
            // -level Agent holds its sockets open for 20 minutes.
            server.closeAllConnections();
            server.close(() => done());
          }),
      };
      openServers.push(started);
      resolve(started);
    });
  });
}

/**
 * An upstream that never answers, so a test can abandon a request while it is
 * still in flight. `received` resolves once the request has reached it;
 * `closedUnfinished` resolves true if that request's response closed before it
 * was written — which is what cancellation reaching the API looks like.
 */
function startSlowApi(): Promise<
  TestServer & { received: Promise<void>; closedUnfinished: Promise<boolean> }
> {
  return new Promise((resolve) => {
    let markReceived: () => void = () => undefined;
    const received = new Promise<void>((r) => {
      markReceived = r;
    });
    let markClosed: (unfinished: boolean) => void = () => undefined;
    const closedUnfinished = new Promise<boolean>((r) => {
      markClosed = r;
    });

    const server = http.createServer((req, res) => {
      req.on('error', () => undefined);
      res.on('close', () => markClosed(!res.writableFinished));
      markReceived();
      // Never answers; the test cancels before any timeout would.
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('failed to start slow test API');
      }
      const started = {
        port: addr.port,
        bodyBytes: () => 0,
        requestCount: () => 0,
        received,
        closedUnfinished,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      };
      openServers.push(started);
      resolve(started);
    });
  });
}

/** A free port with nothing listening on it — a refused connection. */
function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = http.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('failed to probe for a closed port');
      }
      const { port } = addr;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * A POST whose declared Content-Length overstates the body it actually
 * streams — exactly the shape Next.js forwards once a request body passes
 * `experimental.proxyClientMaxBodySize` and is truncated.
 */
function truncatedUpload(declaredLength: number, actual: Uint8Array): NextRequest {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(actual);
      controller.close();
    },
  });
  return new NextRequest('http://dashboard.test/api/v1/projects/p1/upload', {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(declaredLength),
    },
    body,
    // Required by Node for a streamed request body.
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
}

const originalApiUrl = process.env.API_URL;
let consoleError: jest.SpyInstance;
let consoleWarn: jest.SpyInstance;

beforeEach(() => {
  // The middleware logs the cause of every proxy failure; silence it here so
  // the deliberate failures below don't bury the test output, and assert on
  // the spy where the log itself is the contract.
  consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close();
  }
  consoleError.mockRestore();
  consoleWarn.mockRestore();
  if (originalApiUrl === undefined) {
    delete process.env.API_URL;
  } else {
    process.env.API_URL = originalApiUrl;
  }
});

describe('the /api/* proxy', () => {
  it('answers JSON, not Next.js’s plain-text 500, when the API is unreachable', async () => {
    process.env.API_URL = `http://127.0.0.1:${await closedPort()}`;

    const response = await proxyApiRequest(
      new NextRequest('http://dashboard.test/api/v1/projects'),
    );

    expect(response.status).toBe(502);
    expect(response.headers.get('content-type')).toContain('application/json');
    const body = await response.json();
    expect(body.code).toBe(PROXY_ERROR_CODE_UPSTREAM_UNREACHABLE);
    // lib/api.ts throws `new ApiError(json.error, ...)`, so `error` must be a
    // sentence a user can act on rather than an empty or absent field.
    expect(typeof body.error).toBe('string');
    expect(body.error.length).toBeGreaterThan(0);
    expect(body.details).toBe('ECONNREFUSED');
  });

  it('answers 413 JSON when the forwarded body is shorter than its Content-Length', async () => {
    const api = await startApi();
    process.env.API_URL = `http://127.0.0.1:${api.port}`;

    // 64 bytes promised, 8 sent: undici aborts the upstream request with
    // UND_ERR_REQ_CONTENT_LENGTH_MISMATCH, which is what the dashboard logged
    // on every upload past the proxy's buffer cap.
    const response = await proxyApiRequest(
      truncatedUpload(64, new Uint8Array(8)),
    );

    expect(response.status).toBe(413);
    expect(response.headers.get('content-type')).toContain('application/json');
    const body = await response.json();
    expect(body.code).toBe(PROXY_ERROR_CODE_INCOMPLETE_BODY);
    expect(body.details).toBe('UND_ERR_REQ_CONTENT_LENGTH_MISMATCH');
  });

  it('refuses a transfer coding Node did not decode, rather than mis-describing the body', async () => {
    const api = await startApi();
    process.env.API_URL = `http://127.0.0.1:${api.port}`;

    // Node decodes `chunked` and nothing else: handed `gzip, chunked` it
    // strips the chunk framing and leaves the compressed bytes, header
    // intact. Dropping that header would hand the API gzip described as JSON.
    const upload = truncatedUpload(19, new Uint8Array(19));
    upload.headers.set('transfer-encoding', 'gzip, chunked');

    const response = await proxyApiRequest(upload);
    const body = await response.json();

    expect(response.status).toBe(501);
    expect(body.code).toBe(PROXY_ERROR_CODE_UNSUPPORTED_TRANSFER_CODING);
    expect(api.requestCount()).toBe(0);
  });

  it('refuses a request over the body cap without contacting the API', async () => {
    const api = await startApi();
    process.env.API_URL = `http://127.0.0.1:${api.port}`;

    // Declared over the cap, so Next.js would truncate the body and the API
    // would be asked to act on a fragment of it.
    const response = await proxyApiRequest(
      truncatedUpload(PROXY_CLIENT_MAX_BODY_BYTES + 1, new Uint8Array(8)),
    );
    const body = await response.json();

    expect(response.status).toBe(413);
    expect(body.code).toBe(PROXY_ERROR_CODE_REQUEST_TOO_LARGE);
    // Refused here: the message says so, and the API saw nothing.
    expect(body.error).toContain('128 MB');
    expect(api.requestCount()).toBe(0);
    // Nothing failed upstream, so there is nothing to log.
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('forwards a request right at the body cap rather than refusing it up front', async () => {
    const api = await startApi();
    process.env.API_URL = `http://127.0.0.1:${api.port}`;

    // The cap itself is allowed — Next.js buffers up to and including it, so
    // an off-by-one here would refuse a body it would have carried. This one
    // does not deliver what it declares, so it comes back as the mismatch
    // undici catches on the way out: a different code from the pre-flight
    // refusal, which is what tells the two paths apart.
    const response = await proxyApiRequest(
      truncatedUpload(PROXY_CLIENT_MAX_BODY_BYTES, new Uint8Array(8)),
    );
    const body = await response.json();

    expect(body.code).toBe(PROXY_ERROR_CODE_INCOMPLETE_BODY);
    expect(consoleError).toHaveBeenCalled();
  });

  it('strips a client Transfer-Encoding so undici can frame the request itself', async () => {
    const api = await startApi();
    process.env.API_URL = `http://127.0.0.1:${api.port}`;

    // A body of unknown length — a `fetch` with a ReadableStream — arrives
    // chunked. Forwarded, undici throws UND_ERR_INVALID_ARG before the
    // request leaves, which read as an API that could not be reached.
    const upload = truncatedUpload(32, new Uint8Array(32));
    upload.headers.delete('content-length');
    upload.headers.set('transfer-encoding', 'chunked');

    const response = await proxyApiRequest(upload);
    const body = await response.json();

    expect(consoleError).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(body).toEqual({ data: { ok: true } });
  });

  it('keeps the cause in the dashboard log while the client sees only a code', async () => {
    const port = await closedPort();
    process.env.API_URL = `http://127.0.0.1:${port}`;

    const response = await proxyApiRequest(
      new NextRequest('http://dashboard.test/api/v1/projects'),
    );
    const raw = await response.text();

    expect(consoleError).toHaveBeenCalled();
    // The API's address is cluster-internal; it belongs in the pod log and
    // nowhere in a response to a browser.
    expect(raw).not.toContain(String(port));
    expect(raw).not.toContain('127.0.0.1');
    expect(raw).not.toContain('fetch failed');
  });

  it('cancels the upstream request when the client disconnects, and says so', async () => {
    // Without the signal, a call the client abandoned ran to completion
    // upstream with nobody left to read it. The hang-up must also not be
    // logged as an API outage — that is the noise a real outage hides behind.
    const api = await startSlowApi();
    process.env.API_URL = `http://127.0.0.1:${api.port}`;

    const client = new AbortController();
    const pending = proxyApiRequest(
      new NextRequest('http://dashboard.test/api/v1/slow', { signal: client.signal }),
    );
    await api.received;
    client.abort();
    const response = await pending;
    const body = await response.json();

    expect(response.status).toBe(499);
    expect(body.code).toBe(PROXY_ERROR_CODE_CLIENT_DISCONNECTED);
    // A disconnect is not a failure: console.error stays clean.
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).toHaveBeenCalledWith(
      expect.stringContaining('the client disconnected'),
    );
    // The cancellation reached the API: its response closed before it was
    // written, rather than the call running on with nobody to read it.
    await expect(api.closedUnfinished).resolves.toBe(true);
  }, 20_000);

  it('still proxies a successful request unchanged', async () => {
    const api = await startApi();
    process.env.API_URL = `http://127.0.0.1:${api.port}`;

    const response = await proxyApiRequest(
      new NextRequest('http://dashboard.test/api/v1/projects'),
    );
    const body = await response.json();

    expect(consoleError).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(body).toEqual({ data: { ok: true } });
  });

  it('forwards a complete upload body to the API', async () => {
    const api = await startApi();
    process.env.API_URL = `http://127.0.0.1:${api.port}`;

    const payload = new Uint8Array(4096).fill(7);
    const response = await proxyApiRequest(truncatedUpload(payload.length, payload));
    await response.text();
    const forwarded = api.bodyBytes();

    expect(consoleError).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(forwarded).toBe(payload.length);
  });

  it('proxies a client that negotiated 100-continue instead of refusing it', async () => {
    const api = await startApi();
    process.env.API_URL = `http://127.0.0.1:${api.port}`;

    // `Expect: 100-continue` is settled with this dashboard before the
    // middleware runs. Forwarded to the API it makes undici refuse the request
    // outright (UND_ERR_NOT_SUPPORTED), which took out every upload from a
    // client that negotiates one — curl does so for a body over 1 MB.
    const upload = truncatedUpload(32, new Uint8Array(32));
    upload.headers.set('expect', '100-continue');

    const response = await proxyApiRequest(upload);
    const body = await response.json();

    expect(consoleError).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(body).toEqual({ data: { ok: true } });
    expect(api.bodyBytes()).toBe(32);
  });
});

describe('isDecodedTransferCoding', () => {
  it('accepts what Node has decoded, and nothing more', () => {
    // Absent, blank, or chunked alone: nothing undecoded is left in the body.
    expect(isDecodedTransferCoding(null)).toBe(true);
    expect(isDecodedTransferCoding('')).toBe(true);
    expect(isDecodedTransferCoding('chunked')).toBe(true);
    expect(isDecodedTransferCoding('Chunked')).toBe(true);
    expect(isDecodedTransferCoding(' chunked , chunked ')).toBe(true);

    // A coding Node does not implement leaves the body transformed.
    expect(isDecodedTransferCoding('gzip, chunked')).toBe(false);
    expect(isDecodedTransferCoding('gzip')).toBe(false);
    expect(isDecodedTransferCoding('deflate, chunked')).toBe(false);
    expect(isDecodedTransferCoding('identity')).toBe(false);
  });
});

describe('logSafe', () => {
  it('drops the control characters a forged log entry would need', () => {
    expect(logSafe('POST /api/v1/a\r\nDec 15 FAKE ENTRY\u0000')).toBe(
      'POST /api/v1/aDec 15 FAKE ENTRY',
    );
    expect(logSafe('GET /api/v1/x\u007F\u001b[31m')).toBe('GET /api/v1/x[31m');
  });

  it('leaves an ordinary request line, non-ASCII paths included, alone', () => {
    expect(logSafe('GET /api/v1/projects/p1?q=1')).toBe('GET /api/v1/projects/p1?q=1');
    expect(logSafe('GET /api/v1/caf\u00e9/\u65e5\u672c')).toBe('GET /api/v1/caf\u00e9/\u65e5\u672c');
  });
});

describe('proxyErrorResponse', () => {
  it('reads the code off the cause undici hangs on "fetch failed"', () => {
    const wrapped = new TypeError('fetch failed');
    (wrapped as Error & { cause?: unknown }).cause = Object.assign(
      new Error('other side closed'),
      { code: 'UND_ERR_SOCKET' },
    );

    expect(proxyErrorResponse(wrapped)).toEqual({
      status: 502,
      body: {
        error: expect.any(String),
        code: PROXY_ERROR_CODE_UPSTREAM_UNREACHABLE,
        details: 'UND_ERR_SOCKET',
      },
    });
  });

  it('reads a code set directly on the thrown error', () => {
    const direct = Object.assign(new Error('mismatch'), {
      code: 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH',
    });

    expect(proxyErrorResponse(direct).status).toBe(413);
    expect(proxyErrorResponse(direct).body.code).toBe(PROXY_ERROR_CODE_INCOMPLETE_BODY);
  });

  it('omits details when the failure carries no code', () => {
    const { status, body } = proxyErrorResponse(new Error('boom'));

    expect(status).toBe(502);
    expect(body.code).toBe(PROXY_ERROR_CODE_UPSTREAM_UNREACHABLE);
    expect('details' in body).toBe(false);
  });

  it('answers a non-Error rejection rather than throwing on it', () => {
    for (const thrown of [undefined, null, 'string rejection', 42, { cause: null }]) {
      const { status, body } = proxyErrorResponse(thrown);
      expect(status).toBe(502);
      expect(body.code).toBe(PROXY_ERROR_CODE_UPSTREAM_UNREACHABLE);
      expect(body.error.length).toBeGreaterThan(0);
    }
  });
});
