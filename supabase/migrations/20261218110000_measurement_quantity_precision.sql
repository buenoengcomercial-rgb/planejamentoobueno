-- Apply the new precision only where the row explicitly opts in.
-- Older saved and fiscal proposal rows retain their original quantity.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.measurement_detail_quantity(jsonb)'::regprocedure);
  anchor constant text := 'IF used>0 THEN result:=result+product; END IF;';
BEGIN
  IF strpos(definition, 'r->''quantityDecimals''')>0 THEN RETURN; END IF;
  IF strpos(definition, anchor)=0 THEN
    RAISE EXCEPTION 'Formato inesperado da função de quantitativos da Medição';
  END IF;
  definition := replace(definition, anchor, $precision$
  IF r ? 'quantityDecimals' AND r->'quantityDecimals' IS DISTINCT FROM '2'::jsonb THEN
    RAISE EXCEPTION 'Precisão inválida do lançamento da Medição';
  END IF;
  IF used>0 THEN
    result:=result+CASE WHEN r->'quantityDecimals'='2'::jsonb THEN round(product,2) ELSE product END;
  END IF;$precision$);
  EXECUTE definition;
END
$migration$;

-- A new measured row may carry the precision marker. An existing capture
-- can acquire it only if it previously had no quantity or drawing reference.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.patch_measurement_capture(uuid,bigint,jsonb)'::regprocedure);
  new_row_anchor constant text := '''neutralFactor'',''neutralFactors''];';
  old_row_anchor constant text := 'new_remainder:=new_remainder-''comment''-''location'';';
BEGIN
  IF strpos(definition, 'prior_row ? ''quantityDecimals''')>0 THEN RETURN; END IF;
  IF strpos(definition, new_row_anchor)=0 OR strpos(definition, old_row_anchor)=0 THEN
    RAISE EXCEPTION 'Formato inesperado da função de captura da Medição';
  END IF;
  definition := replace(definition, new_row_anchor, '''neutralFactor'',''neutralFactors'',''quantityDecimals''];');
  definition := replace(definition, old_row_anchor, old_row_anchor || $precision$
        IF NOT prior_row ? 'quantityDecimals' AND row_value->'quantityDecimals'='2'::jsonb
          AND NOT prior_row ?| ARRAY['sharedRecordId','multiplierSource','source','dimensionCSource','dimensionDSource']
          AND coalesce(prior_row->'origin'->>'kind','manual')='manual'
          AND NOT EXISTS (
            SELECT 1 FROM unnest(ARRAY['multiplier','measuredQuantity','dimensionC','dimensionD']) AS factor(key)
            WHERE coalesce((prior_row->>factor.key)::numeric,0)<>0
          ) THEN
          new_remainder:=new_remainder-'quantityDecimals';
        END IF;$precision$);
  EXECUTE definition;
END
$migration$;
