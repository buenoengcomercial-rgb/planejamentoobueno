import { describe, expect, it } from 'vitest';
import type { Project, Task } from '@/types/project';
import { buildPhysicalFinancialSchedule, monthRange, monthlyPeriodLabel } from './physicalFinancialSchedule';
import { buildSchedulePdfData, buildSchedulePdfDocument } from './schedulePdf';

const task: Task = {
  id: 'partial', phase: 'systems', contractItem: '2.1.1', name: 'Montagem do sistema de proteção',
  startDate: '2026-11-13', duration: 1, quantity: 10, unit: 'UN', unitPrice: 100, percentComplete: 50,
  dependencies: ['MARCO-INTERNO'], responsible: '', materials: [], level: 0,
};
const project: Project = {
  id: 'obra', name: 'Palácio Rio Madeira', startDate: '2026-08-24', endDate: '2027-05-14', totalBudget: 1000,
  contractInfo: { contractNumber: '123/2026', location: 'Porto Velho', contractor: 'SUGESP' },
  phases: [
    { id: 'root', name: 'Proteção contra incêndio', customNumber: '2', tasks: [], color: '#fff' },
    { id: 'systems', parentId: 'root', name: 'Hidrantes', tasks: [
      task,
      { ...task, id: 'complete', contractItem: '2.1.2', name: 'Serviço medido', percentComplete: 100 },
      { ...task, id: 'unscheduled', contractItem: '2.1.3', name: 'Conjunto sem programação', percentComplete: 0, startDate: '', duration: 0 },
      { ...task, id: 'MARCO-INTERNO', name: 'Marco de liberação interno', scheduleDisplayKind: 'release' },
      { ...task, id: 'history', name: 'Parcela histórica sintética', scheduleDisplayKind: 'history' },
    ], color: '#fff' },
  ],
};

function inputForPdf() {
  const { rows } = buildPhysicalFinancialSchedule(project, null, []);
  const partial = rows.find(row => row.id === 'partial')!;
  partial.measured = { '2026-09': { quantity: 5, value: 500 } };
  partial.planned = { '2027-01': { quantity: 5, value: 500 } };
  partial.manual = true;
  const complete = rows.find(row => row.id === 'complete')!;
  complete.measured = { '2026-10': { quantity: 10, value: 1000 } };
  return { project, monthlyRows: new Map(rows.map(row => [row.id, row])), measurementValues: { '2026-09': 500, '2026-10': 1000 } };
}

function pageContents(doc: Awaited<ReturnType<typeof buildSchedulePdfDocument>>) {
  // jsPDF stores one array of PDF commands per page after the unused index zero.
  return (doc.internal.pages as unknown as string[][]).slice(1).map(page => page.join('\n'));
}

