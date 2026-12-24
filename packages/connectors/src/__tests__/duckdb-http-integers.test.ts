import { expect, it } from 'vitest'
import { LogicalTypeId } from '../duckdb-http'
import { DuckDBHttpConnector } from '../duckdb-http-connector'

it.each([
  [LogicalTypeId.BIGINT, 42n, 42],
  [LogicalTypeId.BIGINT, -9007199254740993n, '-9007199254740993'],
  [LogicalTypeId.UBIGINT, (1n << 64n) - 1n, '18446744073709551615'],
  [LogicalTypeId.HUGEINT, -1n, -1],
  [LogicalTypeId.HUGEINT, 1n << 64n, '18446744073709551616'],
  [LogicalTypeId.UHUGEINT, 1n << 127n, '170141183460469231731687303715884105728'],
] as const)('decodes integer type %i with value %s without rounding', (id, value, expected) => {
  const data = new DataView(new ArrayBuffer(16))
  data.setBigUint64(0, value, true)
  data.setBigUint64(8, value >> 64n, true)
  const connector = new DuckDBHttpConnector()
  const vector = { kind: 'data', data, allValid: 1, validity: null } as const
  expect(connector['extractValue'](vector, { id }, 0, 1)).toBe(expected)
})
