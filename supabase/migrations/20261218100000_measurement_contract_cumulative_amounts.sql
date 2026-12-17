-- Contracted cents are distributed over the cumulative physical progress.
-- Period amounts are differences between cumulative amounts, including any
-- frozen fiscal boundary, and do not depend on the number of instalments.
CREATE OR REPLACE FUNCTION public.measurement_contract_amount(
  quantity numeric, contracted numeric, total numeric, unit_price numeric
) RETURNS numeric LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
  SELECT CASE
    WHEN contracted <= 0 THEN public.measurement_money(unit_price * quantity)
    WHEN quantity >= contracted - 0.00000001
      THEN total + public.measurement_money(unit_price * greatest(0, quantity - contracted))
    WHEN total = public.measurement_money(unit_price * contracted)
      THEN public.measurement_money(unit_price * quantity)
    ELSE public.measurement_money(total * quantity / contracted)
  END;
$$;
REVOKE ALL ON FUNCTION public.measurement_contract_amount(numeric,numeric,numeric,numeric) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.measurement_fiscal_line_rows(w jsonb, period jsonb)
RETURNS SETOF jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  s jsonb; q numeric; prior numeric; accum numeric; balance numeric;
  u numeric; ub numeric; tc numeric; tn numeric; f jsonb;
  current_quantities jsonb;
  prior_quantities jsonb;
  active_adjustments jsonb;
  original_service jsonb; previous_period jsonb; previous_lines jsonb;
  previous_service jsonb; frozen_financial jsonb;
  previous_quantity numeric; previous_tc numeric; previous_tn numeric;
  x numeric; xn numeric; px numeric; pxn numeric;
