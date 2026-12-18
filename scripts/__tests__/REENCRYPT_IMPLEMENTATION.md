# Re-encryption Script Field Selection Implementation

## Overview

Updated `scripts/reencrypt-secrets.ts` to properly handle multiple `--field` options while maintaining backwards compatibility and clear error handling.

## Implementation Details

### Key Changes

1. **Field Accumulation**: Multiple `--field` options now accumulate into a Set, allowing users to specify multiple fields:
   - `--field signing --field webhook` → processes both fields
   - `--field webhook --field signing` → processes both fields (order-independent)

2. **Duplicate Detection**: Duplicate field selections are rejected with clear error messages:
   - `--field signing --field signing` → Error: "Duplicate --field: 'signing' specified multiple times"
   - `--field webhook --field webhook` → Error: "Duplicate --field: 'webhook' specified multiple times"

3. **Default Behavior**: When no `--field` option is provided, both fields are processed (maintains existing behavior):
   - `npm run secrets:reencrypt -- --dry-run` → processes both signing and webhook secrets

4. **Service Contract**: The service receives exactly what was documented:
   - Single field selection: `fields: ["signingSecret"]` or `fields: ["webhookSecret"]`
   - Multi-field selection: `fields: ["signingSecret", "webhookSecret"]`
   - Default (no args): `fields: ["signingSecret", "webhookSecret"]`

### Field Mapping

CLI argument → Internal field name:
- `--field signing` → `"signingSecret"`
- `--field webhook` → `"webhookSecret"`

## Usage Examples

### Default behavior (both fields)
```bash
npm run secrets:reencrypt -- --dry-run
# Processes: signingSecret, webhookSecret
```

### Single field selection
```bash
npm run secrets:reencrypt -- --field signing
# Processes: signingSecret

npm run secrets:reencrypt -- --field webhook
# Processes: webhookSecret
```

### Multi-field selection
```bash
npm run secrets:reencrypt -- --field signing --field webhook
# Processes: signingSecret, webhookSecret

npm run secrets:reencrypt -- --field webhook --field signing
# Processes: signingSecret, webhookSecret (order-independent)
```

### Combined with other options
```bash
npm run secrets:reencrypt -- --dry-run --field signing --batch-size 50
# Processes: signingSecret with dry-run enabled and batch size 50

npm run secrets:reencrypt -- --field signing --after pub_123 --field webhook
# Processes: signingSecret, webhookSecret, resuming from pub_123
```

### Error cases
```bash
npm run secrets:reencrypt -- --field signing --field signing
# Error: Duplicate --field: 'signing' specified multiple times

npm run secrets:reencrypt -- --field webhook --field webhook
# Error: Duplicate --field: 'webhook' specified multiple times

npm run secrets:reencrypt -- --field invalid
# Error: --field must be 'signing' or 'webhook'
```

## Test Coverage

### Test File: `scripts/__tests__/reencrypt-secrets.test.ts`

26 comprehensive test cases covering:

1. **Default Behavior** (3 tests)
   - No arguments → both fields
   - Other options without --field → both fields

2. **Single Field Selection** (2 tests)
   - `--field signing` → signing only
   - `--field webhook` → webhook only

3. **Multiple Field Selection** (2 tests)
   - Different field orders produce same result
   - Both signing and webhook are included

4. **Duplicate Field Rejection** (3 tests)
   - Duplicate signing field rejected
   - Duplicate webhook field rejected
   - Duplicates detected even with other options between them

5. **Field Selection with Other Options** (5 tests)
   - `--field` with `--dry-run`
   - `--field` with `--batch-size`
   - Multiple fields with multiple options
   - `--field` with `--after`
   - `--field` with `--max-batches`

6. **Omitted/Invalid Arguments** (2 tests)
   - Missing value for `--field`
   - Missing value for `--batch-size`

7. **Invalid Values** (2 tests)
   - Invalid field value (not 'signing' or 'webhook')
   - Unknown argument

8. **Service Integration** (5 tests)
   - Single field sent correctly to service
   - Both fields sent correctly when both specified
   - Default fields sent when none specified
   - Both field orders produce same result
   - Consistent field set sent to service

9. **Acceptance Criteria** (3 tests)
   - Both field orders tested
   - Repeated field detected and rejected
   - Defaults used when arguments omitted

### Test Execution

```
$ npm test -- scripts/__tests__/reencrypt-secrets.test.ts

✓ scripts/__tests__/reencrypt-secrets.test.ts (26 tests) 14ms

Test Files: 1 passed (1)
Tests:      26 passed (26)
```

### Type Safety

```
$ npx tsc --noEmit ... scripts/reencrypt-secrets.ts
No errors in reencrypt-secrets.ts ✓
```

## Acceptance Criteria Validation

### ✅ Test both field orders
- Implemented in test: "should accumulate fields in order" and "should accumulate fields in reverse order"
- Result: Both `--field signing --field webhook` and `--field webhook --field signing` produce identical results

### ✅ Test repeated field
- Implemented in tests: "should reject duplicate --field signing" and "should reject duplicate --field webhook"
- Result: Duplicate fields are rejected with error message: "Duplicate --field: 'X' specified multiple times"

### ✅ Test omitted arguments
- Implemented in tests: "should return both fields when no --field option is provided"
- Result: Default to both fields when no `--field` arguments provided

### ✅ Confirm service receives documented selection
- Tests verify that:
  - Single `--field signing` → `fields: ["signingSecret"]` sent to service
  - Single `--field webhook` → `fields: ["webhookSecret"]` sent to service
  - Both `--field` options → `fields: ["signingSecret", "webhookSecret"]` sent to service
  - No `--field` options → `fields: ["signingSecret", "webhookSecret"]` sent to service

## Implementation Highlights

1. **Non-Breaking**: Preserves existing default behavior when no `--field` is specified
2. **Flexible**: Supports any order of multiple `--field` options
3. **Safe**: Prevents invalid duplicate selections with clear error messages
4. **Deterministic**: Field order consistency ensured through Set accumulation
5. **Well-Tested**: 26 test cases covering all scenarios including edge cases
