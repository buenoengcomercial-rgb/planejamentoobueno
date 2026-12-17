import type { jsPDF } from 'jspdf';
import type { CellInput } from 'jspdf-autotable';
import type { Project } from '@/types/project';
import { calculateLineTotal, sumMoney } from './financialEngine';
import { flattenPhasesByChapter, getChapterNumbering } from './chapters';
import { isStatusOnlySuspension, type AdditiveScheduleSuspensionMeta } from './additiveSchedule';
import { executionMonth } from './monthlyExecution';
import { resolveObraConfig } from './obraConfig';
import { monthRange, monthlyPercentage, monthlyPeriodLabel, type buildPhysicalFinancialSchedule } from './physicalFinancialSchedule';
import { operationalEndDate } from './scheduleCalendar';
import { sortTasksForSchedule } from './taskOrdering';
import { flattenTaskTree } from './taskTree';

type MonthlyRow = ReturnType<typeof buildPhysicalFinancialSchedule>['rows'][number];
interface SchedulePdfInput {
  project: Project;
  monthlyRows: ReadonlyMap<string, MonthlyRow>;
  measurementValues?: Readonly<Record<string, number>>;
  measurementPeriodValues?: Readonly<Record<string, Array<{ number: number; value: number; draft: boolean }>>>;
  contractedValue?: number;
  suspensionMap?: Readonly<Record<string, AdditiveScheduleSuspensionMeta>>;
  byChapter?: boolean;
}

const money = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const margin = 10;
const rowFontSize = 9;
const codeWidth = 15;
const progressWidth = 16;
const preferredMonthWidth = 21;
const monthPadding = 0.7;
const minimumMonthFont = 7;

function shortActivityName(doc: jsPDF, name: string, width: number): string {
  const lines: string[] = doc.splitTextToSize(name.replace(/\s+/g, ' ').trim(), width);
  if (lines.length <= 2) return lines.join('\n');
  let last = lines[1];
  while (last && doc.getTextWidth(`${last}…`) > width) {
    const boundary = last.lastIndexOf(' ');
    last = last.slice(0, boundary > 0 ? boundary : -1);
  }
  return `${lines[0]}\n${last}…`;
}

export function buildSchedulePdfData({ project, monthlyRows, measurementValues = {}, suspensionMap = {} }: SchedulePdfInput) {
  const phases = flattenPhasesByChapter(project);
  const phaseById = new Map(phases.map(phase => [phase.id, phase]));
  const numbers = getChapterNumbering(project);
  const calendar = resolveObraConfig(project);
  const months = new Set<string>();
  const includeMonth = (month: string | undefined) => {
    if (month && executionMonth(`${month}-01`)) months.add(month);
  };
  Object.entries(measurementValues).forEach(([month, value]) => { if (value !== 0) includeMonth(month); });

  const groups = phases.flatMap(phase => {
    const rows = sortTasksForSchedule(flattenTaskTree(phase.tasks)).flatMap(task => {
      if (task.scheduleDisplayKind === 'history' || task.scheduleDisplayKind === 'release'
        || suspensionMap[task.id]?.kind === 'proposed') return [];
      const monthly = monthlyRows.get(task.id);
      const measured = new Map<string, string>();
      const planned = new Map<string, string>();
      const measuredValues = new Map<string, number>();
      const plannedValues = new Map<string, number>();
      const addPortions = (target: Map<string, string>, values: Map<string, number>, portions: MonthlyRow['measured'] | undefined) => {
        for (const [month, cell] of Object.entries(portions ?? {})) {
          if (cell.quantity === 0 || !executionMonth(`${month}-01`)) continue;
          target.set(month, monthly?.quantity ? monthlyPercentage(cell.quantity / monthly.quantity) : '');
          if (monthly) values.set(month, cell.value);
          includeMonth(month);
        }
      };
      const progress = Math.min(100, Math.max(0, task.physicalProgress ?? task.percentComplete));
      const suspended = isStatusOnlySuspension(suspensionMap[task.id]);
      addPortions(measured, measuredValues, monthly?.measured);
      if (!suspended && progress < 100 && (!monthly || monthly.balance > 0)) {
        const segments = task.operationalReschedule?.monthlySegments;
        if (monthly?.manual) {
          addPortions(planned, plannedValues, monthly.planned);
        } else if (segments?.length) {
          const quantities: MonthlyRow['planned'] = {};
          for (const segment of segments) {
            const month = executionMonth(segment.startDate);
            if (!month) continue;
            (quantities[month] ??= { quantity: 0, value: 0 }).quantity += segment.quantity;
          }
          for (const [month, cell] of Object.entries(quantities)) {
            const allocation = monthly?.planned[month];
            if (allocation?.quantity === cell.quantity) cell.value = allocation.value;
            else if (monthly?.quantity) cell.value = calculateLineTotal(monthly.contractedValue / monthly.quantity, cell.quantity);
          }
          addPortions(planned, plannedValues, quantities);
        } else {
          const start = task.startDate;
          const first = executionMonth(start);
          const last = first && task.duration > 0 ? executionMonth(operationalEndDate(start, task.duration, calendar)) : undefined;
          if (first && last) for (const month of monthRange(first, last)) {
            planned.set(month, '');
            const allocation = monthly?.planned[month];
            if (allocation) plannedValues.set(month, allocation.value);
            includeMonth(month);
          }
        }
      }
      const note = suspensionMap[task.id]?.scheduleState === 'fully_suppressed' ? 'Item suprimido'
        : suspended ? 'Aguardando aditivo'
        : progress >= 100 && !measured.size ? 'Concluído · mês sem registro na Medição'
        : progress < 100 && !planned.size && (!monthly || monthly.balance > 0) ? 'Sem mês programado' : '';
      return [{ code: monthly?.code || task.contractItem || '', name: monthly?.name || task.name, note, progress, measured, planned,
        contractedValue: monthly?.contractedValue ?? 0, measuredValues, plannedValues }];
    });
    if (!rows.length) return [];
    const trail = [phase];
    const seen = new Set([phase.id]);
    let parent = phase.parentId && phaseById.get(phase.parentId);
    while (parent && !seen.has(parent.id)) {
      trail.unshift(parent);
      seen.add(parent.id);
      parent = parent.parentId && phaseById.get(parent.parentId);
    }
    const title = trail.map(item => `${numbers.get(item.id)} ${item.name}`).join(' / ');
    return [{ title, root: trail[0], rows }];
  });
  return { groups, months: [...months].sort(), measurementValues, numbers };
}

