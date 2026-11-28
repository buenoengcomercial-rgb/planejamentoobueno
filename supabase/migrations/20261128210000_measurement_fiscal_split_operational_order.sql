-- The operational delta appends an inserted period. For the exceptional
-- December split, put that new fifth period in numeric order before the
-- existing fiscal validator checks the exact sequence.
DO $$
DECLARE definition text;
  original text := '    candidate:=jsonb_set(candidate,ARRAY[collection],rows);';
  corrected text := $body$    IF collection='periods' AND event->>'action'='Desdobrar fechamento fiscal de dezembro' THEN
      SELECT coalesce(jsonb_agg(v ORDER BY (v->>'number')::integer),'[]'::jsonb) INTO rows
        FROM jsonb_array_elements(rows) v;
    END IF;
    candidate:=jsonb_set(candidate,ARRAY[collection],rows);$body$;
BEGIN
  definition := pg_get_functiondef('public.commit_measurement_operation_v2(uuid,jsonb)'::regprocedure);
  IF position(corrected IN definition) > 0 THEN RETURN; END IF;
  IF position(original IN definition) = 0 THEN
    RAISE EXCEPTION 'Operational measurement function differs from the audited version';
  END IF;
  EXECUTE replace(definition, original, corrected);
END $$;

-- The v2 RPC validates the complete candidate before its transient write.
-- Its private transaction context marks that already-validated write; the
-- legacy row triggers must not compare it to the row currently being written.
DO $$
DECLARE name text; definition text;
  original text := 'PERFORM public.validate_measurement_december_split(public.materialize_measurement_workspace(OLD.project_id),NEW.data);';
  corrected text := $body$IF EXISTS(SELECT 1 FROM app_private.measurement_operational_context
      WHERE project_id=OLD.project_id AND transaction_id=txid_current()) THEN RETURN NEW; END IF;
    PERFORM public.validate_measurement_december_split(public.materialize_measurement_workspace(OLD.project_id),NEW.data);$body$;
BEGIN
  FOREACH name IN ARRAY ARRAY['guard_measurement_period_sequence','guard_measurement_fiscal_history'] LOOP
    definition := pg_get_functiondef(('public.'||name||'()')::regprocedure);
    IF position(corrected IN definition) > 0 THEN CONTINUE; END IF;
    IF position(original IN definition) = 0 THEN
      RAISE EXCEPTION 'Fiscal guard % differs from the audited version', name;
    END IF;
    EXECUTE replace(definition, original, corrected);
  END LOOP;
END $$;
