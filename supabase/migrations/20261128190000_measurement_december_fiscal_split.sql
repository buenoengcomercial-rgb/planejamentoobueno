-- One audited exceptional fiscal split. Existing period IDs, quantities and
-- fiscal evidence remain attached to their original periods.
CREATE OR REPLACE FUNCTION public.validate_measurement_december_split(old jsonb, candidate jsonb)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE p jsonb; found_period jsonb; inserted jsonb; expected_periods jsonb:='[]'::jsonb;
  prior_end date; validation_base jsonb;
BEGIN
  IF candidate->'audit'->-1->>'action' IS DISTINCT FROM 'Desdobrar fechamento fiscal de dezembro'
    OR candidate->'audit'->-1->'beforePeriods' IS DISTINCT FROM old->'periods'
    OR candidate->'audit'->-1->'afterPeriods' IS DISTINCT FROM candidate->'periods'
    OR candidate->'audit'->-1->'before' IS DISTINCT FROM '[]'::jsonb
    OR candidate->'audit'->-1->'after' IS DISTINCT FROM '[]'::jsonb
    OR candidate->'audit'->-1->'affected' IS DISTINCT FROM '[]'::jsonb
    OR (candidate-'periods'-'audit'-'revision') IS DISTINCT FROM (old-'periods'-'audit'-'revision')
    OR jsonb_array_length(old->'periods')<>10 OR jsonb_array_length(candidate->'periods')<>11
  THEN RAISE EXCEPTION 'Desdobramento fiscal contém alterações adicionais'; END IF;
  SELECT value INTO inserted FROM jsonb_array_elements(candidate->'periods')
    WHERE (value->>'number')::integer=5;
  IF inserted IS NULL OR (inserted->>'id')::uuid IS NULL
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(old->'periods') q WHERE q.value->>'id'=inserted->>'id')
    OR inserted->>'startDate' IS DISTINCT FROM '2026-12-15'
    OR inserted->>'endDate' IS DISTINCT FROM '2026-12-28'
    OR inserted->>'status' IS DISTINCT FROM 'draft'
    OR (inserted-ARRAY['id','number','startDate','endDate','status','bulletin'])<>'{}'::jsonb
  THEN RAISE EXCEPTION 'Nova 5ª medição inválida'; END IF;
  FOR p IN SELECT value FROM jsonb_array_elements(old->'periods') ORDER BY (value->>'number')::integer LOOP
    IF (p->>'number')::integer BETWEEN 4 AND 10
      AND (p->>'status' NOT IN ('draft','generated') OR p ? 'originalSnapshot')
    THEN RAISE EXCEPTION 'Há medição posterior enviada ou protegida'; END IF;
    IF (p->>'number')::integer=4 THEN
      IF p->>'startDate' IS DISTINCT FROM '2026-11-29' OR p->>'endDate' IS DISTINCT FROM '2026-12-28'
      THEN RAISE EXCEPTION 'A 4ª medição não tem o período esperado'; END IF;
      expected_periods:=expected_periods||jsonb_build_array(jsonb_set(p,'{endDate}','"2026-12-14"'::jsonb),inserted);
    ELSE
      expected_periods:=expected_periods||jsonb_build_array(CASE WHEN (p->>'number')::integer>=5
        THEN jsonb_set(p,'{number}',to_jsonb((p->>'number')::integer+1)) ELSE p END);
    END IF;
  END LOOP;
  IF candidate->'periods' IS DISTINCT FROM expected_periods
    OR candidate->'periods'->10->>'endDate' IS DISTINCT FROM '2027-06-26'
  THEN RAISE EXCEPTION 'Sequência fiscal divergente'; END IF;
  IF EXISTS(SELECT 1 FROM public.task_daily_logs log
    WHERE log.project_id=(old->>'projectId')::uuid
      AND coalesce((log.data->>'actualQuantity')::numeric,0)>0
      AND (log.data->'measurementPeriod'->>'measurementId'=old->'periods'->3->>'id'
        OR log.data->'measurementPeriod'->>'measurementId' IS NULL
          AND log.data->'measurementPeriod'->>'number'='4'))
  THEN RAISE EXCEPTION 'Há Produção vinculada à 4ª medição original; concilie dezembro antes de desdobrar'; END IF;
  FOR p IN SELECT value FROM jsonb_array_elements(candidate->'periods') ORDER BY (value->>'number')::integer LOOP
    IF prior_end IS NOT NULL AND (p->>'startDate')::date<>prior_end+1 THEN RAISE EXCEPTION 'Há lacuna ou sobreposição entre medições'; END IF;
    prior_end:=(p->>'endDate')::date;
  END LOOP;
  FOR p IN SELECT value FROM jsonb_array_elements(old->'periods') WHERE (value->>'number')::integer>=5 LOOP
    FOR found_period IN SELECT value FROM jsonb_array_elements(old->'services') LOOP
      IF (found_period->>'availableFromNumber')::integer=5 OR EXISTS(
        SELECT 1 FROM jsonb_array_elements(coalesce(found_period->'additiveAdjustments','[]'::jsonb)) a
        WHERE (a.value->>'firstNumber')::integer=5)
      THEN RAISE EXCEPTION 'A nova competência antecipa um item contratual'; END IF;
      IF ((found_period->>'availableFromNumber')::integer <= (p->>'number')::integer)
        IS DISTINCT FROM ((found_period->>'availableFromNumber')::integer <= (p->>'number')::integer+1)
        OR EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(found_period->'additiveAdjustments','[]'::jsonb)) a
          WHERE ((a.value->>'firstNumber')::integer <= (p->>'number')::integer)
            IS DISTINCT FROM ((a.value->>'firstNumber')::integer <= (p->>'number')::integer+1))
      THEN RAISE EXCEPTION 'A renumeração altera a disponibilidade de item contratual'; END IF;
    END LOOP;
  END LOOP;
  -- The regular validator still checks audit, entries, plans, catalog, geometry
  -- and fiscal snapshots. Only the exact period rewrite above is exempted.
  validation_base:=jsonb_set(old,'{periods}',candidate->'periods');
  PERFORM public.validate_measurement_workspace_core(validation_base,candidate);
