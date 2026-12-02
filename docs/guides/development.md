# Development Guidelines

This document outlines development standards and best practices for the Hockey Association Membership System.

## 📋 Table of Contents

- [Logging Standards](#logging-standards)
- [Database Access Patterns](#database-access-patterns)
- [Code Organization](#code-organization)
  - [Date and Time Formatting](#date-and-time-formatting)
- [Error Handling](#error-handling)
- [Security Guidelines](#security-guidelines)
- [Git Practices](#git-practices)
- [Testing Standards](#testing-standards)
- [Performance Considerations](#performance-considerations)

## 🪵 Logging Standards

### ✅ Preferred: Structured Logging
**`console.log` is for temporary scratch debugging only — the centralized logger is required for anything audit-worthy**

`console.log` (and `console.debug`) are fine while actively working a dev/feature cycle, but must be removed before committing — CI enforces this (a `console.*` left in committed code fails the build, not just a lint warning). They aren't captured to `logs/`, the admin log viewer, or Sentry, so anything left behind is invisible once the code ships.

Use the centralized logger for anything audit-worthy — warnings, errors, and other notable events. Apply this especially carefully in billing/financial-accounting code (Stripe payment/webhook handling, Xero sync, invoicing) and anything immediately upstream or downstream of it, since that's where dropped signal is most costly.

```typescript
// ✅ GOOD: Structured logging with categorization
import { logger } from '@/lib/logging/logger'

logger.logPaymentProcessing(
  'payment-completed',
  'Payment successfully processed',
  { paymentId, amount, userId }
)

// ❌ AVOID: Raw console logging
console.log('Payment completed:', paymentId)
```

### Logger Categories
Use appropriate categories for different types of operations:

- `payment-processing`: Payment flows, Stripe operations, financial transactions
- `xero-sync`: Xero API operations, accounting synchronization
- `batch-processing`: Background jobs, scheduled tasks, bulk operations
- `service-management`: Service startup/shutdown, background services
- `admin-action`: Admin interface operations, user management
- `system`: Server lifecycle, errors, infrastructure events

### Log Levels
- `debug`: Development debugging information
- `info`: Normal operational messages (default)
- `warn`: Warning conditions that should be monitored
- `error`: Error conditions requiring attention

### When console.log Is Still Acceptable in Committed Code
- **Edge Runtime**: serverless environments without file system access
- **Circular Logging Prevention**: avoiding infinite loops inside the logger's own error handling (see `reportToSentry` in `src/lib/logging/logger.ts`, and the same pattern in `src/lib/xero/client.ts`'s `logXeroSync` helper)
- **CLI tooling**: one-off scripts under `scripts/` that print to stdout for a human running them, not for structured log capture

Everything else — including any `console.log` left from debugging — must be deleted before commit or converted to a `logger.*` call. The `no-console` ESLint rule enforces this as a build failure, not just a warning; a genuinely new exception needs a targeted `eslint-disable-next-line no-console` with a reason comment, not a suppressed or widened rule.

## 🗃️ Database Migrations

### Migration File Location
All database migrations are stored in:
```
supabase/migrations/
```

### Migration Naming Convention
Use the Supabase CLI's format — a 14-digit UTC timestamp, an underscore, then a
descriptive name:
```
YYYYMMDDHHMMSS_descriptive_action_name.sql
```

**Examples:**
```
20260713143000_add_user_tags_column.sql
20260713143500_fix_payment_rls_policies.sql
20260714090000_refactor_membership_pricing.sql
20260714091500_enhance_xero_integration.sql
```

### Naming Guidelines

**Timestamp**: Always `YYYYMMDDHHMMSS`, in UTC
- Use the time you create the migration
- Anything else (for example the old `YYYY-MM-DD-name.sql` style) is silently
  ignored by `supabase db push` and `supabase migration list` — the CLI reports
  "up to date" against a database that has had nothing applied
- Migrations run in filename order, which the timestamp keeps chronological

**Action Verbs**: Use clear, specific action verbs
- `add-` - Adding new tables, columns, indexes
- `fix-` - Fixing bugs, policies, constraints  
- `refactor-` - Restructuring existing schema
- `enhance-` - Improving existing functionality
- `remove-` - Dropping tables, columns, features
- `update-` - Modifying existing data or schema

**Description**: Be specific and concise
- ✅ `add-payment-foreign-keys.sql` 
- ✅ `fix-admin-rls-policies.sql`
- ✅ `refactor-membership-pricing-model.sql`
- ❌ `update-database.sql` (too vague)
- ❌ `fix-stuff.sql` (not descriptive)

### Migration Content Structure
```sql
-- Migration: Brief description of what this migration does
-- Date: YYYY-MM-DD
-- Author: Your Name

-- Add helpful comments explaining the business logic
-- Especially for complex changes or policy updates

BEGIN;

-- Your migration SQL here
-- Use transactions to ensure atomicity

COMMIT;
```

### Migration Best Practices

**Always Include Rollback Instructions**
```sql
-- To rollback this migration:
-- DROP TABLE IF EXISTS new_table;
-- ALTER TABLE existing_table DROP COLUMN IF EXISTS new_column;
```

**Test Migrations Thoroughly**
- Test on development database first
- Verify data integrity after migration
- Check that RLS policies work correctly
- Ensure application functionality remains intact

**Breaking Changes**
- Document any breaking changes in the migration file
- Update TypeScript types if schema changes affect them
- Coordinate with team before applying breaking migrations

### Grants for new tables, views and sequences

Supabase no longer grants `anon` / `authenticated` / `service_role` anything on
new objects in `public` (since 2026-10-30). Every migration that creates a table,
view or sequence must include an explicit, least-privilege `GRANT` next to
`ENABLE ROW LEVEL SECURITY` and the policies, or the first query fails with
`42501` before RLS runs. New functions need an explicit
`GRANT EXECUTE ... TO service_role` and a `REVOKE EXECUTE ... FROM PUBLIC` (PostgreSQL
grants PUBLIC EXECUTE by default, so `anon` can call a new function until it is
revoked). `npm run migrations:lint` enforces the table/view/sequence grants, and warns if
`TRUNCATE`, `REFERENCES`, `TRIGGER` or `MAINTAIN` is granted to `anon`/`authenticated` again
(they were revoked, on existing tables and in the `postgres` default privileges, by
`20261102180000_...`; RLS does not gate them). `npm run schema:verify` fails if a rebuild
leaves any of them on a table, view or default ACL. Details and an
example: AGENTS.md, "Grants on new tables, views and sequences".

### RLS (Row Level Security) Migrations
When creating or modifying RLS policies:

```sql
-- Enable RLS on new tables
ALTER TABLE table_name ENABLE ROW LEVEL SECURITY;

-- Create policies with descriptive names. Always write auth.uid() (and auth.role(),
-- current_setting()) as (SELECT auth.uid()): a bare call can be re-evaluated for every
-- row, and the Supabase advisor flags it as auth_rls_initplan.
CREATE POLICY "Users can read their own data" ON table_name
  FOR SELECT USING ((SELECT auth.uid()) = user_id);

CREATE POLICY "Admins can manage all data" ON table_name
  FOR ALL USING (
    EXISTS (
      SELECT 1 FROM users 
      WHERE users.id = (SELECT auth.uid())
      AND users.is_admin = true
    )
  );
```

### Common Migration Patterns

**Adding Foreign Keys:**
```sql
-- Add foreign key with proper constraint naming
ALTER TABLE child_table 
ADD CONSTRAINT fk_child_parent 
FOREIGN KEY (parent_id) REFERENCES parent_table(id);
```

**Adding Indexes for Performance:**
```sql
-- Add index with descriptive name
CREATE INDEX idx_payments_user_status 
ON payments(user_id, status) 
WHERE status IN ('pending', 'completed');
```

**Adding Enum Values:**
```sql
-- Add new enum values (PostgreSQL-safe way)
ALTER TYPE payment_status_enum ADD VALUE 'refund_pending';
```

### Schema.sql Maintenance
- `supabase/schema.sql` is the current state of the database, and is what a
  fresh Supabase project is bootstrapped from
- Don't edit it directly — it's generated by concatenating `supabase/migrations/`
  in filename order
- After adding a migration, run `npm run schema:build` and commit the result;
  `npm run schema:check` fails if the two have drifted
- The migration history was collapsed into `20260907000000_baseline_schema.sql`
  on 2026-09-07 (a snapshot of production); the 140 dated files that preceded it
  live in git history

## 🗄️ Database Access Patterns

### ✅ Preferred: API-First Architecture
**Route database operations through Next.js API endpoints**

```typescript
// ✅ GOOD: API route handling business logic
// /api/registrations/route.ts
export async function POST(request: NextRequest) {
  const supabase = createAdminClient()
  // Complex business logic, validation, authorization
  const result = await supabase.from('registrations').insert(data)
  return NextResponse.json(result)
}

// Client component
const response = await fetch('/api/registrations', {
  method: 'POST',
  body: JSON.stringify(registrationData)
})
```

### When to Use API Routes
- ✅ Complex business logic operations
- ✅ Multi-table transactions
- ✅ Admin operations requiring authorization
- ✅ Payment processing and financial operations
- ✅ Data validation and transformation
- ✅ Operations requiring server-side security

### When Direct Client Queries Are Acceptable
- Simple, read-only operations for public data
- Real-time subscriptions for UI updates
- Basic user profile updates with proper RLS policies

```typescript
// ✅ ACCEPTABLE: Simple read-only with RLS protection
const { data: profile } = await supabase
  .from('users')
  .select('first_name, last_name')
  .eq('id', user.id)
  .single()
```

## 🏗️ Code Organization

### File Structure
```
src/
├── __tests__/             # Jest test suites
├── app/                   # Next.js app router pages and API routes
├── components/            # Reusable UI components
├── config/                # App configuration
├── contexts/              # React context providers
├── lib/                   # Business logic and utilities
│   ├── email/             # Loops transactional email integration
│   ├── logging/           # Centralized logging system
│   ├── services/          # Payment, registration, and waitlist services
│   ├── stripe/            # Stripe client configuration
│   ├── supabase/          # Database client configuration
│   ├── utils/             # Shared helper utilities
│   └── xero/              # Xero accounting integration
├── test-helpers/          # Shared test utilities
└── types/                 # TypeScript type definitions
scripts/                   # Dev/admin scripts (flat mix of .sql/.js/.sh files, plus README.md)
├── debug/                 # Debugging and troubleshooting scripts
└── tests/                 # Feature testing scripts
docs/                      # Project documentation
├── architecture/          # System design and database docs
├── guides/                # Developer guides (this file)
├── testing/               # Testing guides
└── troubleshooting/       # Incident and troubleshooting write-ups
logs/                      # Generated log files (gitignored, repo root)
```

### Import Organization
Order imports consistently:
```typescript
// 1. React/Next.js imports
import { useState, useEffect } from 'react'
import { NextRequest, NextResponse } from 'next/server'

// 2. Third-party libraries
import { XeroClient } from 'xero-node'

// 3. Internal utilities and types
import { createClient } from '@/lib/supabase/server'
import { logger } from '@/lib/logging/logger'
import { Database } from '@/types/database'

// 4. Local components (for component files)
import { PaymentForm } from './PaymentForm'
```

### Naming Conventions
- **Files**: kebab-case (`payment-processor.ts`)
- **Components**: PascalCase (`PaymentForm.tsx`)
- **Functions**: camelCase (`processPayment`)
- **Constants**: SCREAMING_SNAKE_CASE (`MAX_RETRY_ATTEMPTS`)
- **Types/Interfaces**: PascalCase (`PaymentData`, `UserProfile`)

### Date and Time Formatting

**⚠️ CRITICAL: Never use `.toLocaleDateString()` or `.toLocaleTimeString()` directly**

Always use the centralized date utilities from `@/lib/date-utils` to ensure consistent timezone display across the entire application.

```typescript
// ✅ GOOD: Centralized timezone-aware utilities
import { formatDate, formatTime, formatDateTime } from '@/lib/date-utils'

// Display date only
const displayDate = formatDate(invoice.created_at)  // "10/23/2025"

// Display time only
const displayTime = formatTime(invoice.created_at)  // "2:11 PM"

// Display both date and time
const displayDateTime = formatDateTime(invoice.created_at)  // "10/23/2025 at 2:11 PM"

// ❌ WRONG: Direct browser/server timezone formatting
const badDate = new Date(invoice.created_at).toLocaleDateString()  // Uses server/browser timezone
const badTime = new Date(invoice.created_at).toLocaleTimeString()  // Inconsistent across environments
```

**Why this matters:**
- **Server components** render in server timezone (often UTC on Vercel), not user timezone
- **Client components** render in user's browser timezone, creating inconsistency
- **Centralized utilities** ensure all users see times in the configured app timezone (defaults to `America/New_York`)
- **Consistent experience** for all users regardless of location or server location

**Configuration:**
The app timezone is configured via the `NEXT_PUBLIC_APP_TIMEZONE` environment variable (defaults to `America/New_York`).

**Special cases:**
- For date-only fields (like `YYYY-MM-DD` strings), use `formatDateString()` to avoid timezone conversion issues
- For NY-specific formatting in emails, use `toNYDateString()` helper function

## ⚠️ Error Handling

### Structured Error Responses
```typescript
// ✅ GOOD: Consistent API error responses
export async function POST(request: NextRequest) {
  try {
    // Business logic
    return NextResponse.json({ success: true, data: result })
  } catch (error) {
    logger.error(
      'payment-processing',
      'payment-creation-failed',
      'Failed to create payment intent',
      { 
        error: error instanceof Error ? error.message : String(error),
        userId,
        amount
      }
    )
    
    return NextResponse.json(
      { error: 'Failed to process payment' },
      { status: 500 }
    )
  }
}
```

### Error Context
Always provide relevant context in error logs:
- User ID (when available)
- Operation details (amount, IDs, etc.)
- Request context (IP, user agent for security events)
- Stack traces for unexpected errors

### User-Facing Error Messages
- **Never expose internal errors** to users
- **Provide actionable guidance** when possible
- **Use consistent error format** across the application

## 🔐 Security Guidelines

### Authentication & Authorization
```typescript
// ✅ GOOD: Verify authentication and authorization
export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const { data: { user }, error } = await supabase.auth.getUser()
  
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  
  // Additional admin check if needed
  const { data: userRecord } = await supabase
    .from('users')
    .select('is_admin')
    .eq('id', user.id)
    .single()
    
  if (!userRecord?.is_admin) {
    return NextResponse.json({ error: 'Admin access required' }, { status: 403 })
  }
}
```

### Data Validation
- **Validate all inputs** on both client and server
- **Use TypeScript types** for compile-time validation
- **Sanitize data** before database operations
- **Implement rate limiting** for sensitive operations

### Sensitive Data
- **Never log passwords, tokens, or payment details**
- **Use environment variables** for secrets
- **Implement proper RLS policies** in Supabase
- **Audit sensitive operations** with proper logging

## 📝 Git Practices

### Commit Messages
Subjects are written in the imperative mood as plain prose. This repo does
**not** use conventional-commit prefixes (`type(scope):`).

Two shapes are in use:

```
Fix #266: make Xero client init lazy instead of module-scope
```
Use `Fix #N: <description>` when the commit closes a GitHub issue, so the
issue is linked and closed automatically on merge.

```
Remove dead failed-email retry step from email-sync cron
```
Use a plain imperative subject for everything else.

The body explains what changed and why, with bullets for specific changes:

```
Fix #266: make Xero client init lazy instead of module-scope

The module-scope env check ran at import time, so importing this module
transitively crashed onboarding when Xero wasn't configured.

- Move the env check into getXeroClient()
- Cache the singleton on first call

🤖 Generated with [Claude Code](https://claude.ai/code)

Co-Authored-By: Claude <noreply@anthropic.com>
```

Commits authored through Claude Code carry the attribution trailers above;
Claude Code adds them automatically, so you don't need to write them by hand.

### Branch Naming
Most branches are created by Claude Code and follow `claude/<short-slug>`,
sometimes with a generated suffix:

```
claude/xero-client-lazy-init
claude/development-md-doc-sync
claude/issue-243-final-piece-6d41d6
```

Automated dependency branches come from Dependabot as
`dependabot/npm_and_yarn/<group>`. `.github/dependabot.yml` points them at
`development` (not `main`), so they go through the same feature branch ->
`development` -> `main` path as everything else.

If you're branching by hand, a short descriptive slug is enough — match the
change, not a fixed prefix taxonomy.

### Pull Requests
Work lands on `development` through pull requests from a feature branch,
squash-merged. `development` is then promoted into `main` with a PR merged as a
regular merge commit (`Merge pull request #N from nycpha/development`). Neither
branch accepts direct pushes. Reference the issue the PR closes in the
description, and repeat the closing keyword in the promotion PR so the issue
closes (see AGENTS.md "Git workflow").

### Pre-Commit Checklist
- [ ] Remove any console.log debugging statements
- [ ] Ensure proper error handling and logging
- [ ] Verify TypeScript compilation
- [ ] Test critical user flows
- [ ] Update documentation if needed

## 🧪 Testing Standards

### API Route Testing
```typescript
// Test critical business logic paths
describe('/api/payments', () => {
  it('should create payment intent with valid data', async () => {
    // Test implementation
  })
  
  it('should reject invalid payment amounts', async () => {
    // Test validation
  })
})
```

### Integration Testing Priorities
1. **Payment flows** (highest priority)
2. **User registration flows**
3. **Admin operations**
4. **Authentication flows**

## ⚡ Performance Considerations

### Database Queries
```typescript
// ✅ GOOD: Specific field selection
const { data } = await supabase
  .from('users')
  .select('id, first_name, last_name, email')
  .eq('id', userId)

// ❌ AVOID: SELECT * queries
const { data } = await supabase
  .from('users')
  .select('*')
  .eq('id', userId)
```

### API Response Optimization
- **Return only necessary data** to clients
- **Implement pagination** for large datasets
- **Use appropriate HTTP status codes**
- **Cache static or semi-static data** when appropriate

### Client-Side Performance
- **Minimize re-renders** with proper dependency arrays
- **Use React.memo** for expensive components
- **Implement loading states** for better UX
- **Optimize images** and static assets

## 🔄 Code Review Guidelines

### Review Checklist
- [ ] **Security**: Proper authentication and input validation
- [ ] **Logging**: Appropriate use of structured logging
- [ ] **Error Handling**: Comprehensive error management
- [ ] **Performance**: Efficient database queries and API calls
- [ ] **Consistency**: Follows established patterns and conventions
- [ ] **Documentation**: Code is self-documenting or properly commented

### Review Priorities
1. **Security vulnerabilities** (blocking)
2. **Data integrity issues** (blocking)
3. **Performance regressions** (high priority)
4. **Code style violations** (low priority)

## 📚 Documentation Standards

### Code Documentation
```typescript
/**
 * Process a completed payment and update related records
 * 
 * @param paymentIntentId - Stripe payment intent ID
 * @param userId - User who made the payment
 * @returns Promise resolving to payment processing result
 */
async function processCompletedPayment(
  paymentIntentId: string, 
  userId: string
): Promise<PaymentResult> {
  // Implementation
}
```

### API Documentation
Document API endpoints with:
- **Purpose and business logic**
- **Required authentication/authorization**
- **Request/response schemas**
- **Error conditions and responses**

### README Updates
- Keep deployment instructions current
- Document environment variable requirements
- Include troubleshooting guides for common issues
- Maintain dependency version requirements

---

## 🎯 Key Principles Summary

1. **Security First**: Always validate, authorize, and sanitize
2. **Observability**: Use structured logging for better monitoring
3. **API-First**: Route complex operations through API endpoints
4. **Type Safety**: Leverage TypeScript for compile-time validation
5. **User Experience**: Provide clear feedback and error messages
6. **Performance**: Optimize database queries and API responses
7. **Maintainability**: Write self-documenting, consistent code

---

*Last updated: September 7, 2026*
*This document should be updated as new patterns and practices are established.*