import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { warehousePerformanceProject } from '@/test/fixtures/warehousePerformance';
import WarehousePanel from './WarehousePanel';

describe('Painel operacional antes das análises', () => {
  it('não apresenta cautelas ainda não consultadas como coleção vazia', () => {
    const retry = vi.fn();
    render(<WarehousePanel project={warehousePerformanceProject(1, 0)} onProjectChange={vi.fn()}
      planning={{ ready: false, loading: false, error: null, load: vi.fn() }}
      custody={{ value: null, loading: false, error: 'timeout', retry }} />);
    expect(screen.getAllByText('—')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Conferir cautelas novamente' }));
    expect(retry).toHaveBeenCalledOnce();
  });
  it('não acessa o catálogo ainda não carregado e mantém faturas disponíveis se a análise falhar', () => {
    const project = warehousePerformanceProject(2, 4);
    Object.defineProperty(project, 'analyticCompositions', { get: () => { throw new Error('Catálogo não carregado'); } });
    const load = vi.fn();
    const save = vi.fn();
    render(<WarehousePanel project={project} onProjectChange={save}
      planning={{ ready: false, loading: false, error: 'O servidor demorou para responder.', load }} />);
    expect(screen.getByText('Faturas das notas fiscais')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('O servidor demorou');
    fireEvent.click(screen.getByRole('button', { name: 'Tentar carregar análises novamente' }));
    expect(load).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
  });

  it('mantém o resumo e não apresenta dados parciais como análise completa', () => {
    const load = vi.fn();
    const props = { project: warehousePerformanceProject(3, 10), onProjectChange: vi.fn(),
      planning: { ready: false, loading: false, error: null, load } };
    const view = render(<WarehousePanel {...props} />);
    expect(screen.getByText('Faturas das notas fiscais')).toBeInTheDocument();
    expect(screen.getByText('Materiais abaixo do estoque mínimo')).toBeInTheDocument();
    expect(screen.queryByText('Divergência > 10%')).not.toBeInTheDocument();
    expect(screen.queryByText('Ainda não há retirada vinculada a capítulo. Ao registrar uma retirada, selecione o capítulo principal da obra.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Carregar análises da obra' }));
    expect(load).toHaveBeenCalledOnce();
    view.rerender(<WarehousePanel {...props} planning={{ ...props.planning, loading: true }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Carregando análises');
    expect(screen.getByText('Faturas das notas fiscais')).toBeInTheDocument();
    view.rerender(<WarehousePanel {...props} planning={{ ...props.planning, ready: true }} />);
    expect(screen.getByText('Divergência > 10%')).toBeInTheDocument();
    expect(screen.getByText('Consumo por capítulo da obra')).toBeInTheDocument();
    expect(props.onProjectChange).not.toHaveBeenCalled();
  });
});
