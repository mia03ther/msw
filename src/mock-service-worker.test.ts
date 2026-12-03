// @vitest-environment node
import * as fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import * as vm from 'node:vm'

type EventListener = (event: any) => void

interface WorkerHarness {
  listeners: Record<string, Array<EventListener>>
  dispatchMessage: (data: unknown) => Promise<void>
  dispatchFetch: (
    url: string,
    destination: string,
  ) => { respondWith: ReturnType<typeof vi.fn> }
}

/**
 * Loads the worker script in a sandbox with stubbed
 * Service Worker globals so the fetch listener behavior
 * can be asserted without a browser.
 */
function createWorker(): WorkerHarness {
  const listeners: Record<string, Array<EventListener>> = {}
  const client = {
    id: 'client-1',
    frameType: 'window',
    visibilityState: 'visible',
    postMessage: vi.fn(),
  }
  const sandbox: Record<string, any> = {
    console,
    URL,
    Headers,
    Request,
    Response,
    MessageChannel,
    crypto: { randomUUID },
    caches: {
      open: async () => ({
        match: async () => null,
        put: async () => {},
        delete: async () => true,
      }),
    },
    addEventListener: (type: string, listener: EventListener) => {
      ;(listeners[type] ||= []).push(listener)
    },
    clients: {
      matchAll: async () => [],
      get: async () => client,
    },
    location: new URL('http://localhost/'),
    fetch: async () => new Response(),
  }
  sandbox.self = sandbox
  sandbox.registration = { scope: 'http://localhost/' }

  vm.createContext(sandbox)
  const code = fs.readFileSync(
    new URL('./mockServiceWorker.js', import.meta.url),
    'utf8',
  )
  vm.runInContext(code, sandbox, { filename: 'mockServiceWorker.js' })

  return {
    listeners,
    async dispatchMessage(data: unknown) {
      let pending: Promise<unknown> | undefined
      const event = {
        data,
        source: { id: 'client-1' },
        waitUntil: (promise: Promise<unknown>) => {
          pending = promise
        },
      }

      for (const listener of listeners['message'] ?? []) {
        listener(event)
      }

      await pending
    },
    dispatchFetch(url: string, destination: string) {
      const headers = new Headers()
      const request: any = {
        url,
        destination,
        cache: 'default',
        mode: 'same-origin',
        method: 'GET',
        headers,
        clone: () => request,
        arrayBuffer: async () => new ArrayBuffer(0),
      }
      const event = {
        request,
        clientId: 'client-1',
        respondWith: vi.fn(),
      }

      for (const listener of listeners['fetch'] ?? []) {
        listener(event)
      }

      return event
    },
  }
}

async function flushAsyncWork(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('mockServiceWorker script bypass', () => {
  test('bypasses same-origin script requests when opted in', async () => {
    const worker = createWorker()
    await flushAsyncWork()
    await worker.dispatchMessage('MOCK_ACTIVATE')
    await worker.dispatchMessage('BYPASS_SCRIPTS')

    // Same-origin module script: the browser handles it natively,
    // so "Sec-Fetch-Dest: script" is preserved.
    const scriptEvent = worker.dispatchFetch(
      'http://localhost/app.js',
      'script',
    )
    expect(scriptEvent.respondWith).not.toHaveBeenCalled()

    // Other same-origin requests are still intercepted.
    const apiEvent = worker.dispatchFetch('http://localhost/api', '')
    expect(apiEvent.respondWith).toHaveBeenCalledTimes(1)

    // Cross-origin scripts are still intercepted.
    const crossOriginEvent = worker.dispatchFetch(
      'https://cdn.example.com/lib.js',
      'script',
    )
    expect(crossOriginEvent.respondWith).toHaveBeenCalledTimes(1)
  })

  test('intercepts same-origin script requests by default', async () => {
    const worker = createWorker()
    await flushAsyncWork()
    await worker.dispatchMessage('MOCK_ACTIVATE')

    const scriptEvent = worker.dispatchFetch(
      'http://localhost/app.js',
      'script',
    )
    expect(scriptEvent.respondWith).toHaveBeenCalledTimes(1)
  })

  test('resets script bypass on re-activation', async () => {
    const worker = createWorker()
    await flushAsyncWork()
    await worker.dispatchMessage('MOCK_ACTIVATE')
    await worker.dispatchMessage('BYPASS_SCRIPTS')

    expect(
      worker.dispatchFetch('http://localhost/app.js', 'script').respondWith,
    ).not.toHaveBeenCalled()

    // Re-activating without opting in again restores interception.
    await worker.dispatchMessage('MOCK_ACTIVATE')

    expect(
      worker.dispatchFetch('http://localhost/app.js', 'script').respondWith,
    ).toHaveBeenCalledTimes(1)
  })
})
