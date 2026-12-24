import { afterEach, expect, it, vi } from 'vitest'
import { DuckDBHttpConnector } from '../duckdb-http-connector'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('waits for the pending result and keeps the connection usable after a failure', async () => {
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const request = vi.fn()
    .mockResolvedValueOnce(new Response('{}'))
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(new Response('second', { status: 400 }))
  vi.stubGlobal('fetch', request)
  vi.stubGlobal('EventSource', undefined)
  const connector = new DuckDBHttpConnector()
  await connector.connect({ options: {} })
  const first = connector.query('SELECT 1').next()
  const second = connector.query('SELECT 2').next()
  await Promise.resolve()
  expect(request).toHaveBeenCalledTimes(2)
  finish(new Response('first', { status: 400 }))
  await expect(first).rejects.toThrow('first')
  await expect(second).rejects.toThrow('second')
  expect(request.mock.calls.slice(1).map(([, options]) => options.body)).toEqual(['SELECT 1', 'SELECT 2'])
})