END; $$;
REVOKE ALL ON FUNCTION public.validate_measurement_december_split(jsonb,jsonb) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.guard_measurement_period_sequence() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE previous jsonb; added jsonb; added_count integer;
BEGIN
 IF NEW.data IS NOT DISTINCT FROM OLD.data THEN RETURN NEW; END IF;
 IF NEW.data->'audit'->-1->>'action'='Desdobrar fechamento fiscal de dezembro' THEN
   PERFORM public.validate_measurement_december_split(public.materialize_measurement_workspace(OLD.project_id),NEW.data);
   RETURN NEW;
 END IF;
 SELECT count(*), jsonb_agg(p.value)->0 INTO added_count, added
 FROM jsonb_array_elements(NEW.data->'periods') p
 WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(OLD.data->'periods') q WHERE q->>'id'=p.value->>'id');
 IF added_count=0 THEN RETURN NEW; END IF;
 SELECT value INTO previous FROM jsonb_array_elements(OLD.data->'periods') ORDER BY (value->>'number')::int DESC LIMIT 1;
 IF previous IS NULL OR added_count<>1
  OR (added->>'number')::int IS DISTINCT FROM (previous->>'number')::int+1
  OR (added->>'startDate')::date IS DISTINCT FROM (previous->>'endDate')::date+1
  OR (added->>'endDate')::date IS DISTINCT FROM (previous->>'endDate')::date+30
 THEN RAISE EXCEPTION 'A próxima medição deve ser consecutiva, com número sequencial e 30 dias corridos'; END IF;
 RETURN NEW;
END; $$;

