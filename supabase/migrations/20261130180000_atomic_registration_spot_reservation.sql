-- Atomic capacity reservation for registrations.
--
-- Before this, the app counted spots and then inserted a reservation in two
-- separate statements, so concurrent checkouts could both pass the check. These
-- functions lock the registration_categories row, so the count and the write
-- cannot interleave.
--
--   reserve_registration_spot: take (or refresh) the caller's 5-minute hold.
--   commit_registration_spot:  called just before the user submits payment; extends
--                              the hold, or re-takes it if it lapsed and room remains.
--
-- Counted against capacity: paid, processing, and awaiting_payment whose
-- reservation_expires_at is still in the future. Nothing destructive; safe to apply early.

CREATE OR REPLACE FUNCTION public.reserve_registration_spot(
  p_user_id uuid,
  p_registration_id uuid,
  p_category_id uuid,
  p_registration_fee integer,
  p_amount_paid integer,
  p_presale_code text,
  p_hold_seconds integer DEFAULT 300
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_max integer;
  v_count integer;
  v_row_id uuid;
  v_expires timestamptz := now() + make_interval(secs => p_hold_seconds);
BEGIN
  SELECT max_capacity INTO v_max
  FROM registration_categories
  WHERE id = p_category_id AND registration_id = p_registration_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  IF EXISTS (
    SELECT 1 FROM user_registrations
    WHERE user_id = p_user_id AND registration_id = p_registration_id AND payment_status = 'paid'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_paid');
  END IF;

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

  SELECT id INTO v_row_id
  FROM user_registrations
  WHERE user_id = p_user_id
    AND registration_id = p_registration_id
    AND payment_status IN ('awaiting_payment', 'failed', 'expired')
  ORDER BY created_at DESC
  LIMIT 1;

  IF v_row_id IS NOT NULL THEN
    UPDATE user_registrations
    SET payment_status = 'awaiting_payment',
        reservation_expires_at = v_expires,
        registration_category_id = p_category_id,
        registration_fee = p_registration_fee,
        amount_paid = p_amount_paid,
        presale_code_used = p_presale_code,
        stripe_payment_intent_id = NULL,
        registered_at = NULL
    WHERE id = v_row_id;
  ELSE
    INSERT INTO user_registrations (
      user_id, registration_id, registration_category_id, payment_status,
      reservation_expires_at, registration_fee, amount_paid, presale_code_used
    ) VALUES (
      p_user_id, p_registration_id, p_category_id, 'awaiting_payment',
      v_expires, p_registration_fee, p_amount_paid, p_presale_code
    ) RETURNING id INTO v_row_id;
  END IF;

  RETURN jsonb_build_object('ok', true, 'reservation_id', v_row_id, 'expires_at', v_expires);
END;
$$;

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

  SELECT id, payment_status, reservation_expires_at
  INTO v_row_id, v_status, v_expires_at
  FROM user_registrations
  WHERE user_id = p_user_id
    AND registration_id = p_registration_id
    AND registration_category_id = p_category_id
    AND payment_status IN ('awaiting_payment', 'processing', 'paid')
  ORDER BY created_at DESC
  LIMIT 1;

  IF v_row_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'no_reservation');
  END IF;

  -- Already committed or complete: nothing to extend.
  IF v_status IN ('processing', 'paid') THEN
    RETURN jsonb_build_object('ok', true, 'reservation_id', v_row_id);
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

REVOKE EXECUTE ON FUNCTION public.reserve_registration_spot(uuid, uuid, uuid, integer, integer, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_registration_spot(uuid, uuid, uuid, integer, integer, text, integer) TO service_role;
REVOKE EXECUTE ON FUNCTION public.commit_registration_spot(uuid, uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_registration_spot(uuid, uuid, uuid, integer) TO service_role;
