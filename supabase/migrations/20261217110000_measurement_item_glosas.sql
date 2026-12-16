-- Glosas use the existing authorized and audited period bulletin write.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.patch_measurement_bulletin_v2(uuid,jsonb)'::regprocedure);
  fields constant text := 'OR path=ARRAY[''fiscalAdjustmentCents'']';
  validation constant text := 'IF path=ARRAY[''fiscalAdjustmentCents''] THEN';
BEGIN
  IF strpos(definition, 'OR path=ARRAY[''itemGlosas'']')>0 THEN RETURN; END IF;
  IF strpos(definition, fields)=0 OR strpos(definition, validation)=0 THEN
    RAISE EXCEPTION 'Formato inesperado da função de atualização do boletim';
  END IF;
  definition := replace(definition, fields, fields || ' OR path=ARRAY[''itemGlosas'']');
  definition := replace(definition, validation, $validation$
IF path=ARRAY['itemGlosas'] THEN
      IF EXISTS (SELECT 1 FROM jsonb_array_elements(stored->'periods') later
        WHERE (later->>'number')::integer > (period->>'number')::integer
          AND (later->>'status' IN ('approved','in_review')
            OR later->>'status'='rejected' AND NOT coalesce((later->>'editUnlocked')::boolean,false))) THEN
        RAISE EXCEPTION 'A glosa alteraria o acumulado fiscal de uma medição posterior' USING ERRCODE='22023';
      END IF;
      IF proposed <> 'null'::jsonb THEN
        IF jsonb_typeof(proposed) IS DISTINCT FROM 'object' OR proposed='{}'::jsonb THEN
          RAISE EXCEPTION 'Glosa por item inválida' USING ERRCODE='22023';
        END IF;
        IF EXISTS (SELECT 1 FROM jsonb_each(proposed) item
          WHERE jsonb_typeof(item.value) IS DISTINCT FROM 'number'
            OR CASE WHEN jsonb_typeof(item.value)='number' THEN (item.value#>>'{}')::numeric >= 0 ELSE false END) THEN
          RAISE EXCEPTION 'Informe uma quantidade negativa para a glosa' USING ERRCODE='22023';
        END IF;
        IF EXISTS (
          WITH lines AS MATERIALIZED (
            SELECT line FROM public.measurement_fiscal_line_rows(
              public.materialize_measurement_workspace(p_project_id), period #- '{bulletin,itemGlosas}'
            ) AS line
          )
          SELECT 1 FROM jsonb_each_text(proposed) item
          LEFT JOIN lines ON line->'service'->>'id'=item.key
          WHERE line IS NULL OR -(item.value::numeric) >
            (line->>'accumulated')::numeric - (line->'service'->>'contracted')::numeric + 0.00000001
        ) THEN
          RAISE EXCEPTION 'A quantidade glosada deve estar dentro do excedente do item' USING ERRCODE='22023';
        END IF;
      END IF;
    ELS$validation$ || validation);
  EXECUTE definition;
END
$migration$;

-- Add signed quantities to the period and cumulative fiscal lines.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('public.measurement_fiscal_line_rows(jsonb,jsonb)'::regprocedure), chr(13), '');
  prior_anchor constant text := E'AND e.value->>''serviceId'' IS NOT NULL\n  )\n  SELECT';
  current_anchor constant text := 'q:=coalesce((current_quantities->>(s->>''id''))::numeric,0);';
BEGIN
  IF strpos(definition, 'jsonb_each_text(p.period_value')>0 THEN RETURN; END IF;
  IF strpos(definition, prior_anchor)=0 OR strpos(definition, current_anchor)=0 THEN
    RAISE EXCEPTION 'Formato inesperado da função de cálculo fiscal';
  END IF;
  definition := replace(definition, prior_anchor, $prior$
AND e.value->>'serviceId' IS NOT NULL
    UNION ALL
    SELECT glosa.key AS service_id, glosa.value::numeric AS quantity
    FROM previous_periods p
    CROSS JOIN LATERAL jsonb_each_text(p.period_value->'bulletin'->'itemGlosas') glosa
    WHERE NOT (p.period_value->>'status'='approved' AND p.period_value ? 'frozen')
  )
  SELECT$prior$);
  definition := replace(definition, current_anchor, $current$
q:=coalesce((current_quantities->>(s->>'id'))::numeric,0)
      + coalesce((period->'bulletin'->'itemGlosas'->>(s->>'id'))::numeric,0);$current$);
  EXECUTE definition;
END
$migration$;
