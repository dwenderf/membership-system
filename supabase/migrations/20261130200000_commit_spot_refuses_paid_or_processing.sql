-- commit_registration_spot: refuse when the caller's registration is already paid or processing.
--
-- The browser calls this just before it submits a payment, when the row should still be
-- 'awaiting_payment'. A 'paid' or 'processing' row means another checkout (for example a stale
-- second tab) already completed or submitted a payment for this registration, so letting this
-- one go ahead would charge the user twice. Replaces the function from 20261130180000;
-- no schema change, nothing destructive, safe to apply early.

CREATE OR REPLACE FUNCTION public.commit_registration_spot(
  p_user_id uuid,
  p_registration_id uuid,
  p_category_id uuid,
  p_hold_seconds integer DEFAULT 900
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_max integer;
  v_count integer;
  v_row_id uuid;
  v_status text;
  v_expires_at timestamptz;
  v_new_expires timestamptz := now() + make_interval(secs => p_hold_seconds);
BEGIN
  SELECT max_capacity INTO v_max
  FROM registration_categories
  WHERE id = p_category_id AND registration_id = p_registration_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  -- A completed or in-flight payment for this registration: never let a second one start.
  IF EXISTS (
    SELECT 1 FROM user_registrations
    WHERE user_id = p_user_id AND registration_id = p_registration_id AND payment_status = 'paid'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_paid');
  END IF;

  IF EXISTS (
    SELECT 1 FROM user_registrations
    WHERE user_id = p_user_id AND registration_id = p_registration_id AND payment_status = 'processing'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'processing');
  END IF;

  SELECT id, payment_status, reservation_expires_at
  INTO v_row_id, v_status, v_expires_at
  FROM user_registrations
  WHERE user_id = p_user_id
    AND registration_id = p_registration_id
    AND registration_category_id = p_category_id
    AND payment_status = 'awaiting_payment'
  ORDER BY created_at DESC
  LIMIT 1;

  IF v_row_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'no_reservation');
  END IF;

  -- Hold lapsed: only re-take it if the spot is still free.
  IF v_expires_at IS NULL OR v_expires_at <= now() THEN
    IF v_max IS NOT NULL THEN
      SELECT count(*) INTO v_count
      FROM user_registrations
      WHERE registration_category_id = p_category_id
        AND user_id <> p_user_id
        AND (payment_status IN ('paid', 'processing')
             OR (payment_status = 'awaiting_payment' AND reservation_expires_at > now()));

      IF v_count >= v_max THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'full');
      END IF;
    END IF;
  END IF;

  UPDATE user_registrations
  SET reservation_expires_at = GREATEST(COALESCE(reservation_expires_at, v_new_expires), v_new_expires)
  WHERE id = v_row_id;

  RETURN jsonb_build_object('ok', true, 'reservation_id', v_row_id, 'expires_at', v_new_expires);
END;
$$;
