// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { measurementFixture } from '@/test/measurementWorkspaceFixture';
import { createIncorporationBackup, prepareIncorporation, verifyIncorporationBackup, incorporateApprovedAdditive } from './measurementIncorporation';
import { additiveQuantityExcesses, addMeasuredPeriod, approveMeasuredPeriod, captureMeasurement, deleteMeasuredRow, editMeasuredBulletin, editMeasuredRow, entryFor, freezeMeasuredPeriod, monthlyLines, monthlyTotal, newMeasuredRow, pasteMeasuredRow, undoMeasuredOperation, type MeasurementActor, type MeasurementClipboard } from './measurementWorkspace';
import { withDetailValue } from './productionQuantityDetails';
import { calculateMeasurementLine } from './measurementCalculations';
import { calculateLineTotal, sumMoney } from './financialEngine';
import type { Additive } from '@/types/project';
import { measuresForContext } from './planTakeoff';
import { monthlyExportRows } from './measurementMonthlyExport';
const actor: MeasurementActor = { id: 'tester', name: 'Teste isolado', canEdit: true, canReview: true };
const setup = async () => { const f = measurementFixture(); const backup = await createIncorporationBackup(f.project, f.plans, []); return { ...f, backup, plan: prepareIncorporation(backup) }; };
describe('Medição independente', () => {
  it('salva e calcula novos quantitativos com duas casas, mantendo as linhas históricas', async () => {
    const before = (await setup()).plan.candidate;
    const historical = { ...newMeasuredRow('antiga'), multiplier: 4.14857143 };
    before.entries.push({ projectId: before.projectId, measurementId: 'm1', serviceId: 'signs', rows: [historical] });
    const current = editMeasuredRow(before, actor, 'm2', 'signs', { ...newMeasuredRow('nova'), multiplier: 4.14857143 });
    const line = monthlyLines(current, 'm2').find(item => item.service.id === 'signs')!;
    expect(entryFor(current, 'm1', 'signs').rows).toEqual([historical]);
    expect(entryFor(current, 'm2', 'signs').rows[0]).toMatchObject({ quantityDecimals: 2, multiplier: 4.15 });
    expect(line).toMatchObject({ qty: 4.15, prior: 4.14857143 });
    const compound = editMeasuredRow(current, actor, 'm2', 'signs',
      { ...newMeasuredRow('composta'), formula: 'A*B', multiplier: 3, measuredQuantity: 0.005 });
    expect(monthlyLines(compound, 'm2').find(item => item.service.id === 'signs')?.qty).toBe(4.17);
    const unchanged = editMeasuredRow(compound, actor, 'm1', 'signs', { ...historical, comment: 'Histórico' });
    expect(monthlyLines(unchanged, 'm1').find(item => item.service.id === 'signs')?.qty).toBe(4.14857143);
  });
  it('glosa apenas o excedente na medição atual e preserva histórico e saldo dos demais itens', async () => {
    let before = (await setup()).plan.candidate;
    before = addMeasuredPeriod(before, actor);
    const current = before.periods.at(-1)!.id;
    const service = before.services.find(item => item.id === 'signs')!;
    before = editMeasuredRow(before, actor, 'm1', service.id,
      { ...newMeasuredRow('extintores-medidos'), multiplier: service.contracted + 2 });
    const baselineFirst = monthlyLines(before, 'm1');
    const baselineThird = monthlyLines(before, current);
    const baselineItem = baselineThird.find(line => line.service.id === service.id)!;
    const edited = editMeasuredBulletin(before, actor, current, { itemGlosas: { [service.id]: -2 } });
    expect(edited.entries).toEqual(before.entries);
    expect(monthlyLines(edited, 'm1')).toEqual(baselineFirst);
    const corrected = monthlyLines(edited, current);
    const line = corrected.find(item => item.service.id === service.id)!;
    expect(line).toMatchObject({ qty: -2, accumulated: service.contracted, balance: 0 });
    expect(line.financial.totalPeriod).toBe(-2 * line.financial.unitPriceWithBDI);
    expect(corrected.filter(item => item.service.id !== service.id))
      .toEqual(baselineThird.filter(item => item.service.id !== service.id));
    expect(() => editMeasuredBulletin(before, actor, current, { itemGlosas: { [service.id]: -3 } })).toThrow('excedente');
    expect(() => editMeasuredBulletin(before, actor, current, { itemGlosas: { [service.id]: 2 } })).toThrow('inválida');
    const following = addMeasuredPeriod(edited, actor);
    expect(monthlyLines(following, following.periods.at(-1)!.id).find(item => item.service.id === service.id))
      .toMatchObject({ qty: 0, accumulated: service.contracted });
    expect(baselineItem.accumulated).toBe(service.contracted + 2);
  });
  it('edita linha manual sem copiar o histórico fiscal e os demais serviços', async () => {
    const before = (await setup()).plan.candidate;
    const priorAudit = before.audit[0];
    const otherEntry = before.entries[0];
    const next = editMeasuredRow(before, actor, 'm1', 'signs', { ...newMeasuredRow('manual-fast'), multiplier: 2 });
    expect(next).not.toBe(before);
    expect(next.periods).toBe(before.periods);
    expect(next.services).toBe(before.services);
    expect(next.plans).toBe(before.plans);
    if (priorAudit) expect(next.audit[0]).toBe(priorAudit);
    expect(next.entries[0]).toBe(otherEntry);
    expect(entryFor(next, 'm1', 'signs').rows[0].multiplier).toBe(2);
    expect(entryFor(before, 'm1', 'signs').rows).toEqual([]);
    expect(next.audit.at(-1)).toMatchObject({ action: 'Editar detalhe', affected: [{ measurementId: 'm1', serviceId: 'signs' }] });
  });
  it('bloqueia alterações retroativas, exclusão e desfazer que afetariam acumulado fiscal posterior', async () => {
    let w = (await setup()).plan.candidate;
    const row = w.entries[0].rows[0];
    w = editMeasuredRow(w, actor, 'm1', 'detectors', { ...row, multiplier: 220 });
    const editId = w.audit.at(-1)!.id;
    w = approveMeasuredPeriod(freezeMeasuredPeriod(w, actor, 'm2'), actor, 'm2');
    const before = structuredClone(w);
    expect(() => editMeasuredRow(w, actor, 'm1', 'detectors', { ...row, multiplier: 200 })).toThrow('acumulado da 2ª medição');
    expect(() => deleteMeasuredRow(w, actor, 'm1', 'detectors', row.id)).toThrow('acumulado da 2ª medição');
    expect(() => undoMeasuredOperation(w, actor, editId)).toThrow('acumulado da 2ª medição');
    expect(w).toEqual(before);
    // Comment corrections and future quantities do not change the fiscal accumulation.
    w = editMeasuredRow(w, actor, 'm1', 'detectors', { ...entryFor(w, 'm1', 'detectors').rows[0], comment: 'Conferido' });
    w = editMeasuredRow(w, actor, 'm3', 'detectors', { ...newMeasuredRow(), multiplier: 5 });
    expect(w.periods[1]).toEqual(before.periods[1]);
    expect(monthlyLines(w, 'm3').find(l => l.service.id === 'detectors')?.accumulated).toBe(225);
  });
  it('não inclui quantidade retroativa em serviço antes zerado após aprovação posterior', async () => {
    const w = approveMeasuredPeriod(freezeMeasuredPeriod((await setup()).plan.candidate, actor, 'm3'), actor, 'm3');
    expect(() => editMeasuredRow(w, actor, 'm1', 'signs', { ...newMeasuredRow(), multiplier: 1 })).toThrow('acumulado da 3ª medição');
  });
  it('incorpora diariamente/período sem duplicar e verifica todos os arquivos do backup', async () => {
    const { backup, plan } = await setup(); await verifyIncorporationBackup(backup);
    expect(plan.issues).toEqual([]); expect(plan.reconciliation.every(r => r.difference === 0)).toBe(true);
    expect(plan.candidate.entries[0].rows[0]).toMatchObject({ multiplier: 221, comment: 'Dado preservado · 21/09/2026', origin: { date: '2026-09-21' } });
    expect(prepareIncorporation(backup).candidate).toEqual(plan.candidate);
    backup.plans[0].file = new Blob(['corrompido']); await expect(verifyIncorporationBackup(backup)).rejects.toThrow('Backup');
  });
  it('quantidade simples tem uma só memória e mantém financeiro aprovado', async () => {
    let w = (await setup()).plan.candidate;
    w = editMeasuredRow(w, actor, 'm1', 'signs', { ...newMeasuredRow('manual'), multiplier: 29 });
    w = editMeasuredRow(w, actor, 'm1', 'signs', newMeasuredRow('empty'));
    const line = monthlyLines(w, 'm1').find(l => l.service.id === 'signs')!;
    expect(line).toMatchObject({ qty: 29, accumulated: 29, balance: 371 });
    expect(line.financial.totalPeriod).toBe(362.5);
    expect(line.financial).toEqual(calculateMeasurementLine({ quantityContracted: 400, quantityPeriod: 29, quantityPriorAccum: 0, unitPriceNoBDI: 10, bdiPercent: 25 }));
  });
  it('conta três pontos na célula e grava geometria, quantidade e auditoria na mesma versão', async () => {
    let w = (await setup()).plan.candidate;
    w = editMeasuredRow(w, actor, 'm1', 'signs', newMeasuredRow('capture'));
    const mark = { id: 'mark', name: 'Placas', kind: 'count' as const, page: 1, points: [{ x: 1, y: 1 }, { x: 2, y: 3 }, { x: 4, y: 5 }], projectId: w.projectId, measurementId: 'm1', serviceId: 'signs' };
    const dest = { measurementId: 'm1', serviceId: 'signs', rowId: 'capture', field: 'measuredQuantity' as const };
    w = captureMeasurement(w, actor, dest, { ...w.plans[0], measures: [mark] }, mark);
    expect(entryFor(w, 'm1', 'signs').rows[0]).toMatchObject({ measuredQuantity: 3, source: { measureId: 'mark', points: mark.points } });
    expect(monthlyLines(w, 'm1').find(l => l.service.id === 'signs')?.financial.totalPeriod).toBe(37.5);
    expect(w.audit.at(-1)?.afterPlans?.[0].measures[0].id).toBe('mark');
    const modified = { ...mark, points: [...mark.points, { x: 5, y: 9 }] };
    w = captureMeasurement(w, actor, dest, { ...w.plans[0], measures: [modified] }, modified);
    expect(monthlyLines(w, 'm1').find(l => l.service.id === 'signs')?.qty).toBe(4);
    w = captureMeasurement(w, actor, dest, { ...w.plans[0], measures: [] }, modified, true);
    expect(entryFor(w, 'm1', 'signs').rows[0].measuredQuantity).toBe(0);
  });
  it('preserva a primeira marcação ao receber outra captura de uma cópia antiga da planta', async () => {
    let w = (await setup()).plan.candidate;
    w = editMeasuredRow(w, actor, 'm1', 'signs', newMeasuredRow('capture-a'));
    w = editMeasuredRow(w, actor, 'm1', 'signs', newMeasuredRow('capture-b'));
    const oldPlan = structuredClone(w.plans[0]);
    const first = { id: 'capture-19', name: 'Térreo', kind: 'count' as const, page: 1,
      points: Array.from({ length: 19 }, (_, x) => ({ x, y: 1 })), projectId: w.projectId, measurementId: 'm1', serviceId: 'signs' };
    const second = { ...first, id: 'capture-22', points: Array.from({ length: 22 }, (_, x) => ({ x, y: 2 })) };
    w = captureMeasurement(w, actor, { measurementId: 'm1', serviceId: 'signs', rowId: 'capture-a', field: 'measuredQuantity' }, { ...oldPlan, measures: [first] }, first);
    w = captureMeasurement(w, actor, { measurementId: 'm1', serviceId: 'signs', rowId: 'capture-b', field: 'measuredQuantity' }, { ...oldPlan, measures: [second] }, second);
    expect(w.plans[0].measures.map(mark => mark.id)).toEqual(['capture-19', 'capture-22']);
    expect(entryFor(w, 'm1', 'signs').rows.map(row => row.measuredQuantity)).toEqual([19, 22]);
    expect(monthlyLines(w, 'm1').find(line => line.service.id === 'signs')?.qty).toBe(41);
    for (const row of entryFor(w, 'm1', 'signs').rows) {
      const source = row.source!;
      expect(w.plans[0].measures.find(mark => mark.id === source.measureId)?.points).toEqual(source.points);
    }
  });
  it('edita, exclui e restaura preservado com conteúdo anterior e autor', async () => {
    let w = (await setup()).plan.candidate; const row = w.entries[0].rows[0];
    w = editMeasuredRow(w, actor, 'm1', 'detectors', { ...row, multiplier: 220 });
    w = deleteMeasuredRow(w, actor, 'm1', 'detectors', row.id);
    expect(monthlyTotal(w, 'm1')).toBe(0); expect(w.audit.at(-1)?.before[0].rows[0].multiplier).toBe(220);
    w = undoMeasuredOperation(w, actor, w.audit.at(-1)!.id);
    expect(monthlyTotal(w, 'm1')).toBe(2750); expect(w.audit.at(-1)?.actor).toEqual({ id: actor.id, name: actor.name });
  });
  it('não mistura primeira, segunda e terceira medição', async () => {
    let w = (await setup()).plan.candidate;
    for (let n = 1; n <= 3; n++) w = editMeasuredRow(w, actor, `m${n}`, 'signs', { ...newMeasuredRow(`r${n}`), multiplier: n });
    expect([1, 2, 3].map(n => monthlyLines(w, `m${n}`).find(l => l.service.id === 'signs')?.qty)).toEqual([1, 2, 3]);
    expect(monthlyLines(w, 'm3').find(l => l.service.id === 'signs')?.accumulated).toBe(6);
  });
  it('Produção, cronogramas e undo externo não possuem endereço na base independente', async () => {
    const { project, plan } = await setup(); const before = JSON.stringify(plan.candidate);
    project.startDate = '2030-01-01'; project.phases[1].tasks.reverse(); project.phases[1].tasks[0].quantity = 999;
    project.phases[1].tasks[2].dailyLogs = []; project.measurements = [];
    expect(JSON.stringify(plan.candidate)).toBe(before); expect(monthlyTotal(plan.candidate, 'm1')).toBe(2762.5);
  });
  it('cópia 29 independente, referência acompanha 30 e período fechado bloqueia todo o conjunto', async () => {
    let w = (await setup()).plan.candidate; const row = { ...newMeasuredRow('original'), multiplier: 29 };
    w = editMeasuredRow(w, actor, 'm1', 'signs', row);
    const clipboard: MeasurementClipboard = { mode: 'copy', projectId: w.projectId, unit: 'UN', source: { measurementId: 'm1', serviceId: 'signs', rowId: row.id }, snapshot: row };
    w = pasteMeasuredRow(w, actor, 'm1', 'repeaters', clipboard);
    w = pasteMeasuredRow(w, actor, 'm2', 'signs', { ...clipboard, mode: 'reference' });
    w = editMeasuredRow(w, actor, 'm1', 'signs', { ...entryFor(w, 'm1', 'signs').rows[0], multiplier: 30 });
    expect(entryFor(w, 'm1', 'repeaters').rows[0].multiplier).toBe(29); expect(entryFor(w, 'm2', 'signs').rows[0].multiplier).toBe(30);
    w = approveMeasuredPeriod(freezeMeasuredPeriod(w, actor, 'm2'), actor, 'm2'); const before = JSON.stringify(w);
    expect(() => editMeasuredRow(w, actor, 'm1', 'signs', { ...entryFor(w, 'm1', 'signs').rows[0], multiplier: 31 })).toThrow('2ª medição');
    expect(JSON.stringify(w)).toBe(before);
    expect(() => deleteMeasuredRow(w, actor, 'm1', 'signs', row.id)).toThrow('acumulado da 2ª medição');
    expect(entryFor(w, 'm2', 'signs').rows[0].multiplier).toBe(30);
  });
  it('aceita excedente, preserva perfil e fator neutro', async () => {
    const w = (await setup()).plan.candidate;
    expect(entryFor(editMeasuredRow(w, actor, 'm1', 'signs', { ...newMeasuredRow(), multiplier: 401 }), 'm1', 'signs').rows[0].multiplier).toBe(401);
    expect(() => editMeasuredRow(w, { ...actor, canEdit: false }, 'm1', 'signs', newMeasuredRow())).toThrow('perfil');
    expect(withDetailValue({ ...newMeasuredRow(), formula: 'A*B' }, 'measuredQuantity', 3)).toMatchObject({ multiplier: 1, measuredQuantity: 3, neutralFactor: 'multiplier' });
  });
  it('registros ambíguos e snapshot divergente bloqueiam incorporação', async () => {
    const f = measurementFixture(); f.project.measurements![1].startDate = '2026-09-01';
    const p = prepareIncorporation(await createIncorporationBackup(f.project, f.plans, []));
    expect(p.issues.map(i => i.code)).toContain('ambiguous-period');
  });
  it('nova medição é consecutiva, dura 30 dias e preserva os dados anteriores', async () => {
    const w = (await setup()).plan.candidate;
    const next = addMeasuredPeriod(w, actor);
    expect(next.periods.at(-1)).toMatchObject({ number: 4, startDate: '2026-11-23', endDate: '2026-12-22' });
    expect(next.periods.slice(0, 3)).toEqual(w.periods);
    expect(next.entries).toEqual(w.entries);
    expect(next.plans).toEqual(w.plans);
  });
  it('aditivo aprovado entra uma vez, sem substituir serviços existentes ou períodos fechados', async () => {
    let w = (await setup()).plan.candidate;
    const additive: Additive = { id: 'ad1', name: '1º Aditivo', importedAt: '', compositions: [], status: 'aprovado', version: 1, approvalSnapshots: [{ version: 1, approvedAt: '2026-10-09', bdiPercent: 25, globalDiscountPercent: 0, totals: {}, issues: [], compositions: [{ id: 'c1', item: '2.1', code: '', bank: '', description: 'Novo serviço aprovado', quantity: 20, unit: 'UN', unitPriceNoBDI: 10, unitPriceWithBDI: 12.5, total: 250, inputs: [], isNewService: true }] }] };
    w = incorporateApprovedAdditive(w, actor, additive, 2).workspace;
    const again = incorporateApprovedAdditive(w, actor, additive, 2).workspace;
    expect(again).toEqual(w); expect(monthlyLines(w, 'm1')).toHaveLength(3); expect(monthlyLines(w, 'm2')).toHaveLength(4);
    expect(() => incorporateApprovedAdditive(w, actor, { ...additive, status: 'rascunho' }, 2)).toThrow('aprovado');
  });
  it('aplica acréscimo e supressão desde a medição escolhida sem alterar as anteriores', async () => {
    const original = (await setup()).plan.candidate;
    const signs = original.services.find(s => s.id === 'signs')!;
    const repeaters = original.services.find(s => s.id === 'repeaters')!;
    const compositions = [
      { id: 'more', item: signs.item, code: '', bank: '', description: signs.description, quantity: signs.contracted,
        unit: signs.unit, unitPriceNoBDI: signs.priceNoBDI, unitPriceWithBDI: signs.priceWithBDI, total: 0,
        inputs: [], baseTaskId: signs.sourceTaskId, addedQuantity: 4, suppressedQuantity: 0 },
      { id: 'less', item: repeaters.item, code: '', bank: '', description: repeaters.description, quantity: repeaters.contracted,
        unit: repeaters.unit, unitPriceNoBDI: repeaters.priceNoBDI, unitPriceWithBDI: repeaters.priceWithBDI, total: 0,
        inputs: [], baseTaskId: repeaters.sourceTaskId, addedQuantity: 0, suppressedQuantity: 2 },
    ];
    const additive: Additive = { id: 'ad-qty', name: 'Aditivo', importedAt: '', compositions: [], status: 'aprovado', version: 1,
      approvalSnapshots: [{ version: 1, approvedAt: '2026-10-09', bdiPercent: 25, globalDiscountPercent: 0,
        totals: {}, issues: [], compositions }] };
    const result = incorporateApprovedAdditive(original, actor, additive, 3);
    const next = result.workspace;
    expect(result.warnings).toEqual([]);
    expect(next.services.find(s => s.id === 'signs')?.contracted).toBe(signs.contracted + 4);
    expect(next.services.find(s => s.id === 'repeaters')?.contracted).toBe(repeaters.contracted - 2);
    expect(monthlyLines(next, 'm1').map(l => l.service.contracted)).toEqual(monthlyLines(original, 'm1').map(l => l.service.contracted));
    expect(monthlyLines(next, 'm2').map(l => l.service.contracted)).toEqual(monthlyLines(original, 'm2').map(l => l.service.contracted));
    expect(monthlyLines(next, 'm3').find(l => l.service.id === 'signs')?.service.contracted).toBe(signs.contracted + 4);
    expect(incorporateApprovedAdditive(next, actor, additive, 3).workspace).toEqual(next);
    expect(next.entries).toEqual(original.entries);
    expect(next.periods).toEqual(original.periods);
    const wrongTotal = structuredClone(additive);
    wrongTotal.approvalSnapshots![0].totals = { valorFinal: 1 };
    expect(() => incorporateApprovedAdditive(original, actor, wrongTotal, 3)).toThrow('diverge do Aditivo aprovado');
    const overMeasured = editMeasuredRow(original, actor, 'm1', 'repeaters', { ...newMeasuredRow('prior'), multiplier: repeaters.contracted });
    const flagged = incorporateApprovedAdditive(overMeasured, actor, additive, 3);
    expect(flagged.warnings).toEqual([expect.stringContaining(`Item ${repeaters.item}:`)]);
    expect(additiveQuantityExcesses(flagged.workspace, 'm3').map(line => line.service.id)).toEqual(['repeaters']);
    expect(additiveQuantityExcesses(flagged.workspace, 'm1')).toEqual([]);
    expect(entryFor(flagged.workspace, 'm1', 'repeaters')).toEqual(entryFor(overMeasured, 'm1', 'repeaters'));
  });
  it.each([2, 3])('incorpora aditivo a partir da %iª medição com a 1ª em análise fiscal', async firstNumber => {
    const original = (await setup()).plan.candidate;
    original.periods[0].status = 'in_review';
    const service = original.services.find(item => item.id === 'signs')!;
    const base = { item: service.item, code: '', bank: '', description: service.description,
      quantity: service.contracted, unit: service.unit, unitPriceNoBDI: service.priceNoBDI,
      unitPriceWithBDI: service.priceWithBDI, total: 0, inputs: [] };
    const compositions = [
      { ...base, id: 'adjustment', baseTaskId: service.sourceTaskId, addedQuantity: 2 },
      { ...base, id: 'new', item: '2.1', quantity: 0, addedQuantity: 3, isNewService: true },
    ];
    const additive: Additive = { id: 'contracted', name: 'Aditivo contratado', importedAt: '',
      status: 'aditivo_contratado', version: 1, compositions,
      approvalSnapshots: [{ version: 1, approvedAt: '2026-10-09', bdiPercent: 25, globalDiscountPercent: 0, totals: {}, issues: [], compositions }] };
    const fiscalValues = (w: typeof original) => w.periods.filter(period => period.number < firstNumber)
      .map(period => monthlyLines(w, period.id).map(line => ({
        id: line.service.id, contracted: line.service.contracted, measured: line.qty, financial: line.financial,
      })));
    const before = fiscalValues(original);
    const next = incorporateApprovedAdditive(original, actor, additive, firstNumber).workspace;
    expect(fiscalValues(next)).toEqual(before);
    expect(next.periods).toEqual(original.periods);
    expect(next.entries).toEqual(original.entries);
    expect(next.services.find(item => item.id === service.id)?.additiveAdjustments).toEqual([
      expect.objectContaining({ firstNumber, net: 2 }),
    ]);
    expect(monthlyLines(next, `m${firstNumber}`).map(line => [line.service.id, line.service.contracted])).toEqual(expect.arrayContaining([
      [service.id, service.contracted + 2], ['additive:contracted:new', 3],
    ]));
    expect(incorporateApprovedAdditive(next, actor, additive, firstNumber).workspace).toBe(next);
    const submitted = { ...original, periods: original.periods.map(period => period.number === firstNumber
      ? { ...period, status: 'in_review' as const } : period) };
    expect(() => incorporateApprovedAdditive(submitted, actor, additive, firstNumber)).toThrow(/análise fiscal/);
  });

  it('preserva os centavos aprovados quando o total do aditivo difere do produto da quantidade final', async () => {
    const original = (await setup()).plan.candidate;
    const service = original.services.find(s => s.id === 'signs')!;
    service.contracted = 0.25;
    service.priceNoBDI = 3.10;
    service.priceWithBDI = 3.87;
    const approved = sumMoney([...original.services.map(s => calculateLineTotal(s.priceWithBDI, s.contracted)), 0.96]);
    const composition = { id: 'rounding', item: service.item, code: '', bank: '', description: service.description,
      quantity: 0.25, unit: service.unit, unitPriceNoBDI: 3.10, unitPriceWithBDI: 3.87, total: 0.96,
      inputs: [], baseTaskId: service.sourceTaskId, addedQuantity: 0.25, suppressedQuantity: 0 };
    const additive: Additive = { id: 'ad-rounding', name: 'Aditivo', importedAt: '', compositions: [], status: 'aprovado', version: 1,
      approvalSnapshots: [{ version: 1, approvedAt: '2026-11-05', bdiPercent: 25, globalDiscountPercent: 0,
        totals: { valorFinal: approved }, issues: [], compositions: [composition] }] };
    const next = incorporateApprovedAdditive(original, actor, additive, 3);
    expect(next.contractedValue).toBe(approved);
    expect(monthlyLines(next.workspace, 'm1').find(l => l.service.id === service.id)?.financial.totalContracted).toBe(0.96);
    expect(monthlyLines(next.workspace, 'm3').find(l => l.service.id === service.id)?.financial.totalContracted).toBe(1.92);
    expect(calculateLineTotal(3.87, 0.5)).toBe(1.93);
    const emptyFourth = addMeasuredPeriod(next.workspace, actor);
    const fourth = emptyFourth.periods.at(-1)!.id;
    let measured = editMeasuredRow(emptyFourth, actor, 'm3', service.id, { ...newMeasuredRow('partial'), multiplier: 0.37 });
    measured = editMeasuredRow(measured, actor, fourth, service.id, { ...newMeasuredRow('closing'), multiplier: 0.13 });
    const partial = monthlyLines(measured, 'm3').find(line => line.service.id === service.id)!;
    const closed = monthlyLines(measured, fourth).find(line => line.service.id === service.id)!;
    expect(partial.financial).toMatchObject({ totalPeriod: 1.42, totalAccumulated: 1.42, totalBalance: 0.50 });
    expect(closed.financial).toMatchObject({ totalPeriod: 0.50, totalAccumulated: 1.92, totalBalance: 0 });
    expect(closed).toMatchObject({ qty: 0.13, balance: 0, accumulated: 0.5 });
    expect(monthlyLines(measured, 'm1')).toEqual(monthlyLines(original, 'm1'));
  });
  it('inventário não trunca acima de mil registros', async () => {
    const f = measurementFixture(); f.project.phases[1].tasks[0].dailyLogs = Array.from({ length: 1200 }, (_, i) => ({ id: `l${i}`, date: '2026-09-21', actualQuantity: 0, plannedQuantity: 0 }));
    const p = prepareIncorporation(await createIncorporationBackup(f.project, f.plans, []));
    expect(p.inventory.dailyLogs).toBe(1200); expect(p.candidate.importedKeys).toHaveLength(1200);
  });
  it('isola marcações por obra, medição e serviço, permitindo apenas referência explícita', () => {
    const mark = { id: 'm', name: 'Placas', kind: 'count' as const, page: 1, points: [{ x: 1, y: 1 }], projectId: 'p', measurementId: 'm1', serviceId: 's' };
    expect(measuresForContext([mark], { projectId: 'p', measurementId: 'm2', serviceId: 's' })).toEqual([]);
    expect(measuresForContext([mark], { projectId: 'other', measurementId: 'm1', serviceId: 's' })).toEqual([]);
    expect(measuresForContext([mark], { projectId: 'p', measurementId: 'm1', serviceId: 'other' })).toEqual([]);
    expect(measuresForContext([mark], { taskId: 's', logId: 'm1' })).toEqual([]);
    expect(measuresForContext([mark], { projectId: 'p', measurementId: 'm2', serviceId: 's' }, ['m'])).toEqual([mark]);
  });
  it('mantém a referência compartilhada editável quando excede o contrato', async () => {
    let w = (await setup()).plan.candidate;
    w.services.find(s => s.id === 'repeaters')!.contracted = 29;
    const row = { ...newMeasuredRow('original'), multiplier: 29 };
    w = editMeasuredRow(w, actor, 'm1', 'signs', row);
    w = pasteMeasuredRow(w, actor, 'm1', 'repeaters', { mode: 'reference', projectId: w.projectId, unit: 'UN', source: { measurementId: 'm1', serviceId: 'signs', rowId: row.id }, snapshot: row });
    const next = editMeasuredRow(w, actor, 'm1', 'signs', { ...entryFor(w, 'm1', 'signs').rows[0], multiplier: 30 });
    expect(entryFor(next, 'm1', 'signs').rows[0].multiplier).toBe(30);
    expect(entryFor(next, 'm1', 'repeaters').rows[0].multiplier).toBe(30);
    expect(monthlyLines(next, 'm1').find(line => line.service.id === 'repeaters')?.accumulated).toBe(30);
  });
  it('recorta sem duplicar e impede restauração sobre edição posterior', async () => {
    let w = (await setup()).plan.candidate;
    const row = { ...newMeasuredRow('move'), multiplier: 29 };
    w = editMeasuredRow(w, actor, 'm1', 'signs', row); const id = w.audit.at(-1)!.id;
    w = pasteMeasuredRow(w, actor, 'm2', 'signs', { mode: 'cut', projectId: w.projectId, unit: 'UN', source: { measurementId: 'm1', serviceId: 'signs', rowId: row.id }, snapshot: row });
    expect(entryFor(w, 'm1', 'signs').rows).toEqual([]); expect(entryFor(w, 'm2', 'signs').rows[0].multiplier).toBe(29);
    expect(() => undoMeasuredOperation(w, actor, id)).toThrow('edição posterior');
  });
  it('exporta os mesmos números monetários e acumulados da tela', async () => {
    let w = (await setup()).plan.candidate;
    w = editMeasuredRow(w, actor, 'm1', 'signs', { ...newMeasuredRow(), multiplier: 3 });
    const exported = monthlyExportRows(w, 'm1'); const line = exported.find(row => row[0] === '1.1.2')!;
    expect(line[4]).toBe(3); expect(line[7]).toBe(37.5); expect(exported.at(-1)?.[7]).toBe(monthlyTotal(w, 'm1'));
  });
  it('não omite silenciosamente serviço fiscal ausente da Produção atual', async () => {
    const f = measurementFixture();
    f.project.measurements![0].status = 'approved';
    f.project.measurements![0].items.push({ taskId: 'removed-task', item: '1.9', phaseId: 'old', phaseChain: 'Prédio antigo', description: 'Serviço antigo', unit: 'UN', itemCode: '', priceBank: '', qtyContracted: 30, qtyPriorAccum: 0, qtyProposed: 29, unitPriceNoBDI: 10, unitPriceWithBDI: 12.5 });
    const backup = await createIncorporationBackup(f.project, f.plans, []);
    expect(prepareIncorporation(backup).issues.map(i => i.code)).toContain('unmapped-snapshot');
    expect(backup.project.measurements![0].items[0].qtyProposed).toBe(29);
  });
});