export async function buildSchedulePdfDocument(input: SchedulePdfInput): Promise<jsPDF> {
  const { project, byChapter = false } = input;
  const { groups, months, measurementValues, numbers } = buildSchedulePdfData(input);
  if (!groups.length) throw new Error('O cronograma está sem atividades para exportar.');
  const [{ jsPDF }, { autoTable }] = await Promise.all([import('jspdf'), import('jspdf-autotable')]);
  const contractedValue = input.contractedValue
    ?? (sumMoney(Array.from(input.monthlyRows.values(), row => row.contractedValue)) || project.totalBudget);
  let accumulated = 0;
  const accumulatedLabels = months.map(month => {
    accumulated = sumMoney([accumulated, measurementValues[month]]);
    return [money.format(accumulated), contractedValue > 0 ? monthlyPercentage(accumulated / contractedValue) : '—'];
  });
  const monthHeaders = months.map(month => {
    const periods = input.measurementPeriodValues?.[month] ?? [];
    return [
      ...monthlyPeriodLabel(month).split('/'),
      ...(measurementValues[month] === undefined ? [] : [money.format(measurementValues[month])]),
      ...(periods.length > 1 ? periods.map(period => `${period.number}ª: ${money.format(period.value)}${period.draft ? '*' : ''}`) : []),
    ];
  });
  const fixedWidth = byChapter ? 0 : codeWidth + progressWidth;
  const minimumDescriptionWidth = byChapter ? 58 : 44;
  const pageOptions = { orientation: 'landscape', unit: 'mm', compress: true } as const;
  const a4 = new jsPDF({ ...pageOptions, format: 'a4' });
  a4.setFont('helvetica', 'bold').setFontSize(minimumMonthFont);
  const minimumMonthWidths = monthHeaders.map(lines => lines.reduce((widest, line) =>
    Math.max(widest, a4.getTextWidth(line) + 2 * monthPadding + 0.2), 14));
  const minimumCalendarWidth = minimumMonthWidths.reduce((total, column) => total + column, 0);
  const requiredWidth = Math.ceil(2 * margin + fixedWidth + minimumDescriptionWidth + minimumCalendarWidth);
  const doc = requiredWidth <= 297 ? a4 : new jsPDF({
    ...pageOptions,
    format: requiredWidth <= 420 ? 'a3' : [requiredWidth, 297],
  });
  const reportName = byChapter ? 'Cronograma por capítulos' : 'Cronograma da obra';
  doc.setProperties({ title: `${reportName} - ${project.name}` });
  doc.setLineHeightFactor(1.1);

  const width = doc.internal.pageSize.getWidth() - 2 * margin;
  const contract = project.contractInfo;
  const identification = [
    contract?.location,
    contract?.contractNumber && `Contrato ${contract.contractNumber}`,
  ].filter(Boolean).join('  |  ');
  const parties = [
    contract?.contractor && `Contratante: ${contract.contractor}`,
    contract?.contracted && `Contratada: ${contract.contracted}`,
  ].filter(Boolean).join('  |  ');
  doc.setFont('helvetica', 'bold').setFontSize(15);
  const titleLines: string[] = doc.splitTextToSize(project.name, width);
  doc.setFont('helvetica', 'normal').setFontSize(9);
  const metadataLines: string[] = [identification, parties].filter(Boolean).flatMap(line => doc.splitTextToSize(line, width));
  const legendY = 18 + titleLines.length * 6 + metadataLines.length * 4;
  const tableTop = legendY + (byChapter ? 10 : 6);
  const period = months.length ? [months[0], ...(months.length > 1 ? [months.at(-1)!] : [])].map(monthlyPeriodLabel).join(' a ') : '';
  type Portions = Pick<typeof groups[number]['rows'][number], 'measured' | 'planned'>;
  const chapters = new Map<string, {
    title: string;
    contracted: number;
    measured: Map<string, number>;
    planned: Map<string, number>;
  }>();
  if (byChapter) for (const group of groups) {
    const chapter = chapters.get(group.root.id) ?? {
      title: `${numbers.get(group.root.id)} ${group.root.name}`,
      contracted: 0,
      measured: new Map<string, number>(),
      planned: new Map<string, number>(),
    };
    for (const row of group.rows) {
      chapter.contracted += row.contractedValue;
      for (const [target, visible, values] of [
        [chapter.measured, row.measured, row.measuredValues],
        [chapter.planned, row.planned, row.plannedValues],
      ] as const) for (const month of visible.keys()) {
        target.set(month, (target.get(month) ?? 0) + (values.get(month) ?? 0));
      }
    }
    chapters.set(group.root.id, chapter);
  }

  function drawHeader() {
    doc.setTextColor('#0f172a').setFont('helvetica', 'bold').setFontSize(15);
    doc.text(titleLines, margin, 14);
    doc.setFont('helvetica', 'normal').setFontSize(9);
    const subheading = 13 + titleLines.length * 6;
    doc.text(`${reportName}${period ? ` · ${period}` : ''}`, margin, subheading);
    if (metadataLines.length) doc.text(metadataLines, margin, subheading + 4);
    doc.setFillColor('#bbf7d0').rect(margin, legendY - 3, 4, 3, 'F');
    doc.text('Execução medida', margin + 6, legendY);
    doc.setFillColor('#dbeafe').rect(margin + 42, legendY - 3, 4, 3, 'F');
    doc.text('Saldo planejado', margin + 48, legendY);
    doc.text('Valores das medições por competência (R$)', margin + 86, legendY);
    if (Object.values(input.measurementPeriodValues ?? {}).some(periods => periods.some(item => item.draft)))
      doc.text('* valor em minuta, sujeito a conferência fiscal', margin + 184, legendY);
    if (byChapter) doc.text('Percentuais mensais sobre o valor contratado de cada capítulo', margin, legendY + 4);
  }

  const leadingColumns = byChapter ? 1 : 3;
  const preferredCalendarWidth = minimumMonthWidths.reduce((total, column) => total + Math.max(column, preferredMonthWidth), 0);
  const calendarWidth = Math.min(preferredCalendarWidth, width - fixedWidth - minimumDescriptionWidth);
  const descriptions = width - calendarWidth - fixedWidth;
  const growth = preferredCalendarWidth === minimumCalendarWidth ? 0
    : (calendarWidth - minimumCalendarWidth) / (preferredCalendarWidth - minimumCalendarWidth);
  const monthWidths = minimumMonthWidths.map(column => column + growth * Math.max(0, preferredMonthWidth - column));
  doc.setFont('helvetica', 'bold').setFontSize(rowFontSize);
  const fitMonthFont = (lines: string[], index: number) => {
    const widest = lines.reduce((max, line) => Math.max(max, doc.getTextWidth(line)), 1);
    return Math.min(rowFontSize, rowFontSize * (monthWidths[index] - 2 * monthPadding - 0.2) / widest);
  };
  const monthFonts = monthHeaders.map(fitMonthFont);
  const accumulatedFonts = accumulatedLabels.map(fitMonthFont);
  const body: CellInput[][] = [];
  const portions = new Map<number, Portions>();
  function addRow(labels: CellInput[], row: Portions) {
    portions.set(body.length, row);
    body.push([...labels, ...months.map(month => ({ content: '', styles: {
      minCellHeight: row.measured.has(month) && row.planned.has(month) ? 12 : 0,
    } }))]);
  }
  doc.setFont('helvetica', 'normal').setFontSize(rowFontSize);
  if (byChapter) {
    for (const chapter of chapters.values()) {
      const labels = (values: Map<string, number>) => new Map([...values].map(([month, value]) => [
        month, chapter.contracted > 0 && value !== 0 ? monthlyPercentage(value / chapter.contracted) : '',
      ]));
      addRow([{ content: chapter.title, styles: { fontStyle: 'bold' } }], {
        measured: labels(chapter.measured), planned: labels(chapter.planned),
      });
    }
  } else {
    for (const group of groups) {
      body.push([{ content: group.title, colSpan: leadingColumns + months.length,
        styles: { fillColor: '#e2e8f0', fontStyle: 'bold', halign: 'left' } }]);
      for (const row of group.rows) {
        const name = shortActivityName(doc, row.name, descriptions - 4);
        addRow([row.code || '—', row.note ? `${name}\n${row.note}` : name, monthlyPercentage(row.progress / 100)], row);
      }
    }
  }
  const accumulatedStyle = { fillColor: '#e2e8f0', fontStyle: 'bold' as const };
  body.push([
    { content: 'Acumulado da obra', colSpan: leadingColumns, styles: { ...accumulatedStyle, halign: 'left' } },
    ...accumulatedLabels.map<CellInput>((lines, index) => ({
      content: lines.join('\n'),
      styles: { ...accumulatedStyle, halign: 'center', fontSize: accumulatedFonts[index],
        cellPadding: { top: 1.4, bottom: 1.4, left: monthPadding, right: monthPadding } },
    })),
  ]);
  autoTable(doc, {
    theme: 'grid',
    tableWidth: width,
    head: [[
      ...(byChapter ? ['Capítulo'] : ['EAP', 'Atividade', 'Execução\n(%)']),
      ...monthHeaders.map<CellInput>((lines, index) => ({
        content: lines.join('\n'),
        styles: { halign: 'center', fontSize: monthFonts[index],
          cellPadding: { top: 1.2, bottom: 1.2, left: monthPadding, right: monthPadding } },
      })),
    ]],
    body,
    margin: { top: tableTop, bottom: 14, left: margin, right: margin },
    showHead: 'everyPage',
    rowPageBreak: 'avoid',
    styles: { font: 'helvetica', fontSize: rowFontSize, cellPadding: { top: 1.4, bottom: 1.4, left: 2, right: 2 },
      textColor: '#0f172a', lineColor: '#e2e8f0',
      valign: 'middle', overflow: 'linebreak' },
    headStyles: { fillColor: '#334155', textColor: '#ffffff' },
    columnStyles: {
      ...(byChapter ? { 0: { cellWidth: descriptions } } : {
        0: { cellWidth: codeWidth, cellPadding: { top: 1.4, bottom: 1.4, left: 1.4, right: 1.4 } },
        1: { cellWidth: descriptions }, 2: { cellWidth: progressWidth, halign: 'right' as const },
      }),
      ...Object.fromEntries(months.map((_, column) => [column + leadingColumns, { cellWidth: monthWidths[column], halign: 'center' }])),
    },
    willDrawPage: drawHeader,
    didDrawCell: ({ section, column, row, cell }) => {
      const monthIndex = column.index - leadingColumns;
      const month = months[monthIndex];
      const task = portions.get(row.index);
      if (section !== 'body' || !month || !task) return;
      const measured = task.measured.get(month);
      const planned = task.planned.get(month);
      const bars = [
        { text: measured, fill: '#bbf7d0', ink: '#14532d' },
        { text: planned, fill: '#dbeafe', ink: '#1e3a8a' },
      ].filter(bar => bar.text !== undefined);
      bars.forEach((bar, order) => {
        const center = cell.y + cell.height / 2 + (order - (bars.length - 1) / 2) * 5;
        doc.setFillColor(bar.fill).roundedRect(cell.x + 1, center - 2, cell.width - 2, 4, 0.8, 0.8, 'F');
        if (bar.text) {
          doc.setFont('helvetica', 'normal').setFontSize(monthFonts[monthIndex]).setTextColor(bar.ink);
          doc.text(bar.text, cell.x + cell.width / 2, center, { align: 'center', baseline: 'middle' });
        }
      });
    },
  });
  const pageCount = doc.getNumberOfPages();
  for (let page = 1; page <= pageCount; page++) {
    doc.setPage(page).setFont('helvetica', 'normal').setFontSize(9).setTextColor('#475569');
    doc.text(`Página ${page} de ${pageCount}`, margin + width, doc.internal.pageSize.getHeight() - 7, { align: 'right' });
  }
  return doc;
}

export async function exportSchedulePdf(input: SchedulePdfInput) {
  const document = await buildSchedulePdfDocument(input);
  const name = input.project.name.trim().replace(/[<>:"/\\|?*]/g, '-');
  document.save(`${input.byChapter ? 'Cronograma por capítulos' : 'Cronograma'} - ${name || 'Obra'}.pdf`);
}
