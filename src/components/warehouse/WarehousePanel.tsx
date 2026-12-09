import type { Project, WarehouseAuditActor } from '@/types/project';
import {
  panelSummary,
  computeWarehouseRows,
  ensureWarehouse,
  computeWarehouseUsageByChapter,
  computeWarehouseMonthlyCosts,
  upsertFiscalNote,
} from '@/lib/warehouse';
import { useMemo, useState } from 'react';
import { AlertTriangle, PackagePlus, ClipboardList, FileWarning, MapPinned, ReceiptText, CalendarDays, LayoutDashboard } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { WarehouseSectionHeader } from './WarehouseVisual';
import { toast } from 'sonner';
import type { CustodySummaryState } from '@/hooks/useWarehouseCustodySummary';

export interface WarehousePanelPlanning {
  ready: boolean;
  loading: boolean;
  error: string | null;
  load: () => void;
  warehouseVersion?: number | null;
}

interface Props {
  project: Project;
  onProjectChange: (next: Project) => void;
  onCommitWarehouseScoped?: (next: Project, domain: 'receipt', expectedBase?: Project) => Promise<Project>;
  auditActor?: WarehouseAuditActor;
  planning?: WarehousePanelPlanning;
  custody?: CustodySummaryState;
}

const StatCard = ({ label, value, tone, hint }: { label: string; value: string | number; tone?: 'ok' | 'warn' | 'danger' | 'primary'; hint?: string }) => {
  const toneClass =
    tone === 'ok' ? 'text-success' :
    tone === 'warn' ? 'text-warning' :
    tone === 'danger' ? 'text-destructive' :
    tone === 'primary' ? 'text-primary' : 'text-foreground';
  const surfaceClass =
    tone === 'ok' ? 'border-success/25 bg-success/5' :
    tone === 'warn' ? 'border-warning/30 bg-warning/5' :
    tone === 'danger' ? 'border-destructive/25 bg-destructive/5' :
    tone === 'primary' ? 'border-primary/25 bg-primary/5' : 'border-border bg-card';
  return (
    <div className={`rounded-xl border p-4 shadow-sm ${surfaceClass}`}>
      <div className="text-sm font-bold text-muted-foreground">{label}</div>
      <div className={`mt-1 text-xl font-extrabold tabular-nums ${toneClass}`}>{typeof value === 'number' ? value.toLocaleString('pt-BR', { maximumFractionDigits: 2 }) : value}</div>
      {hint && <div className="mt-1 text-sm text-muted-foreground">{hint}</div>}
    </div>
  );
};