CREATE OR REPLACE FUNCTION public.validate_measurement_workspace(old jsonb, candidate jsonb) RETURNS void
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
 IF candidate->'audit'->-1->>'action'='Desdobrar fechamento fiscal de dezembro' THEN
   PERFORM public.validate_measurement_december_split(old,candidate);
 ELSIF candidate->'audit'->-1 ? 'lifecycle' THEN
   PERFORM public.validate_measurement_lifecycle(old,candidate);
 ELSE
   PERFORM public.validate_measurement_workspace_core(old,candidate);
   IF old->'periods' IS DISTINCT FROM candidate->'periods' AND
     (candidate->'audit'->-1->'beforePeriods' IS DISTINCT FROM old->'periods' OR
      candidate->'audit'->-1->'afterPeriods' IS DISTINCT FROM candidate->'periods')
   THEN RAISE EXCEPTION 'Histórico fiscal incompleto'; END IF;
 END IF;
END; $$;

CREATE OR REPLACE FUNCTION public.guard_measurement_fiscal_history() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE old_data jsonb; p jsonb; current_period jsonb; e jsonb;
  prior jsonb; later_fiscal jsonb;
  current_state public.measurement_workspace_entry_state;
BEGIN
  IF NEW.data IS NOT DISTINCT FROM OLD.data THEN RETURN NEW; END IF;
  IF NEW.data->'audit'->-1->>'action'='Desdobrar fechamento fiscal de dezembro' THEN
    PERFORM public.validate_measurement_december_split(public.materialize_measurement_workspace(OLD.project_id),NEW.data);
    RETURN NEW;
  END IF;
  IF NEW.data->'audit'->-1 ? 'lifecycle' THEN RETURN NEW; END IF;
  SELECT * INTO current_state FROM public.measurement_workspace_entry_state
    WHERE project_id=OLD.project_id AND revision=OLD.revision;
  IF FOUND AND current_state.period_details IS NOT DISTINCT FROM NEW.data->'periods'
    AND current_state.entries IS NOT DISTINCT FROM NEW.data->'entries' THEN RETURN NEW; END IF;
  old_data:=public.materialize_measurement_workspace(OLD.project_id);
  FOR p IN SELECT value FROM jsonb_array_elements(old_data->'periods') LOOP
    SELECT value INTO current_period FROM jsonb_array_elements(NEW.data->'periods') WHERE value->>'id'=p->>'id';
    IF current_period->'number' IS DISTINCT FROM p->'number' THEN RAISE EXCEPTION 'Número da medição é automático e não pode ser alterado'; END IF;
  END LOOP;
  FOR e IN SELECT value FROM jsonb_array_elements(NEW.data->'entries') LOOP
    SELECT value INTO prior FROM jsonb_array_elements(old_data->'entries')
      WHERE value->>'measurementId'=e->>'measurementId' AND value->>'serviceId'=e->>'serviceId';
    IF public.measurement_detail_quantity(e->'rows') IS DISTINCT FROM
      public.measurement_detail_quantity(coalesce(prior->'rows','[]'::jsonb)) THEN
      SELECT value INTO current_period FROM jsonb_array_elements(NEW.data->'periods') WHERE value->>'id'=e->>'measurementId';
      SELECT value INTO later_fiscal FROM jsonb_array_elements(old_data->'periods')
        WHERE (value->>'number')::int>(current_period->>'number')::int
          AND (value->>'status'='approved' OR value->>'status'='rejected'
            AND NOT coalesce((value->>'editUnlocked')::boolean,false))
        ORDER BY (value->>'number')::int LIMIT 1;
      IF later_fiscal IS NOT NULL THEN RAISE EXCEPTION 'Alteração bloqueada: afetaria o acumulado da %ª medição já aprovada pela fiscalização.',later_fiscal->>'number'; END IF;
    END IF;
  END LOOP;
  RETURN NEW;
END; $$;
