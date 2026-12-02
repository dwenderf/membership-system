-- Wrap auth.uid(), auth.role() and current_setting() in RLS policies as (SELECT ...).
--
-- Fixes the Supabase performance advisor lint `auth_rls_initplan` (71 policies on prod).
-- A bare auth.uid() in a policy can be re-evaluated for every row; (SELECT auth.uid())
-- makes Postgres evaluate it once per statement. The result is identical, it is only
-- evaluated less often.
--
-- Nothing destructive, no schema change, safe to apply early:
--   * Rewrites policies in place with ALTER POLICY, so each keeps its name, command and
--     roles and there is never a moment without the policy.
--   * Discovers the policies from pg_policies instead of listing them, so it works on any
--     database whatever drift it has, and does nothing for a policy that is already wrapped
--     (re-runnable).
--   * Checks its own work: after each ALTER POLICY it undoes the wrapping on the new
--     definition and requires an exact match with the old one. Any mismatch raises and the
--     whole migration rolls back, so a policy can never silently change meaning.
--
-- Not touched: multiple_permissive_policies (merging policies changes who can access what).

DO $$
DECLARE
  call_pattern constant text := '(auth\.(uid|role)\(\)|current_setting\([^()]*\))';
  pol record;
  new_qual text;
  new_check text;
  clauses text;
  after_qual text;
  after_check text;
  fixed int := 0;
BEGIN
  FOR pol IN
    SELECT tablename, policyname, qual, with_check
    FROM pg_policies
    WHERE schemaname = 'public'
    ORDER BY tablename, policyname
  LOOP
    -- (?<!SELECT ) skips a call that is already wrapped: Postgres prints a wrapped call as
    -- "( SELECT auth.uid() AS uid)".
    new_qual := regexp_replace(pol.qual, '(?<!SELECT )' || call_pattern, '(SELECT \1)', 'g');
    new_check := regexp_replace(pol.with_check, '(?<!SELECT )' || call_pattern, '(SELECT \1)', 'g');

    CONTINUE WHEN new_qual IS NOT DISTINCT FROM pol.qual
              AND new_check IS NOT DISTINCT FROM pol.with_check;

    clauses := '';
    IF new_qual IS NOT NULL THEN
      clauses := clauses || format(' USING (%s)', new_qual);
    END IF;
    IF new_check IS NOT NULL THEN
      clauses := clauses || format(' WITH CHECK (%s)', new_check);
    END IF;

    EXECUTE format('ALTER POLICY %I ON public.%I%s', pol.policyname, pol.tablename, clauses);

    SELECT p.qual, p.with_check INTO after_qual, after_check
    FROM pg_policies p
    WHERE p.schemaname = 'public' AND p.tablename = pol.tablename AND p.policyname = pol.policyname;

    after_qual := regexp_replace(after_qual, '\(\s*SELECT ' || call_pattern || ' AS \w+\)', '\1', 'g');
    after_check := regexp_replace(after_check, '\(\s*SELECT ' || call_pattern || ' AS \w+\)', '\1', 'g');

    IF after_qual IS DISTINCT FROM pol.qual OR after_check IS DISTINCT FROM pol.with_check THEN
      RAISE EXCEPTION 'Policy % on % changed meaning when wrapped: USING % -> %, WITH CHECK % -> %',
        pol.policyname, pol.tablename, pol.qual, after_qual, pol.with_check, after_check;
    END IF;

    fixed := fixed + 1;
  END LOOP;

  RAISE NOTICE 'Wrapped auth calls in % policies', fixed;
END
$$;
