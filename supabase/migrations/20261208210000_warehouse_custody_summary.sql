-- Read-only counters must not download signatures, photographs or attachments.
-- Invoker security keeps the underlying warehouse_custody RLS in force.
CREATE OR REPLACE VIEW public.warehouse_custody_summary WITH (security_invoker = true) AS
SELECT id, project_id,
  data->>'status' AS status,
  data->>'dueDate' AS due_date,
  data->>'returnedAt' AS returned_at,
  CASE WHEN jsonb_typeof(data->'equipments') = 'array' THEN
    (SELECT coalesce(jsonb_agg(item->>'status'), '[]'::jsonb)
     FROM jsonb_array_elements(data->'equipments') item)
  ELSE '[]'::jsonb END AS equipment_statuses
FROM public.warehouse_custody;
REVOKE ALL ON public.warehouse_custody_summary FROM PUBLIC, anon;
GRANT SELECT ON public.warehouse_custody_summary TO authenticated;
NOTIFY pgrst, 'reload schema';