BEGIN
  SELECT p INTO previous_period FROM jsonb_array_elements(w->'periods') p
  WHERE (p->>'number')::integer < (period->>'number')::integer
  ORDER BY (p->>'number')::integer DESC LIMIT 1;
  IF previous_period->>'status'='approved' THEN
    SELECT jsonb_object_agg(line->'service'->>'id',line->'financial') INTO previous_lines
    FROM jsonb_array_elements(previous_period->'frozen') line;
  END IF;
  SELECT coalesce(jsonb_object_agg(service_id, quantity),'{}'::jsonb)
    INTO current_quantities
  FROM (
    SELECT e.value->>'serviceId' AS service_id,
      sum(public.measurement_detail_quantity(e.value->'rows')) AS quantity
    FROM jsonb_array_elements(w->'entries') AS e(value)
    -- Malformed entries without a service cannot contribute to a fiscal
    -- line; the workspace validator reports their actual linkage error.
    WHERE e.value->>'measurementId'=period->>'id'
      AND e.value->>'serviceId' IS NOT NULL
    GROUP BY e.value->>'serviceId'
  ) AS quantities
  WHERE service_id IS NOT NULL;

  WITH previous_periods AS MATERIALIZED (
    SELECT p.value AS period_value
    FROM jsonb_array_elements(w->'periods') AS p(value)
    WHERE (p.value->>'number')::int < (period->>'number')::int
  ), previous_lines AS (
    -- Approved periods use their fiscal snapshot, even if a historical entry
    -- differs. All other periods use their editable detail rows.
    SELECT line.value->'service'->>'id' AS service_id,
      (line.value->>'qty')::numeric AS quantity
    FROM previous_periods AS p
    CROSS JOIN LATERAL jsonb_array_elements(p.period_value->'frozen') AS line(value)
    WHERE p.period_value->>'status'='approved' AND p.period_value ? 'frozen'
      AND line.value->'service'->>'id' IS NOT NULL
    UNION ALL
    SELECT e.value->>'serviceId' AS service_id,
      public.measurement_detail_quantity(e.value->'rows') AS quantity
    FROM jsonb_array_elements(w->'entries') AS e(value)
    JOIN previous_periods AS p
      ON p.period_value->>'id'=e.value->>'measurementId'
    WHERE NOT (p.period_value->>'status'='approved' AND p.period_value ? 'frozen')
      AND e.value->>'serviceId' IS NOT NULL
    UNION ALL
    SELECT glosa.key AS service_id, glosa.value::numeric AS quantity
    FROM previous_periods p
    CROSS JOIN LATERAL jsonb_each_text(p.period_value->'bulletin'->'itemGlosas') glosa
    WHERE NOT (p.period_value->>'status'='approved' AND p.period_value ? 'frozen')
  )
  SELECT coalesce(jsonb_object_agg(service_id, quantity),'{}'::jsonb)
    INTO prior_quantities
  FROM (
    SELECT service_id, sum(quantity) AS quantity
    FROM previous_lines GROUP BY service_id
  ) AS quantities
  WHERE service_id IS NOT NULL;

  FOR s IN SELECT value FROM jsonb_array_elements(w->'services')
    WHERE (value->>'availableFromNumber')::int <= (period->>'number')::int LOOP
    original_service:=s;
    s:=public.measurement_service_for_period(s,(period->>'number')::int);
    q:=coalesce((current_quantities->>(s->>'id'))::numeric,0)
      + coalesce((period->'bulletin'->'itemGlosas'->>(s->>'id'))::numeric,0);
    prior:=coalesce((prior_quantities->>(s->>'id'))::numeric,0);
    accum:=q+prior; balance:=greatest(0,(s->>'contracted')::numeric-accum);
    u:=public.measurement_money((s->>'priceNoBDI')::numeric);
    ub:=public.measurement_money(u*(1+(s->>'bdi')::numeric/100));
    SELECT jsonb_agg(a.value ORDER BY a.ord) INTO active_adjustments
    FROM jsonb_array_elements(s->'additiveAdjustments') WITH ORDINALITY a(value,ord)
    WHERE (a.value->>'firstNumber')::int <= (period->>'number')::int;
    tc:=public.measurement_contract_total_for_period(s,(period->>'number')::int,
      CASE WHEN active_adjustments IS NOT NULL OR (s->>'importedPrice')::boolean THEN (s->>'priceWithBDI')::numeric ELSE ub END,'valueDeltaWithBDI');
    tn:=public.measurement_contract_total_for_period(s,(period->>'number')::int,
      CASE WHEN active_adjustments IS NOT NULL OR (s->>'importedPrice')::boolean THEN (s->>'priceNoBDI')::numeric ELSE u END,'valueDeltaNoBDI');
    previous_quantity:=(s->>'contracted')::numeric;
    previous_tc:=tc;
    previous_tn:=tn;
    IF previous_period IS NOT NULL AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(active_adjustments) a
      WHERE (a->>'firstNumber')::integer > (previous_period->>'number')::integer
    ) THEN
      previous_service:=public.measurement_service_for_period(original_service,(previous_period->>'number')::integer);
      previous_quantity:=(previous_service->>'contracted')::numeric;
      previous_tc:=public.measurement_contract_total_for_period(previous_service,(previous_period->>'number')::integer,
        CASE WHEN (s->>'importedPrice')::boolean OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(active_adjustments) a
          WHERE (a->>'firstNumber')::integer <= (previous_period->>'number')::integer
        ) THEN (s->>'priceWithBDI')::numeric ELSE ub END,'valueDeltaWithBDI');
      previous_tn:=public.measurement_contract_total_for_period(previous_service,(previous_period->>'number')::integer,
        CASE WHEN (s->>'importedPrice')::boolean OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(active_adjustments) a
          WHERE (a->>'firstNumber')::integer <= (previous_period->>'number')::integer
        ) THEN (s->>'priceNoBDI')::numeric ELSE u END,'valueDeltaNoBDI');
    END IF;
    x:=public.measurement_contract_amount(accum,(s->>'contracted')::numeric,tc,ub);
    xn:=public.measurement_contract_amount(accum,(s->>'contracted')::numeric,tn,u);
    frozen_financial:=previous_lines->(s->>'id');
    px:=coalesce((frozen_financial->>'totalAccumulated')::numeric,
      public.measurement_contract_amount(prior,previous_quantity,previous_tc,ub));
    pxn:=coalesce((frozen_financial->>'totalAccumulatedNoBDI')::numeric,
      public.measurement_contract_amount(prior,previous_quantity,previous_tn,u));
    f:=jsonb_build_object('unitPriceNoBDI',u,'unitPriceWithBDI',ub,
      'quantityCurrentAccum',accum,'quantityBalance',balance,
      'totalContracted',tc,'totalContractedNoBDI',tn,
      'totalPeriod',x-px,'totalPeriodNoBDI',xn-pxn,
      'totalAccumulated',x,'totalAccumulatedNoBDI',xn,
      'totalBalance',greatest(0,tc-x),'totalBalanceNoBDI',greatest(0,tn-xn),
      'percentExecuted',CASE WHEN (s->>'contracted')::numeric>0
        THEN public.measurement_money(accum/(s->>'contracted')::numeric*100) ELSE 0 END);
    s:=CASE WHEN active_adjustments IS NULL THEN s-'additiveAdjustments'
      ELSE jsonb_set(s,'{additiveAdjustments}',active_adjustments) END;
    RETURN NEXT jsonb_build_object('service',s,'qty',q,'prior',prior,
      'accumulated',accum,'balance',balance,'financial',f);
  END LOOP;
  RETURN;
END; $$;