function moneyBR(value: number) {
  return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function dateBR(value?: string) {
  if (!value) return '-';
  const [year, month, day] = value.slice(0, 10).split('-');
  if (!year || !month || !day) return value;
  return `${day}/${month}/${year}`;
}

export default function WarehousePanel({ project, onProjectChange, onCommitWarehouseScoped, auditActor, planning, custody }: Props) {
  const [selectedMonthKey, setSelectedMonthKey] = useState<string | null>(null);
  const planningReady = planning?.ready ?? true;
  const rows = useMemo(
    () => computeWarehouseRows(project, { materialOnly: true, confirmedOnly: true, includeManual: true,
      includePlanning: planningReady, includeValuation: false }),
    [project, planningReady],
  );
  const s = useMemo(() => panelSummary(project, rows), [project, rows]);
  const usageByChapter = useMemo(() => planningReady ? computeWarehouseUsageByChapter(project) : null, [project, planningReady]);
  const monthlyCosts = useMemo(() => computeWarehouseMonthlyCosts(project), [project]);
  const wh = ensureWarehouse(project).warehouse!;
  const underMin = rows.filter(r => r.underMin).slice(0, 8);
  const hasMovements = wh.movements.length > 0;
  const selectedMonth = monthlyCosts.find(row => row.monthKey === selectedMonthKey) ?? monthlyCosts[0];

  const updatePaymentStatus = (noteId: string, invoiceId: string, status: 'aberta' | 'paga') => {
    const note = wh.fiscalNotes.find(n => n.id === noteId);
    if (!note) return;
    const currentInvoices = note.invoices ?? [];
    const existing = currentInvoices.find(inv => inv.id === invoiceId);
    const invoices = existing
      ? currentInvoices.map(inv => inv.id === invoiceId ? { ...inv, status } : inv)
      : [
          ...currentInvoices,
          {
            id: invoiceId,
            number: note.invoiceNumber,
            dueDate: note.issueDate,
            amount: Number(note.totalAmount || 0),
            status,
          },
        ];
    const next = upsertFiscalNote(project, { ...note, invoices, updatedAt: new Date().toISOString() }, auditActor, true);
    if (onCommitWarehouseScoped) {
      void onCommitWarehouseScoped(next, 'receipt').catch(error => toast.error((error as Error).message));
    } else if (import.meta.env.MODE === 'test') {
      onProjectChange(next);
    } else {
      toast.error('A transação segura de recebimento ainda não está disponível. Nada foi gravado.');
    }
  };

  return (
    <div className="space-y-3">
      <section className="overflow-hidden rounded-xl border bg-card shadow-sm">
        <WarehouseSectionHeader icon={LayoutDashboard} title="Painel do almoxarifado" description="Veja primeiro o que precisa de atenção." help="Os indicadores resumem perdas, estoque baixo, cautelas, faturas e consumo já registrados no sistema." />
      </section>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <StatCard label="Perdas" value={s.totalLosses} tone="danger" />
        <StatCard label="Abaixo do mínimo" value={s.underMinCount} tone={s.underMinCount > 0 ? 'danger' : undefined} />
        <StatCard label="Termos em aberto" value={custody ? custody.value?.open ?? '—' : s.openCustodyCount} hint={custody?.loading ? 'Conferindo cautelas…' : undefined} />
        <StatCard label="Termos vencidos" value={custody ? custody.value?.overdue ?? '—' : s.overdueCustodyCount} tone={(custody ? custody.value?.overdue ?? 0 : s.overdueCustodyCount) > 0 ? 'danger' : undefined} />
      </div>
      {custody?.error && <div role="alert" className="rounded-md border p-3 text-sm">
        Não foi possível conferir as cautelas. <Button variant="outline" onClick={custody.retry}>Conferir cautelas novamente</Button>
      </div>}

      <div className="bg-card border border-border rounded-md p-3">
        <div className="text-xs font-semibold mb-2 flex items-center gap-1.5">
          <ReceiptText className="w-3.5 h-3.5 text-primary" /> Faturas das notas fiscais
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
          <StatCard label="A pagar" value={moneyBR(s.invoiceOpen)} tone={s.invoiceOpen > 0 ? 'warn' : undefined} hint={`${s.invoiceOpenCount} fatura(s) aberta(s)`} />
          <StatCard label="Vencidas" value={moneyBR(s.invoiceOverdue)} tone={s.invoiceOverdue > 0 ? 'danger' : undefined} hint={`${s.invoiceOverdueCount} fatura(s) vencida(s)`} />
          <StatCard label="Pagas" value={moneyBR(s.invoicePaid)} tone="ok" />
          <StatCard label="Total faturado" value={moneyBR(s.invoiceTotal)} tone="primary" />
        </div>
      </div>

      <div className="bg-card border border-border rounded-md p-3">
        <div className="flex items-start justify-between gap-2 mb-2">
          <div>
            <div className="text-xs font-semibold flex items-center gap-1.5">
              <CalendarDays className="w-3.5 h-3.5 text-primary" /> Pagamentos e custos por mês
            </div>
            <div className="text-[11px] text-muted-foreground">
              Usa a data da fatura/parcela; sem fatura preenchida, usa a data de emissão da nota fiscal.
            </div>
          </div>
        </div>

        {monthlyCosts.length === 0 ? (
          <div className="text-xs text-muted-foreground py-4 text-center border border-dashed border-border rounded-md">
            Ainda não há notas fiscais aprovadas para montar o custo mensal.
          </div>
        ) : (
          <>
            <div className="space-y-2 md:hidden">
              {monthlyCosts.slice(0, 12).map(row => (
                <button
                  key={row.monthKey}
                  type="button"
                  className={`min-h-11 w-full rounded-md border p-3 text-left ${selectedMonth?.monthKey === row.monthKey ? 'border-primary bg-primary/5' : 'bg-background'}`}
                  onClick={() => setSelectedMonthKey(row.monthKey)}
                >
                  <div className="flex items-center justify-between gap-2"><span className="font-semibold capitalize">{row.monthLabel}</span><span className="font-semibold tabular-nums">{moneyBR(row.total)}</span></div>
                  <dl className="mt-2 grid grid-cols-3 gap-2 text-[11px]"><div><dt className="text-muted-foreground">Pago</dt><dd className="font-medium text-success">{moneyBR(row.paid)}</dd></div><div><dt className="text-muted-foreground">Em aberto</dt><dd className="font-medium text-warning">{moneyBR(row.open)}</dd></div><div><dt className="text-muted-foreground">Vencido</dt><dd className={row.overdue > 0 ? 'font-semibold text-destructive' : 'text-muted-foreground'}>{moneyBR(row.overdue)}</dd></div></dl>
                  <div className="mt-2 text-[11px] text-muted-foreground">{row.invoiceCount} fatura(s) · {row.noteCount} nota(s){row.fallbackCount > 0 ? ` · ${row.fallbackCount} pela emissão` : ''}</div>
                </button>
              ))}
            </div>
            <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[720px] text-xs">
              <thead className="text-muted-foreground">
                <tr>
                  <th className="text-left p-1">Mês</th>
                  <th className="text-right p-1">Custo total</th>
                  <th className="text-right p-1">Pago</th>
                  <th className="text-right p-1">Em aberto</th>
                  <th className="text-right p-1">Vencido</th>
                  <th className="text-center p-1">Faturas</th>
                  <th className="text-center p-1">Notas</th>
                  <th className="text-left p-1">Referência</th>
                </tr>
              </thead>
              <tbody>
                {monthlyCosts.slice(0, 12).map(row => (
                  <tr key={row.monthKey} className={`border-t border-border ${selectedMonth?.monthKey === row.monthKey ? 'bg-primary/5' : ''}`}>
                    <td className="p-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs font-medium capitalize"
                        onClick={() => setSelectedMonthKey(row.monthKey)}
                      >
                        {row.monthLabel}
                      </Button>
                    </td>
                    <td className="p-1 text-right font-semibold tabular-nums">{moneyBR(row.total)}</td>
                    <td className="p-1 text-right tabular-nums text-success">{moneyBR(row.paid)}</td>
                    <td className="p-1 text-right tabular-nums text-warning">{moneyBR(row.open)}</td>
                    <td className={`p-1 text-right tabular-nums ${row.overdue > 0 ? 'text-destructive font-semibold' : 'text-muted-foreground'}`}>
                      {moneyBR(row.overdue)}
                    </td>
                    <td className="p-1 text-center tabular-nums">{row.invoiceCount}</td>
                    <td className="p-1 text-center tabular-nums">{row.noteCount}</td>
                    <td className="p-1 text-[11px] text-muted-foreground">
                      {row.fallbackCount > 0
                        ? `${row.fallbackCount} nota(s) pela emissão`
                        : 'Fatura / pagamento'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </>
        )}
        {selectedMonth && (
          <div className="mt-3 rounded-md border border-border">
            <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-2">
              <div>
                <div className="text-xs font-semibold capitalize">Detalhe de {selectedMonth.monthLabel}</div>
                <div className="text-[11px] text-muted-foreground">Fornecedor, CNPJ e valor referente a cada fatura/nota.</div>
              </div>
              <div className="text-xs font-semibold tabular-nums">{moneyBR(selectedMonth.total)}</div>
            </div>
            <div className="space-y-2 p-2 md:hidden">
              {selectedMonth.entries.map(entry => (
                <article key={`${entry.noteId}-${entry.invoiceId}`} className="rounded-md border bg-background p-3 text-sm">
                  <div className="flex items-start justify-between gap-2"><div className="min-w-0"><div className="font-medium leading-snug">{entry.supplierName || '-'}</div><div className="mt-0.5 text-xs text-muted-foreground">CNPJ {entry.supplierCnpj || '-'}</div></div><strong className="shrink-0 tabular-nums">{moneyBR(entry.amount)}</strong></div>
                  <dl className="mt-3 grid grid-cols-2 gap-2 text-xs"><div><dt className="text-muted-foreground">Fatura</dt><dd>{entry.invoiceNumber || '-'}</dd></div><div><dt className="text-muted-foreground">Referência</dt><dd>{dateBR(entry.referenceDate)}{entry.fallbackFromIssueDate ? ' (emissão)' : ''}</dd></div></dl>
                  <div className="mt-3"><label className="mb-1 block text-xs font-semibold">Status do pagamento</label><Select value={entry.status} onValueChange={value => updatePaymentStatus(entry.noteId, entry.invoiceId, value as 'aberta' | 'paga')}><SelectTrigger className="min-h-11 text-sm"><SelectValue /></SelectTrigger><SelectContent className="z-50 bg-popover"><SelectItem value="aberta">Aberto</SelectItem><SelectItem value="paga">Pago</SelectItem></SelectContent></Select></div>
                </article>
              ))}
            </div>
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full min-w-[760px] text-xs">
                <thead className="text-muted-foreground">
                  <tr>
                    <th className="text-left p-1.5">Empresa</th>
                    <th className="text-left p-1.5 w-36">CNPJ</th>
                    <th className="text-left p-1.5 w-28">Fatura</th>
                    <th className="text-left p-1.5 w-28">Referência</th>
                    <th className="text-right p-1.5 w-32">Valor</th>
                    <th className="text-left p-1.5 w-32">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedMonth.entries.map(entry => (
                    <tr key={`${entry.noteId}-${entry.invoiceId}`} className="border-t border-border">
                      <td className="p-1.5 font-medium">{entry.supplierName || '-'}</td>
                      <td className="p-1.5 tabular-nums text-muted-foreground">{entry.supplierCnpj || '-'}</td>
                      <td className="p-1.5 tabular-nums">{entry.invoiceNumber || '-'}</td>
                      <td className="p-1.5 text-muted-foreground">
                        {dateBR(entry.referenceDate)}
                        {entry.fallbackFromIssueDate && <span className="ml-1 text-[10px]">(emissão)</span>}
                      </td>
                      <td className="p-1.5 text-right font-semibold tabular-nums">{moneyBR(entry.amount)}</td>
                      <td className="p-1.5">
                        <Select
                          value={entry.status}
                          onValueChange={value => updatePaymentStatus(entry.noteId, entry.invoiceId, value as 'aberta' | 'paga')}
                        >
                          <SelectTrigger className="h-8 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent className="z-50 bg-popover">
                            <SelectItem value="aberta">Aberto</SelectItem>
                            <SelectItem value="paga">Pago</SelectItem>
                          </SelectContent>
                        </Select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {!hasMovements && (
        <div className="bg-card border border-border rounded-md p-4">
          <div className="text-xs font-semibold mb-2 flex items-center gap-1.5"><ClipboardList className="w-3.5 h-3.5 text-primary" /> Próximas ações</div>
          <div className="text-xs text-muted-foreground mb-3">Registre uma entrada de material para iniciar o controle de estoque.</div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div className="border border-dashed border-border rounded-md p-3 flex items-start gap-2">
              <PackagePlus className="w-4 h-4 text-primary mt-0.5" />
              <div>
                <div className="text-xs font-medium">Registrar entrada</div>
                <div className="text-[11px] text-muted-foreground">Vá em Movimentações → Nova movimentação.</div>
              </div>
            </div>
            <div className="border border-dashed border-border rounded-md p-3 flex items-start gap-2">
              <ClipboardList className="w-4 h-4 text-primary mt-0.5" />
              <div>
                <div className="text-xs font-medium">Criar requisição</div>
                <div className="text-[11px] text-muted-foreground">Vincule a retirada a uma tarefa da EAP.</div>
              </div>
            </div>
            <div className="border border-dashed border-border rounded-md p-3 flex items-start gap-2">
              <FileWarning className="w-4 h-4 text-primary mt-0.5" />
              <div>
                <div className="text-xs font-medium">Definir mínimos</div>
                <div className="text-[11px] text-muted-foreground">Configure estoque mínimo em Materiais.</div>
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="bg-card border border-border rounded-md p-3">
        <div className="text-xs font-semibold mb-2 flex items-center gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 text-warning" /> Materiais abaixo do estoque mínimo
        </div>
        {underMin.length === 0 ? (
          <div className="text-xs text-muted-foreground py-4 text-center border border-dashed border-border rounded-md">
            Tudo certo. Nenhum item abaixo do mínimo configurado.
          </div>
        ) : (
          <><div className="space-y-2 md:hidden">{underMin.map(r => <article key={r.key} className="rounded-md border p-3 text-sm"><div className="font-medium">{r.description}</div><div className="mt-1 text-xs text-muted-foreground">{r.unit}</div><dl className="mt-2 grid grid-cols-2 gap-2"><div><dt className="text-xs text-muted-foreground">Saldo</dt><dd className="font-mono font-semibold text-destructive">{r.balance.toLocaleString('pt-BR')}</dd></div><div><dt className="text-xs text-muted-foreground">Mínimo</dt><dd className="font-mono">{r.minStock?.toLocaleString('pt-BR')}</dd></div></dl></article>)}</div><table className="hidden w-full text-xs md:table">
            <thead className="text-muted-foreground">
              <tr>
                <th className="text-left p-1">Descrição</th>
                <th className="text-center p-1 w-12">Un</th>
                <th className="text-right p-1 w-20">Saldo</th>
                <th className="text-right p-1 w-20">Mínimo</th>
              </tr>
            </thead>
            <tbody>
              {underMin.map(r => (
                <tr key={r.key} className="border-t border-border">
                  <td className="p-1">{r.description}</td>
                  <td className="p-1 text-center">{r.unit}</td>
                  <td className="p-1 text-right font-mono text-destructive">{r.balance.toLocaleString('pt-BR')}</td>
                  <td className="p-1 text-right font-mono">{r.minStock?.toLocaleString('pt-BR')}</td>
                </tr>
              ))}
            </tbody>
          </table></>
        )}
      </div>

      {!planningReady && <section className="rounded-md border bg-card p-3 space-y-2" aria-label="Análises da obra">
        <div className="font-semibold text-sm">Análises da obra</div>
        <p className="text-sm text-muted-foreground">Compare o consumo com o orçamento e consulte os capítulos da obra.</p>
        {planning?.loading && <p role="status" className="text-sm">Carregando análises da obra…</p>}
        {planning?.error && <p role="alert" className="text-sm text-destructive">{planning.error}</p>}
        <Button variant="outline" disabled={planning?.loading} onClick={planning?.load}>
          {planning?.error ? 'Tentar carregar análises novamente' : 'Carregar análises da obra'}
        </Button>
      </section>}

      {usageByChapter && <div className="space-y-3">
      <StatCard label="Divergência > 10%" value={s.divergenceCount} tone={s.divergenceCount > 0 ? 'warn' : undefined} />
      <div className="bg-card border border-border rounded-md p-3">
        <div className="flex items-start justify-between gap-2 mb-2">
          <div>
            <div className="text-xs font-semibold flex items-center gap-1.5">
              <MapPinned className="w-3.5 h-3.5 text-primary" /> Consumo por capítulo da obra
            </div>
            <div className="text-[11px] text-muted-foreground">
              Retiradas vinculadas aos capítulos principais da obra.
            </div>
          </div>
          {usageByChapter.unlinkedMovementCount > 0 && (
            <span className="rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-[10px] font-medium text-warning">
              {usageByChapter.unlinkedMovementCount} sem vinculo
            </span>
          )}
        </div>

        {usageByChapter.rows.length === 0 ? (
          <div className="text-xs text-muted-foreground py-4 text-center border border-dashed border-border rounded-md">
            Ainda não há retirada vinculada a capítulo. Ao registrar uma retirada, selecione o capítulo principal da obra.
          </div>
        ) : (
          <><div className="space-y-2 md:hidden">{usageByChapter.rows.slice(0, 8).map(row => <article key={row.phaseId} className="rounded-md border p-3 text-sm"><div className="font-medium">{row.chapter}</div><div className="mt-1 text-xs text-muted-foreground">{row.taskCount} tarefa(s) · {row.itemCount} item(ns) · Última saída {row.lastMovementDate ?? '-'}</div><div className="mt-2 text-xs leading-relaxed">{row.items.map(item => `${item.description}: ${item.quantity.toLocaleString('pt-BR')} ${item.unit}`).join(' | ')}</div></article>)}</div><table className="hidden w-full text-xs md:table">
            <thead className="text-muted-foreground">
              <tr>
                <th className="text-left p-1">Capítulo</th>
                <th className="text-center p-1 w-20">Tarefas</th>
                <th className="text-center p-1 w-20">Itens</th>
                <th className="text-left p-1">Principais materiais retirados</th>
                <th className="text-right p-1 w-24">Ultima saida</th>
              </tr>
            </thead>
            <tbody>
              {usageByChapter.rows.slice(0, 8).map(row => (
                <tr key={row.phaseId} className="border-t border-border">
                  <td className="p-1 font-medium">{row.chapter}</td>
                  <td className="p-1 text-center tabular-nums">{row.taskCount}</td>
                  <td className="p-1 text-center tabular-nums">{row.itemCount}</td>
                  <td className="p-1 text-[11px] text-muted-foreground">
                    {row.items.map(item => `${item.description}: ${item.quantity.toLocaleString('pt-BR')} ${item.unit}`).join(' | ')}
                  </td>
                  <td className="p-1 text-right tabular-nums text-muted-foreground">{row.lastMovementDate ?? '-'}</td>
                </tr>
              ))}
            </tbody>
          </table></>
        )}
      </div>
      </div>}
    </div>
  );
}
