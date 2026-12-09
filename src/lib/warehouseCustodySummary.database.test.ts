// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE TABLE warehouse_custody(id text PRIMARY KEY, project_id text, data jsonb);
    ALTER TABLE warehouse_custody ENABLE ROW LEVEL SECURITY;
    CREATE POLICY project_read ON warehouse_custody FOR SELECT TO authenticated USING (project_id='allowed');
    GRANT SELECT ON warehouse_custody TO authenticated;
    INSERT INTO warehouse_custody VALUES ('a','allowed','{"status":"parcial","dueDate":"2026-01-01","equipments":[{"status":"em_uso","equipmentPhoto":{"dataUrl":"private-photo"}},{"status":"devolvido"}],"signatureReceiver":"private-signature"}'),
      ('b','forbidden','{"status":"em_uso"}');`);
  const migration = await readFile(new URL('../../supabase/migrations/20261208210000_warehouse_custody_summary.sql', import.meta.url), 'utf8');
  await db.exec(migration);
  // Manual installation before the client and a later migration replay agree.
  await db.exec(migration);
}, 20_000);
afterAll(async () => { await db?.close(); });

it('a projeção respeita RLS e não expõe fotografias ou assinaturas', async () => {
  await db.exec('SET ROLE authenticated');
  const { rows } = await db.query('SELECT * FROM warehouse_custody_summary');
  expect(rows).toEqual([{ id: 'a', project_id: 'allowed', status: 'parcial', due_date: '2026-01-01',
    returned_at: null, equipment_statuses: ['em_uso', 'devolvido'] }]);
  expect(JSON.stringify(rows)).not.toContain('private-');
  await expect(db.exec("INSERT INTO warehouse_custody_summary(id,project_id) VALUES('x','allowed')")).rejects.toThrow();
  await db.exec('RESET ROLE; SET ROLE anon');
  await expect(db.query('SELECT * FROM warehouse_custody_summary')).rejects.toThrow();
});