describe('PDF do cronograma oficial', () => {
  it('consolida a EAP, omite os meses vazios e não programa serviços integralmente executados', () => {
    const input = inputForPdf();
    const data = buildSchedulePdfData(input);
    expect(data.months).toEqual(['2026-09', '2026-10', '2027-01']);
    expect(data.groups.map(group => group.title)).toEqual(['2 Proteção contra incêndio / 2.1 Hidrantes']);
    const rows = Object.fromEntries(data.groups[0].rows.map(row => [row.code, row]));
    expect(Object.keys(rows)).toHaveLength(3);
    expect([...rows['2.1.1'].measured]).toEqual([['2026-09', '50,00%']]);
    expect([...rows['2.1.1'].planned]).toEqual([['2027-01', '50,00%']]);
    expect([...rows['2.1.2'].planned]).toEqual([]);
    expect(rows['2.1.3'].note).toBe('Sem mês programado');
    expect(data.measurementValues).toEqual(input.measurementValues);
    expect(project.phases[1].tasks[0].dependencies).toEqual(['MARCO-INTERNO']);
  });

  it('preserva um mês inicial que tem execução, mesmo antes da primeira competência', () => {
    const input = inputForPdf();
    const partial = input.monthlyRows.get(task.id)!;
    partial.measured = { '2026-08': { quantity: 5, value: 500 } };
    expect(buildSchedulePdfData(input).months[0]).toBe('2026-08');
  });

  it('preserva a competência com valor de medição mesmo sem parcela associada', () => {
    const input = inputForPdf();
    const measurementValues = { ...input.measurementValues, '2026-12': 100 };
    expect(buildSchedulePdfData({ ...input, measurementValues }).months).toEqual(['2026-09', '2026-10', '2026-12', '2027-01']);
  });

  it('oculta competências futuras sem valor e detalha duas medições em dezembro', async () => {
    const input = inputForPdf();
    const measurementValues = { ...input.measurementValues, '2026-12': 300, '2027-06': 0 };
    const measurementPeriodValues = { '2026-12': [
      { number: 4, value: 200, draft: true }, { number: 5, value: 100, draft: true },
    ] };
    expect(buildSchedulePdfData({ ...input, measurementValues }).months).toEqual(['2026-09', '2026-10', '2026-12', '2027-01']);
    const doc = await buildSchedulePdfDocument({ ...input, measurementValues, measurementPeriodValues });
    const [content] = pageContents(doc);
    expect(content).toContain('4ª: 200,00*');
    expect(content).toContain('5ª: 100,00*');
    expect(content).not.toContain('junho');
  });

  it('coloca todos os meses com dados na mesma página A4 e encurta somente a descrição impressa', async () => {
    const input = inputForPdf();
    const partial = input.monthlyRows.get(task.id)!;
    partial.planned = { '2027-05': { quantity: 5, value: 500 } };
    partial.name = `${'Montagem completa do sistema de protecao com fornecimento de materiais e testes. '.repeat(8)} DESCRICAO-FINAL`;
    const doc = await buildSchedulePdfDocument(input);
    expect(doc.internal.pageSize.getWidth()).toBeCloseTo(297);
    expect(doc.internal.pageSize.getHeight()).toBeCloseTo(210);
    expect(doc.getNumberOfPages()).toBe(1);
    const [content] = pageContents(doc);
    for (const text of ['Palácio Rio Madeira', 'Contrato 123/2026', '2.1.1', 'Montagem completa',
      '500,00', '1.000,00', 'setembro', 'outubro', 'maio',
      'Conjunto sem', 'Sem mês programado']) expect(content).toContain(text);
    expect(content).not.toMatch(/agosto|novembro|dezembro|janeiro|fevereiro|março|abril|DESCRICAO-FINAL|Predecessora|MARCO-INTERNO|Marco de liberação interno|Parcela histórica sintética/);
    expect(partial.name).toContain('DESCRICAO-FINAL');
  });

  it.each([false, true])('mantém todas as competências no A4, incluindo as do aditivo (por capítulos: %s)', async byChapter => {
    const months = monthRange('2026-09', '2027-09');
    const input = inputForPdf();
    const partial = input.monthlyRows.get(task.id)!;
    partial.planned = Object.fromEntries(months.slice(4).map(month => [month, { quantity: 0.625, value: 62.50 }]));
    const measurementValues = { ...input.measurementValues, '2026-11': 1823456.78, '2026-12': 963624.35 };
    const measurementPeriodValues = { '2026-12': [
      { number: 4, value: 733624.35, draft: true }, { number: 5, value: 230000, draft: false },
    ] };
    const doc = await buildSchedulePdfDocument({ ...input, measurementValues, measurementPeriodValues, byChapter });
    expect(doc.internal.pageSize.getWidth()).toBeCloseTo(297);
    expect(doc.getNumberOfPages()).toBe(1);
    const [content] = pageContents(doc);
    const labels = Array.from(content.matchAll(/^\((.*)\) Tj$/gm), match => match[1]);
    const printedMonths = labels.flatMap((text, index) => /^20\d{2}$/.test(labels[index + 1] ?? '')
      ? [`${text}/${labels[index + 1]}`] : []);
    expect(printedMonths).toEqual(months.map(monthlyPeriodLabel));
    expect(content).toContain('1.823.456,78');
    expect(content).toContain('4ª: 733.624,35*');
    expect(content).toContain('5ª: 230.000,00');
  });

  it('usa A3 para um período mais longo sem dividir os meses', async () => {
    const input = inputForPdf();
    const months = monthRange('2026-09', '2028-06');
    const measurementValues = Object.fromEntries(months.map(month => [month, 100]));
    const doc = await buildSchedulePdfDocument({ ...input, measurementValues });
    expect(doc.internal.pageSize.getWidth()).toBeCloseTo(420);
    expect(doc.getNumberOfPages()).toBe(1);
    const [content] = pageContents(doc);
    for (const month of months) expect(content).toContain(`(${monthlyPeriodLabel(month).split('/')[0]}) Tj`);
  });

  it('gera o cabeçalho com o nome da obra quando os dados contratuais não foram cadastrados', async () => {
    const doc = await buildSchedulePdfDocument({ ...inputForPdf(), project: { ...project, contractInfo: undefined } });
    const [firstPage] = pageContents(doc);
    expect(firstPage).toContain('Palácio Rio Madeira');
    expect(firstPage).not.toMatch(/Contratante:|Contratada:|undefined/);
  });

  it('reúne as parcelas dos subcapítulos numa única linha do capítulo principal', async () => {
    const doc = await buildSchedulePdfDocument({ ...inputForPdf(), byChapter: true });
    const [content] = pageContents(doc);
    expect(doc.getNumberOfPages()).toBe(1);
    expect(content.match(/2 Proteção contra incêndio/g)).toHaveLength(1);
    expect(content).toContain('Cronograma por capítulos');
    expect(content).toContain('setembro');
    expect(content).toContain('janeiro');
    expect(content).toContain('1.000,00');
    expect(content).not.toMatch(/Hidrantes|2\.1\.1|Montagem do sistema|novembro/);
  });

  it('imprime percentuais do valor do capítulo, com execução e saldo no mesmo mês', async () => {
    const input = inputForPdf();
    const first = input.monthlyRows.get('partial')!;
    const second = input.monthlyRows.get('complete')!;
    first.contractedValue = 1000;
    first.planned = { '2026-09': { quantity: 5, value: 500 } };
    second.contractedValue = 3000;
    second.measured = { '2026-09': { quantity: 10, value: 3000 } };
    input.monthlyRows.get('unscheduled')!.contractedValue = 1000;
    const doc = await buildSchedulePdfDocument({ ...input, byChapter: true });
    const [content] = pageContents(doc);
    expect(content).toContain('Percentuais mensais sobre o valor contratado de cada capítulo');
    expect(content).toContain('(70,00%) Tj');
    expect(content).toContain('(10,00%) Tj');
    expect(doc.getNumberOfPages()).toBe(1);
  });

  it('imprime o valor e percentual acumulados após o último capítulo, somando dezembro uma vez', async () => {
    const input = inputForPdf();
    const doc = await buildSchedulePdfDocument({
      ...input, byChapter: true, contractedValue: 2000,
      measurementValues: { '2026-09': 500.01, '2026-10': 999.99, '2026-12': 600, '2027-02': -100 },
      measurementPeriodValues: { '2026-12': [
        { number: 4, value: 400, draft: false }, { number: 5, value: 200, draft: true },
      ] },
    });
    expect(doc.getNumberOfPages()).toBe(1);
    const [content] = pageContents(doc);
    const [chapters, accumulated] = content.split('(Acumulado da obra) Tj');
    expect(chapters).toContain('2 Proteção contra incêndio');
    expect(accumulated.match(/^\((.*)\) Tj$/gm)).toEqual([
      '(500,01) Tj', '(25,00%) Tj',
      '(1.500,00) Tj', '(75,00%) Tj',
      '(2.100,00) Tj', '(105,00%) Tj',
      '(2.100,00) Tj', '(105,00%) Tj',
      '(2.000,00) Tj', '(100,00%) Tj',
      '(Página 1 de 1) Tj',
    ]);
  });

  it('imprime o acumulado do PDF detalhado uma única vez após a última atividade', async () => {
    const input = inputForPdf();
    const tasks = Array.from({ length: 80 }, (_, index) => ({
      ...task, id: `atividade-${index}`, contractItem: `2.1.${index + 1}`, name: `Atividade ${index + 1}`,
    }));
    input.monthlyRows.clear();
    const doc = await buildSchedulePdfDocument({
      ...input, contractedValue: 1500,
      project: { ...project, phases: [{ ...project.phases[0], tasks }] },
    });
    const pages = pageContents(doc);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.slice(0, -1).join('')).not.toContain('Acumulado da obra');
    const lastPage = pages.at(-1)!;
    expect(lastPage.split('Acumulado da obra')).toHaveLength(2);
    expect(lastPage.lastIndexOf('Atividade 80')).toBeGreaterThanOrEqual(0);
    expect(lastPage.indexOf('Acumulado da obra')).toBeGreaterThan(lastPage.lastIndexOf('Atividade 80'));
    expect(lastPage).toContain('(100,00%) Tj');
  });

  it('informa quando não há atividades para exportar', async () => {
    const input = inputForPdf();
    await expect(buildSchedulePdfDocument({ ...input, project: { ...project, phases: [], contractInfo: undefined } }))
      .rejects.toThrow('O cronograma está sem atividades para exportar.');
  });
});
