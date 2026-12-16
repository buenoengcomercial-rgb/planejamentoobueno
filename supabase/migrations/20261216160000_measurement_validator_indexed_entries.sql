-- Index the existing JSON collections once per validation. Keep the original
-- checks, SQL privileges, audit rules and exceptions for every scope.
DO $migration$
DECLARE
  definition text;
  old_declarations text := ' candidate_importedKeys jsonb:=candidate->''importedKeys'';';
  indexed_declarations text := $declarations$ candidate_importedKeys jsonb:=candidate->'importedKeys';
 old_entry_index jsonb;
 candidate_entry_index jsonb;
 candidate_service_index jsonb;
 old_period_index jsonb;
 candidate_period_index jsonb;$declarations$;
  old_start text := $start$ FOR e IN SELECT value FROM jsonb_array_elements(old_entries) LOOP$start$;
  indexed_start text := $start$ -- Use the same composite identity as the duplicate and link checks above.
 SELECT coalesce(jsonb_object_agg(jsonb_build_array(value->>'measurementId',value->>'serviceId')::text,value),'{}')
 INTO old_entry_index FROM jsonb_array_elements(old_entries)
 WHERE value->>'measurementId' IS NOT NULL AND value->>'serviceId' IS NOT NULL;
 SELECT coalesce(jsonb_object_agg(jsonb_build_array(value->>'measurementId',value->>'serviceId')::text,value),'{}')
 INTO candidate_entry_index FROM jsonb_array_elements(candidate_entries)
 WHERE value->>'measurementId' IS NOT NULL AND value->>'serviceId' IS NOT NULL;
 SELECT coalesce(jsonb_object_agg(value->>'id',value),'{}')
 INTO candidate_service_index FROM jsonb_array_elements(candidate_services) WHERE value->>'id' IS NOT NULL;
 SELECT coalesce(jsonb_object_agg(value->>'id',value),'{}')
 INTO old_period_index FROM jsonb_array_elements(old_periods) WHERE value->>'id' IS NOT NULL;
 SELECT coalesce(jsonb_object_agg(value->>'id',value),'{}')
 INTO candidate_period_index FROM jsonb_array_elements(candidate_periods) WHERE value->>'id' IS NOT NULL;
 FOR e IN SELECT value FROM jsonb_array_elements(old_entries) LOOP$start$;
  lookup text[];
BEGIN
  definition:=pg_get_functiondef('public.validate_measurement_workspace_core(jsonb,jsonb)'::regprocedure);
  IF position(indexed_declarations IN definition)>0 THEN RETURN; END IF;
  IF position(old_declarations IN definition)=0 OR position(old_start IN definition)=0 THEN
    RAISE EXCEPTION 'Measurement validator differs from the audited version';
  END IF;
  definition:=replace(replace(definition,old_declarations,indexed_declarations),old_start,indexed_start);
  FOREACH lookup SLICE 1 IN ARRAY ARRAY[
    ARRAY[$sql$SELECT value INTO other FROM jsonb_array_elements(candidate_entries) WHERE value->>'measurementId'=e->>'measurementId' AND value->>'serviceId'=e->>'serviceId';$sql$,
          $sql$other:=candidate_entry_index->(jsonb_build_array(e->>'measurementId',e->>'serviceId')::text);$sql$],
    ARRAY[$sql$SELECT value INTO prior FROM jsonb_array_elements(old_entries) WHERE value->>'measurementId'=e->>'measurementId' AND value->>'serviceId'=e->>'serviceId';$sql$,
          $sql$prior:=old_entry_index->(jsonb_build_array(e->>'measurementId',e->>'serviceId')::text);$sql$],
    ARRAY[$sql$SELECT value INTO p FROM jsonb_array_elements(old_periods) WHERE value->>'id'=e->>'measurementId';$sql$,
          $sql$p:=old_period_index->(e->>'measurementId');$sql$],
    ARRAY[$sql$SELECT value INTO p FROM jsonb_array_elements(candidate_periods) WHERE value->>'id'=e->>'measurementId';$sql$,
          $sql$p:=candidate_period_index->(e->>'measurementId');$sql$],
    ARRAY[$sql$SELECT value INTO s FROM jsonb_array_elements(candidate_services) WHERE value->>'id'=e->>'serviceId';$sql$,
          $sql$s:=candidate_service_index->(e->>'serviceId');$sql$]
  ] LOOP
    IF position(lookup[1] IN definition)=0 THEN
      RAISE EXCEPTION 'Measurement validator lookup differs from the audited version';
    END IF;
    definition:=replace(definition,lookup[1],lookup[2]);
  END LOOP;
  EXECUTE definition;
END $migration$;

-- Fiscal ordering is also checked by a table trigger. Build its old-entry
-- lookup from the authoritative materialized document used by the guard.
DO $migration$
DECLARE
  definition text:=replace(pg_get_functiondef('public.guard_measurement_fiscal_history()'::regprocedure),chr(13),'');
  old_declarations text:='  prior jsonb; later_fiscal jsonb;';
  indexed_declarations text:='  prior jsonb; later_fiscal jsonb; prior_entry_index jsonb;';
  old_lookup text:=$lookup$  FOR e IN SELECT value FROM jsonb_array_elements(NEW.data->'entries') LOOP
    SELECT value INTO prior FROM jsonb_array_elements(old_data->'entries')
      WHERE value->>'measurementId'=e->>'measurementId' AND value->>'serviceId'=e->>'serviceId';$lookup$;
  indexed_lookup text:=$lookup$  SELECT coalesce(jsonb_object_agg(jsonb_build_array(value->>'measurementId',value->>'serviceId')::text,value),'{}')
    INTO prior_entry_index FROM jsonb_array_elements(old_data->'entries')
    WHERE value->>'measurementId' IS NOT NULL AND value->>'serviceId' IS NOT NULL;
  FOR e IN SELECT value FROM jsonb_array_elements(NEW.data->'entries') LOOP
    prior:=prior_entry_index->(jsonb_build_array(e->>'measurementId',e->>'serviceId')::text);$lookup$;
BEGIN
  old_lookup:=replace(old_lookup,chr(13),'');
  indexed_lookup:=replace(indexed_lookup,chr(13),'');
  IF position(indexed_lookup IN definition)>0 THEN RETURN; END IF;
  IF position(old_declarations IN definition)=0 OR position(old_lookup IN definition)=0 THEN
    RAISE EXCEPTION 'Measurement fiscal guard differs from the audited version';
  END IF;
  EXECUTE replace(replace(definition,old_declarations,indexed_declarations),old_lookup,indexed_lookup);
END $migration$;
