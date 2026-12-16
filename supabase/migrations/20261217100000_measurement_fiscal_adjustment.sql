-- Keep the same atomic, field-scoped bulletin operation and its permissions.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.patch_measurement_bulletin_v2(uuid,jsonb)'::regprocedure);
  fields constant text := 'path=ARRAY[''projectName''] OR path=ARRAY[''issueDate'']';
  validation constant text := 'IF path=ARRAY[''contract'',''bdiPercent''] THEN';
BEGIN
  IF strpos(definition, 'OR path=ARRAY[''fiscalAdjustmentCents'']')>0
    AND strpos(definition, 'Informe um ajuste fiscal inteiro de até 99 centavos')>0 THEN
    RETURN;
  END IF;
  IF strpos(definition, fields)=0 OR strpos(definition, validation)=0 THEN
    RAISE EXCEPTION 'Formato inesperado da função de atualização do boletim';
  END IF;
  definition := replace(definition, fields, fields || ' OR path=ARRAY[''fiscalAdjustmentCents'']');
  definition := replace(definition, validation, $validation$
IF path=ARRAY['fiscalAdjustmentCents'] THEN
      IF proposed <> 'null'::jsonb AND
        (jsonb_typeof(proposed) IS DISTINCT FROM 'number' OR (proposed#>>'{}') !~ '^-?[1-9][0-9]?$') THEN
        RAISE EXCEPTION 'Informe um ajuste fiscal inteiro de até 99 centavos' USING ERRCODE='22023';
      END IF;
    ELS$validation$ || validation);
  EXECUTE definition;
END
$migration$;
